import * as vscode from 'vscode';
import type {ProjectState} from './projectHistory';
import * as path from 'node:path';
import {createHash} from 'node:crypto';
import {lstatSync, realpathSync, watch, type FSWatcher, type Dirent} from 'node:fs';
import {changedPaths, currentInput, editorStamp, InputsChanged, keyOf, manifest, type ManifestTracking, type Project, type ScanScope, type SourceRead, readInputFile, relativeInput, sameInputs, sameRoot} from './projectContext';

export type DiskEvent = 'change' | 'create' | 'delete';
const textHash = (text: string) => createHash('sha256').update(text,'utf16le').digest('hex');
type Listener = (name: string, kind: DiskEvent, file: string) => void;
const watches = new Map<string,{listeners: Set<Listener>; subscriptions: vscode.Disposable[]}>();

// Workspace protection can receive a change that the relative watcher misses.
export function notifyInputs(uri: vscode.Uri, kind: DiskEvent, bases: Iterable<string> = watches.keys()): void {
  if (uri.scheme !== 'file') return;
  for (const base of bases) {
    const name = path.relative(base,uri.fsPath);
    if (name && name !== manifest && name !== 'src' && !name.startsWith('src/')) continue;
    for (const listener of watches.get(base)?.listeners ?? []) listener(name,kind,uri.fsPath);
  }
}

// Keep one watcher per path across commands and result terminals. Either
// the real root or its workspace alias can be the only one notified.
function subscribe(base: string, receive: Listener): vscode.Disposable {
  let shared = watches.get(base);
  if (!shared) {
    const listeners = new Set<Listener>();
    const pattern = new vscode.RelativePattern(vscode.Uri.file(base),'{mognitio.toml,src,src/**/*}');
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const event = (kind: DiskEvent) => (uri: vscode.Uri) => notifyInputs(uri,kind,[base]);
    const subscriptions = [watcher, watcher.onDidChange(event('change')),
      watcher.onDidCreate(event('create')), watcher.onDidDelete(event('delete'))];
    shared = {listeners,subscriptions};
    watches.set(base,shared);
  }
  shared.listeners.add(receive);
  return {dispose() {
    if (!shared.listeners.delete(receive) || shared.listeners.size) return;
    watches.delete(base);
    for (const item of shared.subscriptions) item.dispose();
  }};
}

export function watchInputs(root: string, folder: string, receive: Listener): vscode.Disposable[] {
  return [...new Set([root,folder])].map(base => subscribe(base,receive));
}

export function documents(project: Project, review?: InputReview): Map<string, vscode.TextDocument> {
  const result = new Map<string, vscode.TextDocument>();
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.scheme !== 'file') continue;
    const name = relativeInput(project, doc.uri.fsPath);
    review?.track(name,doc);
    if (!name) continue;
    if (result.has(name)) throw new Error('Close duplicate aliases for ' + name + ' and try again.');
    result.set(name, doc);
  }
  return result;
}

/** Bind an editor snapshot to one stable, regular UTF-8 input, including UTF-8 BOM. */
export async function verifiedSave(file: string, text: string, tracking?: ManifestTracking, name = path.basename(file), expected?: string): Promise<string | undefined> {
  if (typeof text !== 'string') return;
  try {
    const observed = await readInputFile(file,name,tracking,expected);
    if (observed && new TextDecoder('utf-8',{fatal:true}).decode(observed.bytes) === text) return observed.identity;
  } catch { /* Missing, unsafe or undecodable inputs cannot verify an editor save. */ }
}

function directoryKey(dir: string): string {
  const stat = lstatSync(dir,{bigint:true});
  if (!stat.isDirectory()) throw Error('Unsafe source directory: ' + dir);
  return keyOf(stat);
}

// Saves and directory watches must address the original workspace object.
export function checkLocation(state: ProjectState): string {
  const {project} = state;
  if (sameRoot(project)) return project.key;
  if (state.lostRoot) state.lostRoot(project);
  else state.history.forget();
  throw new Error('The selected project changed. Select the project again.');
}

