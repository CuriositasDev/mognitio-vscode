import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {inputBytes, keyOf, listInputs, manifest, type ManifestObserver, relativeInput, stamp} from './projectContext';
import * as path from 'node:path';
import {randomBytes} from 'node:crypto';
import {CompilerLocation, SourceSpan, digest, fragments, parseCompilerDiagnostics} from './projectLinkData';

interface Input {name: string; identity: string; hash: string; textHash: string}
interface Target {file: string; line: number; column: number; span: SourceSpan; selectedHash: string; label: string; message: string; related: boolean}
interface Row {hash: string; startIndex: number; length: number; target: number; generation: number; cells: number; units: number}
interface Result {
  terminal: vscode.Terminal; id: string; generation: number; root?: string; rootIdentity?: string;
  inputs?: Input[]; targets?: Target[]; rows: Map<string, Row>; watchers: vscode.Disposable[];
  valid?: () => boolean; write?: (text: string) => void; cols?: number; ascii: boolean;
  workspaceRoot?: string; pending?: Promise<void>; inputNames: Set<string>; revision: number;
  reason?: string; timer?: ReturnType<typeof setTimeout>;
}
interface Link extends vscode.TerminalLink {terminal: vscode.Terminal; key: string; generation: number}
const editorText = (bytes: Buffer) => new TextDecoder('utf-8', {fatal: true}).decode(bytes);

