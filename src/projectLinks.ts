import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import {readInputFile, InputScan, keyOf, listInputs, manifest, matchesInput, relativeInput, type ManifestTracking, type SourceRead} from './projectContext';
import type {ProjectState} from './projectHistory';
import * as path from 'node:path';
import {randomBytes} from 'node:crypto';
import {type DiskEvent, watchInputs} from './projectInputs';
import {CompilerLocation, SourceSpan, digest, fragments, parseCompilerDiagnostics} from './projectLinkData';

interface Input {name: string; identity: string; hash: string; textHash: string}
interface Target {file: string; line: number; column: number; span: SourceSpan; selectedHash: string; label: string; message: string; related: boolean}
interface Row {hash: string; startIndex: number; length: number; target: number; generation: number; cells: number; units: number}
interface Result {
  terminal: vscode.Terminal; id: string; generation: number; root?: string; rootIdentity?: string;
  inputs?: Input[]; targets?: Target[]; rows: Map<string, Row>; watchers: vscode.Disposable[];
  valid?: () => boolean; write?: (text: string) => void; cols?: number; ascii: boolean;
  workspaceRoot?: string; membership?: symbol; pending?: Promise<void>; inputNames: Set<string>; revision: number;
  reason?: string; timer?: ReturnType<typeof setTimeout>;
}
type Membership = Pick<Result,'root'|'workspaceRoot'|'rootIdentity'|'membership'>;
function membership({root,workspaceRoot,rootIdentity,membership}: Membership): Membership {
  return {root,workspaceRoot,rootIdentity,membership};
}
interface Link extends vscode.TerminalLink {terminal: vscode.Terminal; key: string; generation: number}
const editorText = (bytes: Buffer) => new TextDecoder('utf-8', {fatal: true}).decode(bytes);