// Keep disk evidence from project selection through the launch decision.
// Watcher and editor save events can arrive in either order. A save accounts
// for one exact file stamp, never for a later write to the same path.
export class InputReview {
  // A single observed stamp can still be explained by an editor save.
  // An absent stamp means the change needs explicit review regardless.
  private readonly changes = new Map<string,{existed: boolean; stamp?: string; text?: string}>();
  private readonly affected = new Map<string,boolean>();
  private moved?: string;
  private stamps?: Map<string,string>;
  // null means listed but not yet statted. undefined is a missing draft.
  private initialStamps = new Map<string,string | null | undefined>();
  private initialScans: InputsChanged[] = [];
  private initialChecks: ((baseline: Map<string,string>) => void)[] = [];
  private initialDirectories = new Set<string>();
  private enumerated = new Map<string,Set<string>>();
  private pending = new Set<Promise<unknown>>();
  private proofs = new Map<string,{file: string; text: string; value: string}>();
  private generation = 0;
  private directories: Map<string,{key: string; watcher: FSWatcher}> | undefined = new Map();
  private readonly parents: FSWatcher[] = [];

  // An explicit undefined remembers a draft outside this project. An alias
  // can move a draft in either direction, even as Auto Save makes it clean.
  readonly drafts = new Map<vscode.TextDocument,string | undefined>();
  readonly savedNames = new Set<string>();
  constructor(private readonly tracking?: ProjectState) {}

  // A folder event can overtake the end of the initial walk. Preserve the
  // first observation of each input even while siblings are still being read.
  readonly observeDirectory = (dir: string, entries: Dirent[]): void => {
    if (this.stamps || this.enumerated.has(dir)) return;
    const children = new Set<string>();
    for (const entry of entries) {
      if (entry.isDirectory()) children.add(entry.name);
      if (entry.isFile() && entry.name.endsWith('.mgn')) this.listed(path.join(dir,entry.name),null);
    }
    this.enumerated.set(dir,children);
  };

  // Even an unlisted grandchild is new if an ancestor was absent.
  private initiallyAbsent(name: string): boolean {
    let child = name;
    for (let parent = path.dirname(child); parent !== child; parent = path.dirname(child)) {
      const entries = this.enumerated.get(parent);
      if (entries && (child === name || !entries.has(path.basename(child)))) return true;
      child = parent;
    }
    return false;
  }

  readonly listed = (name: string, value: string | null): void => {
    if (this.initialStamps.has(name) && this.initialStamps.get(name) !== null) return;
    if (!this.initialStamps.has(name) && this.initiallyAbsent(name)) {
      this.initialStamps.set(name,undefined);
    } else if (!this.initialScans.some(scan => scan.absent(name))) this.initialStamps.set(name,value);
  };

  // VS Code may report only the parent. Watch newly seen directories before
  // reading them, until the supervisor takes over or the review ends.
  readonly watchDirectory = (dir: string, name: string, listedKey: string): void => {
    const root = this.tracking?.project?.root;
    if (!this.directories || !root) return;
    // A parent's entry reports exactly which child moved. A watch on
    // the child itself cannot distinguish a move from a namesake file.
    let parent = root;
    for (const part of name.split(path.sep)) {
      this.subscribe(parent,path.relative(root,parent));
      parent = path.join(parent,part);
    }
    this.subscribe(dir,name,listedKey);
  };

  private subscribe(dir: string, name: string, listedKey?: string): void {
    const entries = this.directories;
    if (!entries) return;
    // realpath() yielded after the asynchronous stat. Resolve the identity
    // here, on the same turn as reuse/registration and before readdir().
    const root = !name && this.tracking;
    const key = root ? checkLocation(root) : directoryKey(dir);
    const current = entries.get(dir);
    if (listedKey && key !== listedKey) this.record(name + path.sep);
    if (current?.key === key) return;
    if (current) this.detach(dir);
    const watcher = this.watch(dir,(event,child) => {
      const entry = entries.get(dir);
      if (entry?.watcher !== watcher) return;
      if (root && event === 'rename') {
        try {checkLocation(root);} catch {this.detach(); return;}
      }
      if (!child) {lostEvents(); return;}
      const file = path.join(dir,child);
      const nested = event === 'rename' && entries.get(file);
      if (nested) {
        try {
          if (directoryKey(file) !== nested.key || realpathSync.native(file) !== file) this.detach(file);
        } catch {this.detach(file);}
      }
      // Parent watches also see real source changes. A rename can mean
      // either removal or arrival. Recheck the path before scanning it.
      notifyInputs(vscode.Uri.file(file),event === 'change' ? 'change' : 'create');
    });
    const lostEvents = () => {
      if (entries.get(dir)?.watcher !== watcher) return;
      this.tracking?.forgetEntry();
    };
    watcher.on('error',lostEvents);
    entries.set(dir,{key,watcher});
    if (root) checkLocation(root);
  }