/** Result terminals alone own links; neither raw output nor restored history does. */
export class ProjectLinks implements vscode.Disposable {
  private results = new Map<vscode.Terminal, Result>();
  private subscriptions: vscode.Disposable[] = [];
  private disposed = false;
  constructor(private readonly onMembershipLost?: (root: string, folder: string, key: string, failure?: string) => void,
              private readonly manifestFor?: (folder: string, key: string) => ManifestObserver | undefined,
              private readonly checkWorkspace?: () => void) {
    const provider: vscode.TerminalLinkProvider<Link> = {
      provideTerminalLinks: context => this.provide(context),
      handleTerminalLink: link => this.follow(link),
    };
    this.subscriptions.push(vscode.window.registerTerminalLinkProvider(provider));
    this.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
      if (event.contentChanges.length) this.changed(event.document.uri);
    }));
    this.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(event => {
      for (const state of this.results.values()) {
        if (state.workspaceRoot && event.removed.some(folder => path.resolve(folder.uri.fsPath) === state.workspaceRoot)) {
          this.loseMembership(state, 'The project workspace was removed.');
        }
      }
    }));
    this.subscriptions.push(vscode.window.onDidCloseTerminal(terminal => this.close(terminal)));
  }

  attach(terminal: vscode.Terminal, root: string, stderr: string, inputs: ReadonlyMap<string, Buffer>,
         write: (text: string) => void, cols: number | undefined, valid: () => boolean, workspaceRoot: string | undefined,
         launch: {key: string; stamps: ReadonlyMap<string, string>}): void {
    this.close(terminal);
    if (this.disposed || !vscode.workspace.isTrusted || !valid()) return;
    const state: Result = {terminal, id: randomBytes(5).toString('hex'), generation: 0,
      root: path.resolve(root), rootIdentity: launch.key, valid, write, cols, rows: new Map(), watchers: [], ascii: false,
      inputNames: new Set(inputs.keys()), revision: 0,
      workspaceRoot: path.resolve(workspaceRoot ?? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root))?.uri.fsPath ?? root)};
    this.results.set(terminal, state);
    // Subscribe before the first asynchronous observation, including attachment initialization.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(state.root!), '**/*'));
    state.watchers.push(watcher, watcher.onDidChange(uri => this.diskChanged(state, uri, 'change')),
      watcher.onDidCreate(uri => this.diskChanged(state, uri, 'create')), watcher.onDidDelete(uri => this.diskChanged(state, uri, 'delete')));
    void this.initialize(state, stderr, inputs, new Map(launch.stamps)).catch(() => this.inputFailure(state, 'The compiler inputs could not be verified.'));
  }

  private async initialize(state: Result, stderr: string, inputs: ReadonlyMap<string, Buffer>,
                           expected: ReadonlyMap<string, string>): Promise<void> {
    const targets = parseCompilerDiagnostics(stderr, inputs);
    if (!targets.length) {this.close(state.terminal); return;}
    const root = state.root!;
    if (expected.size !== inputs.size || [...inputs.keys()].some(name => !expected.has(name))) {
      this.retire(state, 'The launch input identities could not be verified.'); return;
    }
    if (!await this.checkProject(state)) return;
    const records: Input[] = [];
    for (const [name, original] of inputs) {
      if (path.isAbsolute(name) || (path.sep === '\\' && name.includes('\\')) || name.split('/').some(p => !p || p === '.' || p === '..')) {
        this.retire(state, 'The compiler inputs could not be verified.'); return;
      }
      const observed = await this.readInput(state, root, name);
      if (!this.current(state)) return;
      if (observed.identity !== expected.get(name) || observed.hash !== digest(original)) {await this.inputFailure(state, 'The compiler inputs changed.'); return;}
      records.push(observed);
    }
    if (!this.current(state)) return;
    state.inputs = records;
    state.targets = targets.map(diagnostic => this.target(diagnostic));
    await this.guarded(state, state.generation, () => {if (state.cols !== undefined) this.render(state);});
  }

  private target(d: CompilerLocation): Target {
    return {file: d.file, line: d.line, column: d.column,
      span: {start: d.span.start, end: d.span.end, selected: ''}, selectedHash: digest(d.span.selected),
      label: d.file + ' (' + d.line + ', ' + d.column + ')', message: d.phase + ': ' + d.message, related: d.related};
  }

  private observer(state: Result): ManifestObserver | undefined {
    if (state.workspaceRoot && state.rootIdentity) return this.manifestFor?.(state.workspaceRoot,state.rootIdentity);
  }

  private manifestUnavailable(state: Result): void {
    this.loseMembership(state, 'The project manifest was removed or replaced.', 'manifest');
  }

  private async readInput(state: Result, root: string, name: string): Promise<Input> {
    try {return await this.readRecord(state,root,name);}
    catch (error) {
      // A later scan can see a restored manifest. Keep the original failure.
      if (name === manifest && (error as NodeJS.ErrnoException)?.code) this.manifestUnavailable(state);
      throw error;
    }
  }

  private async readRecord(state: Result, root: string, name: string): Promise<Input> {
    let current = root;
    const parts = name.split('/');
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      const stat = await fs.lstat(current, {bigint: true});
      if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) throw Error('Unsafe input');
    }
    const file = await fs.open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({bigint:true});
      if (!before.isFile() || before.nlink !== 1n) throw Error('Unsafe input');
      const bytes = await inputBytes(name,file.readFile(),this.observer(state));
      const after = await fs.lstat(current, {bigint:true});
      if (after.isSymbolicLink() || stamp(before) !== stamp(after)) throw Error('Changed input');
      return {name, identity: stamp(after), hash: digest(bytes), textHash: digest(editorText(bytes))};
    } finally {await file.close();}
  }

  private changed(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') return;
    for (const state of this.results.values()) {
      if (!state.root) continue;
      const input = relativeInput({root:state.root,folder:state.workspaceRoot!},uri.fsPath);
      if (input) {
        this.retire(state, 'The project inputs were edited, removed, or replaced.');
      }
    }
  }

  private diskChanged(state: Result, uri: vscode.Uri, kind: 'change' | 'create' | 'delete'): void {
    if (!state.root || uri.scheme !== 'file') return;
    const root = state.root;
    const relative = [root, state.workspaceRoot!].map(base => path.relative(base, uri.fsPath))
      .find(name => name === '' || name === 'mognitio.toml' || name === 'src' || name.startsWith('src/'));
    if (relative === undefined) return;
    const known = state.inputNames.has(relative);
    const ancestor = relative === '' || [...state.inputNames].some(name => name.startsWith(relative + '/'));
    const source = relative.startsWith('src/') && relative.endsWith('.mgn');
    const sourceTree = relative === 'src' || relative.startsWith('src/');
    if (!known && !ancestor && !sourceTree) return;
    state.revision++;
    // Deletion is evidence of lost continuity, even if a replacement has equal
    // bytes or initialization has not finished collecting its input records.
    if (kind === 'delete' && (known || ancestor || source)) {
      if (relative === '') this.loseMembership(state, 'The project root or workspace alias was removed.');
      else if (relative === manifest) this.manifestUnavailable(state);
      else this.retire(state, 'The project inputs were removed or replaced.');
      return;
    }
    if (!known && !ancestor && source) {
      this.retire(state, 'The compiler source collection changed.'); return;
    }
    if (!state.inputs) {
      // Root and alias events can reveal membership loss before input records exist.
      if (relative === '') state.pending = (state.pending ?? Promise.resolve()).then(async () => {await this.checkProject(state);});
      return;
    }
    // A delayed save notification with the original full identity is harmless.
    // Navigation must also observe this newly queued work before any side effect.
    state.pending = (state.pending ?? Promise.resolve()).then(async () => {await this.check(state);})
      .catch(() => this.inputFailure(state, 'The compiler inputs could not be verified.'));
  }

  private current(state: Result): boolean {
    if (this.results.get(state.terminal) !== state || state.reason) return false;
    if (!vscode.workspace.isTrusted) {this.retire(state, 'Workspace trust is required.'); return false;}
    if (!state.valid?.()) {this.retire(state, 'The project operation is no longer current.'); return false;}
    return true;
  }

  private async checkProject(state: Result): Promise<boolean> {
    if (!this.current(state) || !state.root || !state.workspaceRoot) return false;
    const root = state.root, workspaceRoot = state.workspaceRoot, expected = state.rootIdentity;
    try {
      const rootStat = await fs.lstat(root, {bigint: true});
      if (!this.current(state)) return false;
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || keyOf(rootStat) !== expected ||
          await fs.realpath(root) !== root) throw Error('Changed launch root');
      if (!this.current(state)) return false;
      // A document with the workspace URI is reusable only while that alias still
      // belongs to the launched project, even when another project has equal bytes.
      const resolved = await fs.realpath(workspaceRoot);
      if (!this.current(state)) return false;
      if (resolved !== root) throw Error('Changed workspace alias');
      const workspaceStat = await fs.stat(workspaceRoot, {bigint: true});
      if (!this.current(state)) return false;
      if (!workspaceStat.isDirectory() || keyOf(workspaceStat) !== expected) throw Error('Changed workspace project');
      // The same root may have become ineligible without changing identity.
      this.checkWorkspace?.();
      return this.current(state);
    } catch {
      if (this.current(state)) this.loseMembership(state, 'The project root or workspace alias no longer matches this result.');
      return false;
    }
  }

  private async check(state: Result): Promise<boolean> {
    if (!this.current(state) || !state.root || !state.inputs) return false;
    try {
      const root = state.root;
      if (!await this.checkProject(state)) return false;
      const names = await listInputs(root,() => this.manifestUnavailable(state));
      if (!state.inputs || names.size !== state.inputs.length || state.inputs.some(i => !names.has(i.name))) {
        throw Error('Changed source set');
      }
      for (const record of state.inputs) {
        if (!this.current(state)) return false;
        const observed = await this.readInput(state, root, record.name);
        if (!this.current(state)) return false;
        if (observed.identity !== record.identity || observed.hash !== record.hash) throw Error('Changed input');
      }
      // Resolve alternate editor paths once per document, not once per input.
      const records = new Map(state.inputs.map(record => [record.name,record]));
      for (const document of vscode.workspace.textDocuments) {
        if (document.uri.scheme !== 'file') continue;
        const name = relativeInput({root,folder:state.workspaceRoot!},document.uri.fsPath);
        const record = name && records.get(name);
        if (record && this.documentChanged(state,record,document)) throw Error('Changed document');
      }
      return await this.checkProject(state);
    } catch {await this.inputFailure(state, 'The project inputs no longer match this result.'); return false;}
  }

  private documentChanged(state: Result, record: Input, document: vscode.TextDocument): boolean {
    const text = document.getText();
    if (record.name === manifest) this.observer(state)?.(text);
    return digest(text) !== record.textHash;
  }

  private async inputFailure(state: Result, reason: string): Promise<void> {
    if (!this.current(state)) return;
    // A missing input may be the first symptom of root or alias replacement.
    // Preserve command history for ordinary source changes only.
    if (await this.checkProject(state)) this.retire(state, reason);
  }

  private loseMembership(state: Result, reason: string, cause: 'root' | 'manifest' = 'root'): void {
    const root = state.root, folder = state.workspaceRoot, key = state.rootIdentity;
    if (root === undefined || folder === undefined || key === undefined) return;
    const siblings = [...this.results.values()].filter(result =>
      result.root === root && result.workspaceRoot === folder && result.rootIdentity === key);
    // Retire the whole membership before handing control back to the host.
    for (const sibling of siblings) this.retire(sibling, reason);
    try {this.onMembershipLost?.(root, folder, key, cause === 'manifest' ? reason : undefined);}
    catch { /* Link retirement must survive a host observer failure. */ }
  }

  private async guarded<T>(state: Result, generation: number, action: (revision: number) => T,
                           verify?: () => boolean): Promise<{value: T} | undefined> {
    while (this.current(state) && state.generation === generation) {
      const pending = state.pending;
      await pending;
      if (!this.current(state) || state.generation !== generation) return;
      if (pending !== state.pending) continue;
      const revision = state.revision;
      if (!await this.check(state) || !this.current(state) || state.generation !== generation) return;
      if (pending !== state.pending || revision !== state.revision) continue;
      if (verify && !verify()) {
        this.retire(state, 'The document no longer matches this result.'); return;
      }
      if (!this.current(state) || state.generation !== generation) return;
      // Synchronous document validation may itself deliver a notification.
      if (state.revision !== revision) continue;
      return {value: action(revision)};
    }
  }

  resize(terminal: vscode.Terminal, cols: number): void {
    const state = this.results.get(terminal);
    if (!state || !Number.isSafeInteger(cols) || cols < 1 || state.cols === cols) return;
    state.cols = cols;
    if (!this.current(state) || !state.targets) return;
    const current = [...state.rows.values()].filter(r => r.generation === state.generation);
    if (!state.ascii && current.length && current.every(r => r.units <= 960 && r.cells <= cols - 2)) return;
    // Revoke the old display before scheduling any replacement.
    state.generation++;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      const generation = state.generation;
      void this.guarded(state, generation, () => this.render(state)).catch(() => this.inputFailure(state, 'The compiler inputs could not be verified.'));
    }, 25);
  }

  private render(state: Result): void {
    if (!this.current(state) || !state.targets || state.cols === undefined || !state.write) return;
    state.generation++;
    state.ascii = false;
    let output = '\r\nMognitio compiler locations (display ' + state.generation + ')\r\n';
    state.targets.forEach((target, index) => {
      for (const [kind, value] of [['p', target.label], ['m', target.message]] as const) {
        const prefix = 'M' + state.id + '.' + state.generation.toString(36) + '.' +
          (index + 1).toString(36) + (target.related ? 'r' : 'p') + kind + '.';
        const result = fragments(prefix, value, state.cols!);
        state.ascii ||= result.ascii;
        for (const fragment of result.rows) {
          const key = digest(fragment.text);
          state.rows.set(key, {hash: key, startIndex: fragment.startIndex, length: fragment.length,
            target: index, generation: state.generation, cells: fragment.cells, units: fragment.text.length});
          output += fragment.text + '\r\n';
        }
      }
    });
    if (this.current(state)) state.write(output);
  }

  private async provide(context: vscode.TerminalLinkContext): Promise<Link[]> {
    const state = this.results.get(context.terminal);
    if (!state) return [];
    await state.pending;
    this.current(state);
    const key = digest(context.line);
    const row = state.rows.get(key);
    if (!row) return [];
    const target = row.generation === state.generation ? state.targets?.[row.target] : undefined;
    const tooltip = target && !state.reason ?
      'Mognitio compiler: ' + target.label + ' — project ' + state.root! :
      'Mognitio compiler: this result is no longer current; run the command again.';
    return [{startIndex: row.startIndex, length: row.length, tooltip, terminal: context.terminal, key, generation: row.generation}];
  }

  private async follow(link: Link): Promise<void> {
    const state = this.results.get(link.terminal);
    if (!state) return;
    const refuse = () => {
      const reason = !vscode.workspace.isTrusted ? 'Workspace trust is required. Review workspace trust, then run the command again.' :
        state.reason ?? 'This display has been replaced. Use the latest Mognitio compiler locations or run the command again.';
      void vscode.window.showWarningMessage('Mognitio: ' + reason + (state.reason && vscode.workspace.isTrusted ? ' Run the command again.' : ''));
    };
    if (!this.current(state) || link.generation !== state.generation) {refuse(); return;}
    const row = state.rows.get(link.key), generation = state.generation;
    if (!row || row.generation !== generation) {refuse(); return;}
    const target = state.targets?.[row.target], root = state.root;
    if (!target || !root) {refuse(); return;}
    try {
      const opened = await this.guarded(state, generation, () => {
        const existing = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === 'file' &&
          relativeInput({root,folder:state.workspaceRoot!},doc.uri.fsPath) === target.file);
        return existing ?? vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, target.file)));
      });
      if (!opened) {refuse(); return;}
      const document = await opened.value, version = document.version;
      const record = state.inputs?.find(input => input.name === target.file);
      const range = new vscode.Range(target.span.start.line, target.span.start.character, target.span.end.line, target.span.end.character);
      const verify = () => !!record && document.version === version && !this.documentChanged(state,record,document) &&
        digest(document.getText(range)) === target.selectedHash;
      const shown = await this.guarded(state, generation, () => vscode.window.showTextDocument(document), verify);
      if (!shown) {refuse(); return;}
      const editor = await shown.value;
      const selected = await this.guarded(state, generation, revision => {
        editor.selection = new vscode.Selection(range.start, range.end);
        if (!this.current(state) || state.generation !== generation || state.revision !== revision) return false;
        editor.revealRange(range);
        return true;
      }, verify);
      if (!selected?.value) refuse();
    } catch {await this.inputFailure(state, 'The source could not be verified or opened.'); refuse();}
  }

  invalidateAll(): void {
    for (const state of this.results.values()) this.retire(state, 'Workspace trust changed.');
  }
  invalidate(root: string, folder?: string, key?: string): void {
    const resolved = path.resolve(root);
    for (const state of this.results.values()) {
      if (state.root === resolved && (!folder || folder === state.workspaceRoot) && (!key || key === state.rootIdentity)) {
        this.retire(state, 'The project operation is no longer current.');
      }
    }
  }
  private retire(state: Result, reason: string): void {
    if (state.reason) return;
    state.reason = reason;
    state.generation++;
    if (state.timer) clearTimeout(state.timer);
    state.timer = undefined;
    for (const watcher of state.watchers.splice(0)) watcher.dispose();
    state.inputNames.clear(); state.workspaceRoot = undefined;
    state.root = undefined; state.rootIdentity = undefined; state.inputs = undefined; state.targets = undefined;
    state.valid = undefined; state.write = undefined;
  }
  close(terminal: vscode.Terminal): void {
    const state = this.results.get(terminal);
    if (!state) return;
    this.retire(state, 'The terminal was closed.');
    state.rows.clear();
    this.results.delete(terminal);
  }
  dispose(): void {
    this.disposed = true;
    for (const terminal of this.results.keys()) this.close(terminal);
    for (const subscription of this.subscriptions.splice(0)) subscription.dispose();
  }
}