/** Result terminals alone own links; neither raw output nor restored history does. */
export class ProjectLinks implements vscode.Disposable {
  private results = new Map<vscode.Terminal, Result>();
  private readonly inFlight = new Set<(observer: ProjectState) => void>();
  private subscriptions: vscode.Disposable[] = [];
  private disposed = false;
  constructor(private readonly onMembershipLost?: (root: string, folder: string, key: string, failure?: string) => void,
              private readonly observerFor?: (folder: string, key: string) => ProjectState | undefined,
              private readonly checkWorkspace?: () => void,
              private readonly observeInput?: (key: string) => void,
              private readonly membershipFor?: (folder: string) => symbol | undefined) {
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
    state.membership = this.membershipFor?.(state.workspaceRoot!);
    this.results.set(terminal, state);
    // Subscribe before the first asynchronous observation, including attachment initialization.
    state.watchers = watchInputs(state.root!,state.workspaceRoot!,(name,kind) => this.diskChanged(state,name,kind));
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

  // Terminal lifetime and workspace membership are independent. An in-flight
  // check survives close, but cannot be inherited after removal and re-add.
  private live(owner: Membership): boolean {
    return !!owner.workspaceRoot && (!this.membershipFor ||
      (owner.membership !== undefined && owner.membership === this.membershipFor(owner.workspaceRoot)));
  }

  private observer(owner: Membership) {
    if (this.live(owner)) return this.observerFor?.(owner.workspaceRoot!,owner.rootIdentity!);
  }

  private manifestUnavailable(state: Membership): void {
    this.loseMembership(state, 'The project manifest was removed or replaced.', 'manifest');
  }

  private tracking(result: Result): ManifestTracking {
    const state = membership(result);
    return {
      observeInput:key => {if (this.live(state)) this.observeInput?.(key);},
      observeDirectory:(dir,entries) => this.observer(state)?.observeDirectory?.(dir,entries),
      observeManifest:read => {
        if (typeof read === 'string') this.observer(state)?.observeManifest(read);
        else this.share(state,read,project => project.observeManifest(read));
      },
      manifestUnavailable:() => this.manifestUnavailable(state)
    };
  }

  // A diagnostic check can start while no command owns this project.
  // Share just the unfinished reads with a new selection, even without history.
  reviewStarted(observer: ProjectState): void {
    for (const subscribe of this.inFlight) subscribe(observer);
  }

  private share<T>(state: Membership, pending: Promise<T>, observe: (observer: ProjectState) => void): Promise<T> {
    const owner = membership(state);
    const subscribe = (observer: ProjectState) => {
      if (this.live(owner) && observer.project.folder === owner.workspaceRoot && observer.project.key === owner.rootIdentity) {
        observe(observer);
      }
    };
    const current = this.observer(owner);
    if (current) observe(current);
    this.inFlight.add(subscribe);
    const done = () => this.inFlight.delete(subscribe);
    void pending.then(done,done);
    return pending;
  }

  private readInput(state: Result, root: string, name: string): Promise<Input> {
    const tracking = this.tracking(state);
    let evidence: SourceRead | undefined, finished = false;
    tracking.observeSource = value => {evidence = value; finished = true;};
    const read = this.loadInput(root,name,tracking);
    // Success and failure both precede close. Cleanup can finish in a
    // later command but supplies no observation about that command.
    return this.share(state,read,project => {
      if (!finished) project.observeRead(name,read.then(() => evidence,() => evidence));
    });
  }

  private async loadInput(root: string, name: string, tracking: ManifestTracking): Promise<Input> {
    const parts = name.split('/');
    let current = root;
    for (const part of parts.slice(0,-1)) {
      current = path.join(current,part);
      if (!(await fs.lstat(current)).isDirectory()) throw Error('Unsafe input');
    }
    const observed = await readInputFile(path.join(root,name),name,tracking);
    if (!observed) throw Error('Changed input');
    const {identity,bytes} = observed;
    return {name,identity,hash:digest(bytes),textHash:digest(editorText(bytes))};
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

  private diskChanged(state: Result, relative: string, kind: DiskEvent): void {
    if (!state.root) return;
    const known = state.inputNames.has(relative);
    const source = relative.endsWith('.mgn');
    if (!known && relative === manifest) return;
    state.revision++;
    // A whole subtree can be replaced without any event for its children.
    const ancestor = !relative || (!known && [...state.inputNames].some(name => name.startsWith(relative + '/')));
    if ((kind === 'delete' && (known || source)) || (kind !== 'change' && ancestor)) {
      if (relative === '') this.loseMembership(state, 'The project root or workspace alias was removed.');
      else if (relative === manifest) this.manifestUnavailable(state);
      else this.retire(state, 'The project inputs were removed or replaced.');
      return;
    }
    if (!known && !ancestor && source) {
      this.retire(state, 'The compiler source collection changed.'); return;
    }
    // Do not race the supervisor's first inspection of a new directory.
    // Navigation still validates the complete input set before opening.
    const project = this.observer(state);
    if (!known && !ancestor && project?.executing && !project.review) return;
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

  private checkProject(state: Result): Promise<boolean> {
    if (!this.current(state) || !state.root || !state.workspaceRoot) return Promise.resolve(false);
    const owner = membership(state);
    const check = this.checkRoot(state,owner);
    return this.share(owner,check,project => project.track(check));
  }

  private async checkRoot(state: Result, owner: Membership): Promise<boolean> {
    const root = owner.root!, workspaceRoot = owner.workspaceRoot!, expected = owner.rootIdentity;
    try {
      const rootStat = await fs.lstat(root, {bigint: true});
      if (!rootStat.isDirectory() || keyOf(rootStat) !== expected) throw Error('Changed launch root');
      if (!this.current(state)) return false;
      if (await fs.realpath(root) !== root) throw Error('Changed launch root');
      if (!this.current(state)) return false;
      // A document with the workspace URI is reusable only while that alias still
      // belongs to the launched project, even when another project has equal bytes.
      if (await fs.realpath(workspaceRoot) !== root) throw Error('Changed workspace alias');
      if (!this.current(state)) return false;
      const workspaceStat = await fs.stat(workspaceRoot, {bigint: true});
      if (!workspaceStat.isDirectory() || keyOf(workspaceStat) !== expected) throw Error('Changed workspace project');
      if (!this.current(state)) return false;
      // The same root may have become ineligible without changing identity.
      this.checkWorkspace?.();
      return this.current(state);
    } catch {
      this.loseMembership(owner, 'The project root or workspace alias no longer matches this result.');
      return false;
    }
  }

  private async check(state: Result, requireComplete = false): Promise<boolean> {
    if (!this.current(state) || !state.root || !state.inputs) return false;
    try {
      const root = state.root;
      if (!await this.checkProject(state)) return false;
      // Opening a newly arrived directory can look like compiler access
      // before the native watch is ready. Check known inputs immediately.
      const owner = membership(state);
      let deferred: Promise<void> | undefined;
      const scan = new InputScan('src',(name,key) => {
        if (!this.live(owner)) return false;
        const build = this.observer(owner)?.executing?.build;
        if (!build || build.hasDirectory(name,key)) return true;
        deferred = build.done;
        return false;
      });
      const listing = listInputs(root,this.tracking(state),scan);
      const names = await this.share(state,listing,project => project.observeSources(listing,scan));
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
      // Background notifications must not hold up the Build. Navigation
      // and redraw always require a complete, fresh listing.
      if (deferred && requireComplete) {
        await deferred;
        return this.check(state,true);
      }
      return await this.checkProject(state);
    } catch {await this.inputFailure(state, 'The project inputs no longer match this result.'); return false;}
  }

  private documentChanged(state: Result, record: Input, document: vscode.TextDocument): boolean {
    const text = document.getText();
    if (record.name === manifest) this.observer(state)?.observeManifest(text);
    return digest(text) !== record.textHash;
  }

  private async inputFailure(state: Result, reason: string): Promise<void> {
    if (!this.current(state)) return;
    // A missing input may be the first symptom of root or alias replacement.
    // Preserve command history for ordinary source changes only.
    if (await this.checkProject(state)) this.retire(state, reason);
  }

  private loseMembership(state: Membership, reason: string, cause: 'root' | 'manifest' = 'root'): void {
    const root = state.root, folder = state.workspaceRoot, key = state.rootIdentity;
    if (!this.live(state) || root === undefined || folder === undefined || key === undefined) return;
    const siblings = [...this.results.values()].filter(result =>
      result.root === root && result.workspaceRoot === folder && result.rootIdentity === key);
    // A concurrent check may already have retired the whole membership.
    // A closed terminal alone still has to notify a live project.
    if (!siblings.length && !this.observer(state)) return;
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
      if (!await this.check(state,true) || !this.current(state) || state.generation !== generation) return;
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
      void this.guarded(state, generation, () => this.render(state))
        .catch(() => this.inputFailure(state, 'The compiler inputs could not be verified.'));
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
      const record = state.inputs?.find(input => input.name === target.file);
      if (!record) {refuse(); return;}
      const opened = await this.guarded(state, generation, () => {
        const file = path.join(root,target.file);
        const documents = vscode.workspace.textDocuments;
        return documents.find(doc => doc.uri.scheme === 'file' && doc.uri.fsPath === file) ??
          documents.find(doc => doc.uri.scheme === 'file' &&
            relativeInput({root,folder:state.workspaceRoot!},doc.uri.fsPath) === target.file &&
            matchesInput(root,target.file,doc.uri.fsPath,record.identity,this.tracking(state))) ??
          vscode.workspace.openTextDocument(vscode.Uri.file(file));
      });
      if (!opened) {refuse(); return;}
      const document = await opened.value, version = document.version;
      const range = new vscode.Range(target.span.start.line, target.span.start.character, target.span.end.line, target.span.end.character);
      const verify = () => !document.isClosed && document.uri.scheme === 'file' &&
        document.version === version && !this.documentChanged(state,record,document) &&
        digest(document.getText(range)) === target.selectedHash &&
        matchesInput(root,record.name,document.uri.fsPath,record.identity,this.tracking(state));
      const shown = await this.guarded(state, generation, () => vscode.window.showTextDocument(document), verify);
      if (!shown) {refuse(); return;}
      const editor = await shown.value;
      const selected = await this.guarded(state, generation, revision => {
        editor.selection = new vscode.Selection(range.start, range.end);
        if (!this.current(state) || state.generation !== generation || state.revision !== revision) return false;
        editor.revealRange(range);
        return true;
      }, () => editor.document === document && verify());
      if (!selected?.value) refuse();
    } catch {await this.inputFailure(state, 'The source could not be verified or opened.'); refuse();}
  }

  invalidateAll(): void {
    for (const state of this.results.values()) this.retire(state, 'Workspace trust changed.');
  }
  invalidate(root: string, folder?: string, key?: string, reason = 'The project operation is no longer current.'): void {
    const resolved = path.resolve(root);
    for (const state of this.results.values()) {
      if (state.root === resolved && (!folder || folder === state.workspaceRoot) && (!key || key === state.rootIdentity)) {
        this.retire(state,reason);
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
    state.inputNames.clear(); state.workspaceRoot = undefined; state.membership = undefined;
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