  // A move and restore can be over before the next identity check. Watch
  // each actual entry from its parent, including the workspace alias. A
  // self-rename alone is indistinguishable from a namesake child event.
  watchLocation(): void {
    const state = this.tracking;
    if (!state) return;
    const seen = new Set<string>();
    const lost = () => {if (state.review === this) state.forgetEntry();};
    for (let target of [state.project.root,state.project.folder]) {
      while (target !== path.dirname(target) && !seen.has(target)) {
        seen.add(target);
        const name = path.basename(target);
        target = path.dirname(target);
        const watcher = this.watch(target,(event,child) => {
          if (state.review !== this) return;
          if (!child) lost();
          else if (event === 'rename' && child === name) state.lostRoot?.(state.project);
        });
        watcher.on('error',lost);
        this.parents.push(watcher);
      }
    }
  }

  private watch(dir: string, notify: (event: string, child: string | null) => void): FSWatcher {
    try {return watch(dir,{persistent:false},notify);}
    catch (error) {
      this.tracking?.forgetEntry();
      throw error;
    }
  }

  private detach(dir?: string): void {
    if (!this.directories) return;
    if (!dir) for (const parent of this.parents.splice(0)) parent.close();
    for (const [file,{watcher}] of this.directories) {
      if (dir && file !== dir && !file.startsWith(dir + path.sep)) continue;
      watcher.close();
      this.directories.delete(file);
    }
  }

  dispose(): void {
    this.detach();
    this.directories = undefined;
  }

  // Capture the actual destination synchronously. The workspace alias may
  // point back at the selected project by the time a byte read completes.
  onSave(name: string, doc: vscode.TextDocument): boolean {
    const file = doc.uri.fsPath;
    const project = this.tracking?.project;
    const identity = project && editorStamp(project.root,name,file,this.tracking);
    if (!identity || this.moved) {
      this.destinationChanged(name);
      return false;
    }
    this.savedNames.add(name);
    let text: string | undefined;
    try {text = doc.getText();} catch { /* Missing text cannot account for this write. */ }
    void this.saved(name,file,text,identity);
    return true;
  }

  track(name: string | undefined, doc: vscode.TextDocument): void {
    if (this.drafts.has(doc)) {
      const original = this.drafts.get(doc);
      if (original !== name) this.destinationChanged((original ?? name)!);
      if (doc.isClosed) this.drafts.delete(doc);
    } else if (doc.isDirty && !doc.isClosed) {
      this.drafts.set(doc,name);
      if (!this.stamps && name && !this.initialStamps.has(name)) {
        const value = currentInput(doc.uri.fsPath,name,this.tracking);
        this.initialStamps.set(name,this.initiallyAbsent(name) ? undefined : value);
      }
    }
  }

  checkDrafts(current: Map<string,vscode.TextDocument>): void {
    for (const [doc,name] of this.drafts) {
      if (name && !doc.isClosed && current.get(name) !== doc) this.moved ??= name;
    }
    this.checkDestination();
  }

  private revokeLaunch(): void {
    // Auto Save verification can outlive the operation that requested it.
    if (this.tracking?.review === this) this.tracking.executing?.revokeLaunch?.();
  }

  destinationChanged(name: string): void {
    this.moved ??= name;
    this.revokeLaunch();
  }

  checkDestination(): void {
    if (this.moved) throw new Error('The save destination changed. Review ' + this.moved + ' before retrying.');
  }

