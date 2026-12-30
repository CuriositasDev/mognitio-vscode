import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {keyOf, listInputs, stamp} from './projectContext';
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
  workspaceRoot?: string; pending?: Promise<void>; pendingUris: Set<string>;
  reason?: string; timer?: ReturnType<typeof setTimeout>;
}
interface Link extends vscode.TerminalLink {terminal: vscode.Terminal; key: string; generation: number}
const editorText = (bytes: Buffer) => new TextDecoder('utf-8', {fatal: true}).decode(bytes);

/** Result terminals alone own links; neither raw output nor restored history does. */
export class ProjectLinks implements vscode.Disposable {
  private results = new Map<vscode.Terminal, Result>();
  private subscriptions: vscode.Disposable[] = [];
  private disposed = false;
  constructor() {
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
          this.retire(state, 'The project workspace was removed.');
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
      root: path.resolve(root), rootIdentity: launch.key, valid, write, cols, rows: new Map(), watchers: [], ascii: false, pendingUris: new Set(),
      workspaceRoot: path.resolve(workspaceRoot ?? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root))?.uri.fsPath ?? root)};
    this.results.set(terminal, state);
    // Subscribe before the first asynchronous observation, including attachment initialization.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(state.root!), '**/*'));
    state.watchers.push(watcher, watcher.onDidChange(uri => this.diskChanged(state, uri)),
      watcher.onDidCreate(uri => this.diskChanged(state, uri)), watcher.onDidDelete(uri => this.diskChanged(state, uri)));
    void this.initialize(state, stderr, inputs, new Map(launch.stamps)).catch(() => this.retire(state, 'The compiler inputs could not be verified.'));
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
      const observed = await this.readInput(root, name);
      if (!this.current(state)) return;
      if (observed.identity !== expected.get(name) || observed.hash !== digest(original)) {this.retire(state, 'The compiler inputs changed.'); return;}
      records.push(observed);
    }
    if (!this.current(state)) return;
    state.inputs = records;
    for (const changed of state.pendingUris) if (!records.some(record => path.join(root, record.name) === changed) &&
      (changed === path.join(root, 'src') || changed.startsWith(path.join(root, 'src') + path.sep))) {
      this.retire(state, 'The compiler source collection changed.'); return;
    }
    state.pendingUris.clear();
    state.targets = targets.map(diagnostic => this.target(diagnostic));
    if (!await this.check(state)) return;
    if (state.cols !== undefined) this.render(state);
  }

  private target(d: CompilerLocation): Target {
    return {file: d.file, line: d.line, column: d.column,
      span: {start: d.span.start, end: d.span.end, selected: ''}, selectedHash: digest(d.span.selected),
      label: d.file + ' (' + d.line + ', ' + d.column + ')', message: d.phase + ': ' + d.message, related: d.related};
  }

  private async readInput(root: string, name: string): Promise<Input> {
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
      const bytes = await file.readFile();
      const after = await fs.lstat(current, {bigint:true});
      if (after.isSymbolicLink() || stamp(before) !== stamp(after)) throw Error('Changed input');
      return {name, identity: stamp(after), hash: digest(bytes), textHash: digest(editorText(bytes))};
    } finally {await file.close();}
  }

  private changed(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') return;
    for (const state of this.results.values()) {
      if (!state.root) continue;
      const input = [state.root, state.workspaceRoot!].some(root => {
        const relative = path.relative(root, uri.fsPath);
        return relative === 'mognitio.toml' || (relative.startsWith('src/') && relative.endsWith('.mgn'));
      });
      if (input) {
        this.retire(state, 'The project inputs were edited, removed, or replaced.');
      }
    }
  }

  private diskChanged(state: Result, uri: vscode.Uri): void {
    if (!state.root || uri.scheme !== 'file') return;
    const name = path.resolve(uri.fsPath), root = state.root;
    if (!state.inputs) {state.pendingUris.add(name); return;}
    const isSource = name === path.join(root, 'src') || name.startsWith(path.join(root, 'src') + path.sep);
    const known = state.inputs.some(input => path.join(root, input.name) === name);
    if (!known && name !== root) {
      if (isSource) this.retire(state, 'The compiler source collection changed.');
      return;
    }
    // Save notifications can arrive after attachment. An unchanged full identity
    // is harmless; a changed-back write still has a different ctime or inode.
    state.pending = (state.pending ?? Promise.resolve()).then(async () => {await this.check(state);})
      .catch(() => {this.retire(state, 'The compiler inputs could not be verified.');});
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
    return this.current(state);
  }

  private async check(state: Result): Promise<boolean> {
    if (!this.current(state) || !state.root || !state.inputs) return false;
    try {
      const root = state.root;
      if (!await this.checkProject(state)) return false;
      const names = await listInputs(root);
      if (!state.inputs || names.size !== state.inputs.length || state.inputs.some(i => !names.has(i.name))) {
        throw Error('Changed source set');
      }
      for (const record of state.inputs) {
        if (!this.current(state)) return false;
        const observed = await this.readInput(root, record.name);
        if (!this.current(state)) return false;
        if (observed.identity !== record.identity || observed.hash !== record.hash) throw Error('Changed input');
        for (const document of vscode.workspace.textDocuments) {
          if (document.uri.scheme === 'file' && [root,state.workspaceRoot!].some(base => path.resolve(document.uri.fsPath) === path.join(base, record.name)) &&
              digest(document.getText()) !== record.textHash) throw Error('Changed document');
        }
      }
      return await this.checkProject(state);
    } catch {this.retire(state, 'The project inputs no longer match this result.'); return false;}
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
      void this.check(state).then(valid => {
        if (valid && state.generation === generation && state.targets) this.render(state);
      }).catch(() => this.retire(state, 'The compiler inputs could not be verified.'));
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
    await state.pending;
    const row = state.rows.get(link.key), generation = state.generation;
    if (!row || row.generation !== generation || !await this.check(state)) {refuse(); return;}
    const target = state.targets?.[row.target], root = state.root;
    if (!target || !root || !this.current(state) || state.generation !== generation) {refuse(); return;}
    try {
      const existing = vscode.workspace.textDocuments.find(doc => doc.uri.scheme === 'file' &&
        [root,state.workspaceRoot!].some(base => doc.uri.fsPath === path.join(base,target.file)));
      const document = existing ?? await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, target.file)));
      const version = document.version;
      if (!await this.check(state) || !this.current(state) || state.generation !== generation) {refuse(); return;}
      const record = state.inputs?.find(input => input.name === target.file);
      const range = new vscode.Range(target.span.start.line, target.span.start.character, target.span.end.line, target.span.end.character);
      if (!record || document.version !== version || digest(document.getText()) !== record.textHash ||
          digest(document.getText(range)) !== target.selectedHash) {this.retire(state, 'The document no longer matches this result.'); refuse(); return;}
      const editor = await vscode.window.showTextDocument(document);
      if (!await this.check(state) || !this.current(state) || state.generation !== generation || document.version !== version ||
          digest(document.getText()) !== record.textHash) {refuse(); return;}
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range);
    } catch {this.retire(state, 'The source could not be verified or opened.'); refuse();}
  }

  invalidateAll(): void {
    for (const state of this.results.values()) this.retire(state, 'Workspace trust changed.');
  }
  invalidate(root: string): void {
    const resolved = path.resolve(root);
    for (const state of this.results.values()) if (state.root === resolved) this.retire(state, 'The project operation is no longer current.');
  }
  private retire(state: Result, reason: string): void {
    if (state.reason) return;
    state.reason = reason;
    state.generation++;
    if (state.timer) clearTimeout(state.timer);
    state.timer = undefined;
    for (const watcher of state.watchers.splice(0)) watcher.dispose();
    state.pendingUris.clear(); state.workspaceRoot = undefined;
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