  // A scan can straddle a verified save. Accept both ends of that transition,
  // but remember any other observation even if the caller has to rescan.
  beginScan(scope?: ScanScope) {
    // The first directory listing establishes membership. Compare stamps
    // once the command has finished its first complete walk.
    if (!this.stamps) return (current: Map<string,string>) => {
      this.initialChecks.push(initial => this.compare(initial,current,scope));
    };
    const before = new Map(this.stamps);
    return (current: Map<string,string>) => this.compare(before,current);
  }

  beginRead(name: string) {
    const before = this.stamps?.get(name);
    return (read?: SourceRead) => {
      const compare = (prior?: string) => {
        if (!read) return this.record(name);
        const {initial,after,current,bytes} = read;
        if (initial === after && after === current) {
          if (initial !== prior) this.record(name,initial,prior !== undefined);
          return;
        }
        // A diagnostic spanning a save is still unusable for navigation.
        // Only matching bytes and verified endpoints explain the transition.
        // A replacement save unlinks the old descriptor (no final stamp).
        if (initial === prior && (after === undefined || after === initial || after === current)) {
          try {
            const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
            return this.record(name,current,true,textHash(text));
          } catch { /* Invalid bytes cannot prove a save. */ }
        }
        this.record(name);
      };
      if (this.stamps) compare(before);
      else this.initialChecks.push(initial => compare(initial.get(name)));
    };
  }

  compare(before: Map<string,string>, current: Map<string,string>, scope?: ScanScope): void {
    for (const name of changedPaths(before,current)) {
      if (scope && !scope(name,current.has(name) ? 'stamp' : 'absence')) continue;
      const existed = before.has(name);
      this.record(name,existed ? current.get(name) : undefined,existed);
    }
  }

  // A rename target may first appear in a retry that is itself interrupted.
  private additions(current: ReadonlyMap<string,string>): void {
    for (const scan of this.initialScans) {
      for (const name of current.keys()) if (scan.absent(name)) this.record(name,undefined,false);
    }
  }

  interrupted(scan: InputsChanged, scope?: ScanScope): void {
    if (!this.stamps && scan.partial && !scope) this.additions(scan.partial);
    for (const [name,value] of scan.partial ?? []) {
      if (scope && !scope(name,'stamp')) continue;
      if (!this.stamps) this.listed(name,value);
      if (this.stamps || this.initialStamps.get(name) !== value) this.record(name,value);
    }
    for (const name of scan.paths) {
      if (scope && !scope(name,'missing')) continue;
      if (this.stamps && name.endsWith(path.sep)) this.directoryChanged(name);
      else this.record(name);
    }
    // Interpret deletions against earlier listings, never their own failed stat.
    if (!this.stamps && scan.partial) {
      if (!scope) this.initialScans.push(scan);
      else this.initialChecks.push(initial => {
        for (const name of initial.keys()) if (scope(name,'absence') && scan.absent(name)) this.record(name);
      });
    }
    for (const name of this.stamps?.keys() ?? []) if (scan.absent(name)) this.record(name);
  }

  directoryChanged(prefix: string, created = false): void {
    if (!this.stamps) {
      // A creation precedes both the command and notification scans.
      // Its descendants were absent unless an earlier listing says otherwise.
      const dir = prefix.slice(0,-1);
      if (created && dir && !this.initialDirectories.has(prefix) && !this.enumerated.has(dir) &&
          !this.enumerated.get(path.dirname(dir))?.has(path.basename(dir))) this.enumerated.set(dir,new Set());
      this.initialDirectories.add(prefix);
      return;
    }
    for (const name of this.stamps.keys()) if (name.startsWith(prefix)) this.record(name);
  }

  observe(name: string, file: string, event: DiskEvent = 'change'): string | undefined {
    const value = event === 'delete' ? undefined : currentInput(file,name,this.tracking);
    this.record(name,value,event !== 'create');
    return value;
  }
  record(name: string, value?: string, existed = true, text?: string): void {
    const proof = this.proofs.get(name);
    const expected = this.stamps ? this.stamps.get(name) : proof?.value;
    if (value && value === expected && (!text || text === proof?.text)) return;
    this.revokeLaunch();
    const first = this.changes.get(name);
    if (first) {
      if (first.stamp !== value || (text && first.text && text !== first.text)) first.stamp = undefined;
      first.text ??= text;
      return;
    }
    // A scan can already include a creation or omit a deletion. Until a
    // baseline exists, the first event establishes prior membership.
    if (this.stamps) existed = this.stamps.has(name);
    else if (this.initialStamps.has(name)) existed = this.initialStamps.get(name) !== undefined;
    else if (this.initiallyAbsent(name) || this.initialScans.some(scan => scan.absent(name))) existed = false;
    this.changes.set(name,{existed,stamp:value,text});
  }
  saved(name: string, file: string, text?: string, expected?: string): Promise<string | undefined> {
    if (text === undefined) {
      this.record(name);
      return Promise.resolve(undefined);
    }
    const generation = this.generation;
    const operation = verifiedSave(file,text,this.tracking,name,expected).then(value => {
      if (generation !== this.generation) return;
      // A verified save may advance a stamp, but only a fresh confirmation
      // can admit a new input, even if it disappears before the next scan.
      const existing = this.stamps ? this.stamps.has(name) : this.initialStamps.get(name) != null;
      if (!value || !existing) {this.record(name); return;}
      const change = this.changes.get(name), hash = textHash(text);
      if (change?.stamp === value && (!change.text || change.text === hash)) this.changes.delete(name);
      this.stamps?.set(name,value);
      this.proofs.set(name,{file,text:hash,value});
      return value;
    });
    this.waitFor(operation);
    return operation;
  }

  waitFor(operation: Promise<unknown>): void {
    this.pending.add(operation);
    void operation.then(() => this.pending.delete(operation), () => this.pending.delete(operation));
  }
  async account(name: string, file: string, text: string): Promise<string | undefined> {
    await this.settled();
    const proof = this.proofs.get(name);
    // Keep the identity verified at notification time. The caller compares
    // it with the scan, including a scan that preceded this save.
    if (proof?.file === file && proof.text === textHash(text)) return proof.value;
    return this.saved(name,file,text);
  }
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }
  get checking(): boolean {return this.pending.size > 0;}
  get changed(): boolean {return this.checking || this.changes.size > 0;}
  matches(current: Map<string,string>): boolean {
    return !this.changed && (!this.stamps || sameInputs(this.stamps,current));
  }
  reset(current: Map<string,string>): boolean {
    const next = new Map(current);
    // Compare drafts and partial scans with the first complete listing.
    // Allow a verified editor save of an existing input across the scan.
    if (!this.stamps) {
      this.additions(current);
      for (const prefix of this.initialDirectories) {
        for (const name of current.keys()) if (name.startsWith(prefix)) this.record(name);
      }
      this.initialDirectories.clear();
      this.initialScans.length = 0;
      for (const [name,before] of this.initialStamps) {
        const after = this.proofs.get(name)?.value;
        const seen = current.get(name);
        if (seen !== before && (!after || seen !== after)) this.record(name);
        if (after && seen === before) next.set(name,after);
      }
      if (this.initialChecks.length) {
        // A diagnostic can finish on either side of a verified Auto Save.
        // record() already accepts its verified end stamp.
        const baseline = new Map(current);
        for (const name of this.proofs.keys()) {
          const prior = this.initialStamps.get(name);
          if (prior) baseline.set(name,prior);
        }
        for (const check of this.initialChecks) check(baseline);
        this.initialChecks.length = 0;
      }
    } else this.compare(this.stamps,current);
    // Reset the scan independently of the prompt. A retry can collect
    // several observations before a stable batch is ready to show.
    const changed = this.changed;
    for (const [name,{existed}] of this.changes) {
      if (!this.affected.has(name)) this.affected.set(name,existed);
    }
    this.initialStamps.clear();
    this.enumerated.clear();
    this.generation++;
    this.proofs.clear();
    this.stamps = next;
    this.changes.clear();
    return changed;
  }

  takeChanges(current: Map<string,string>) {
    const groups: Record<string,string[]> = {Added:[], Modified:[], Removed:[], Temporary:[], 'Changed directories':[]};
    for (const [name,existed] of this.affected) {
      if (name.endsWith(path.sep)) {groups['Changed directories'].push(name); continue;}
      const group = current.has(name) ? (existed ? 'Modified' : 'Added') : (existed ? 'Removed' : 'Temporary');
      groups[group].push(name);
    }
    this.affected.clear();
    return groups;
  }
}
