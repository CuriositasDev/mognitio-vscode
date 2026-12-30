import * as vscode from 'vscode';
import * as path from 'node:path';
import {createHash} from 'node:crypto';
import {constants, promises as fs} from 'node:fs';
import type {FileHandle} from 'node:fs/promises';
import {currentInput, entryOf, inputStamp, keyOf, manifest, type Entry, type ManifestObserver, type ManifestTracking,
  Project, readInputFile, relativeInput, sameInputs, stamp} from './projectContext';
import type {ArtifactIdentity} from './projectSupervisor';

function close(fd: FileHandle): void {void fd.close().catch(() => {});}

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

// Only a decoded change advances the entry generation. An incomplete edit hides
// candidates but does not turn a temporary syntax error into a different entry.
export class Candidates {
  generation = 0;
  private last?: string;
  private diskObserved = false;
  private lastDisk?: string;
  entry?: Entry;
  args: string[] = [];
  private outputs = new Map<string,{value: ArtifactIdentity, file: FileHandle}>();

  observe(text: string): void {
    this.select(entryOf(text));
  }
  observeDisk(text: string, draft?: string): void {
    const entry = entryOf(text);
    const key = entry && JSON.stringify(entry);
    // A repeated disk read is not a transition away from an unsaved entry.
    // Still account for a real intervening change before selecting the draft.
    // Even an incomplete initial file establishes a baseline.
    if (draft === undefined || (key && this.diskObserved && key !== this.lastDisk)) this.select(entry);
    this.diskObserved = true;
    if (key) this.lastDisk = key;
    if (draft !== undefined) this.observe(draft);
  }
  private select(entry: Entry | undefined): void {
    if (entry) {
      const key = JSON.stringify(entry);
      if (this.last !== undefined && this.last !== key) this.forget();
      this.last = key;
    }
    this.entry = entry;
  }
  forget(): void {
    this.generation++;
    this.entry = this.last = undefined;
    this.args = [];
    for (const out of this.outputs.values()) close(out.file);
    this.outputs.clear();
  }
  get retained(): boolean {return !!this.args.length || !!this.outputs.size;}
  previous(file: string): ArtifactIdentity | undefined {return this.entry && this.outputs.get(file)?.value;}
  discard(file: string): void {
    const old = this.outputs.get(file);
    if (old) close(old.file);
    this.outputs.delete(file);
  }
  async remember(value: ArtifactIdentity, generation: number): Promise<void> {
    const file = await fs.open(value.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let retained = false;
    try {
      const st = await file.stat({bigint:true});
      if (generation !== this.generation || !this.entry) return;
      if (String(st.dev) !== value.dev || String(st.ino) !== value.ino || !st.isFile() || st.nlink !== 1n) {
        throw new Error('The published file changed. Check the destination before rebuilding.');
      }
      this.discard(value.path);
      this.outputs.set(value.path, {value, file});
      retained = true;
    } finally {if (!retained) close(file);}
  }
}

/** Bind an editor snapshot to one stable, regular UTF-8 input, including UTF-8 BOM. */
export async function verifiedSave(file: string, text: string, tracking?: ManifestTracking, name = path.basename(file)): Promise<string | undefined> {
  if (typeof text !== 'string') return;
  try {
    const observed = await readInputFile(file,name,tracking);
    if (observed && new TextDecoder('utf-8',{fatal:true}).decode(observed.bytes) === text) return observed.identity;
  } catch { /* Missing, unsafe or undecodable inputs cannot verify an editor save. */ }
}

// Keep disk evidence from project selection through the launch decision.
// Watcher and editor save events can arrive in either order. A save accounts
// for one exact file stamp, never for a later write to the same path.
export class InputReview {
  private changes = new Map<string,string | undefined>();
  private requiresReview = false;
  private moved?: string;
  private stamps?: Map<string,string>;
  private initialDrafts = new Map<string,string | undefined>();
  private pending = new Set<Promise<string | undefined>>();
  private proofs = new Map<string,{file: string; text: string; value: string}>();
  private generation = 0;

  // An explicit undefined remembers a draft outside this project. An alias
  // can move a draft in either direction, even as Auto Save makes it clean.
  readonly drafts = new Map<vscode.TextDocument,string | undefined>();
  constructor(private readonly tracking?: ManifestTracking) {}

  track(name: string | undefined, doc: vscode.TextDocument): void {
    if (this.drafts.has(doc)) {
      const original = this.drafts.get(doc);
      if (original !== name) this.moved ??= original ?? name;
      if (doc.isClosed) this.drafts.delete(doc);
    } else if (doc.isDirty && !doc.isClosed) {
      this.drafts.set(doc,name);
      if (!this.stamps && name && !this.initialDrafts.has(name)) {
        this.initialDrafts.set(name,currentInput(doc.uri.fsPath,name,this.tracking?.manifestUnavailable));
      }
    }
  }

  checkDrafts(current: Map<string,vscode.TextDocument>): void {
    for (const [doc,name] of this.drafts) {
      if (name && !doc.isClosed && current.get(name) !== doc) this.moved ??= name;
    }
    if (this.moved) throw new Error('The save destination changed. Review ' + this.moved + ' before retrying.');
  }

  // A scan can straddle a verified save. Accept both ends of that transition,
  // but remember any other observation even if the caller has to rescan.
  beginScan() {
    if (!this.stamps) return;
    const before = new Map(this.stamps);
    return (current: Map<string,string>) => {
      if (before.size !== current.size) this.requiresReview = true;
      for (const [name,value] of current) {
        if (!before.has(name)) this.requiresReview = true;
        else if (before.get(name) !== value) this.record(name,value);
      }
    };
  }

  observe(name: string, file: string, removed: boolean): string | undefined {
    const value = removed ? undefined : currentInput(file,name,this.tracking?.manifestUnavailable);
    this.record(name,value);
    return value;
  }
  record(name: string, value?: string): void {
    const expected = this.stamps ? this.stamps.get(name) : this.proofs.get(name)?.value;
    if (!value || value !== expected) {
      if (this.changes.has(name) && this.changes.get(name) !== value) this.requiresReview = true;
      this.changes.set(name,value);
    }
  }
  saved(name: string, file: string, text?: string): Promise<string | undefined> {
    if (text === undefined) {
      this.requiresReview = true;
      return Promise.resolve(undefined);
    }
    const generation = this.generation;
    const operation = verifiedSave(file,text,this.tracking,name).then(value => {
      if (generation !== this.generation) return;
      // A verified save may advance a stamp, but only a fresh confirmation
      // can admit a new input, even if it disappears before the next scan.
      const existing = this.stamps ? this.stamps.has(name) : this.initialDrafts.get(name) !== undefined;
      if (!value || !existing) {this.requiresReview = true; return;}
      if (this.changes.get(name) === value) this.changes.delete(name);
      this.stamps?.set(name,value);
      this.proofs.set(name,{file,text:createHash('sha256').update(text,'utf16le').digest('hex'),value});
      return value;
    });
    this.pending.add(operation);
    void operation.then(() => this.pending.delete(operation), () => this.pending.delete(operation));
    return operation;
  }
  async account(name: string, file: string, text: string): Promise<string | undefined> {
    await this.settled();
    const proof = this.proofs.get(name);
    // Keep the identity verified at notification time. The caller compares
    // it with the scan, including a scan that preceded this save.
    if (proof?.file === file && proof.text === createHash('sha256').update(text,'utf16le').digest('hex')) return proof.value;
    return this.saved(name,file,text);
  }
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }
  get changed(): boolean {return this.pending.size > 0 || this.requiresReview || this.changes.size > 0;}
  matches(current: Map<string,string>): boolean {
    return !this.changed && (!this.stamps || sameInputs(this.stamps,current));
  }
  reset(current: Map<string,string>): boolean {
    const next = new Map(current);
    // The initial scan may straddle Auto Save. Only an existing draft can
    // transition from its selection stamp to a verified editor write.
    if (!this.stamps) {
      for (const [name,before] of this.initialDrafts) {
        const after = this.proofs.get(name)?.value;
        const seen = current.get(name);
        if (seen !== before && (!after || seen !== after)) this.requiresReview = true;
        if (after && seen === before) next.set(name,after);
      }
      this.initialDrafts.clear();
    }
    const changed = !this.matches(current);
    this.generation++;
    this.proofs.clear();
    this.stamps = next;
    this.changes.clear();
    this.requiresReview = false;
    return changed;
  }
}

export class ProjectState implements vscode.Disposable, ManifestTracking {
  readonly history = new Candidates();
  readonly subscriptions: vscode.Disposable[] = [];
  private timeline = Promise.resolve();
  private pending = 0;
  get observing(): boolean {return this.pending > 0;}
  revision = 0;
  saved?: Set<string>;
  review?: InputReview;
  disposed = false;
  executing?: {
    stamps: Map<string,string>, changed: boolean,
    observing?: (pending: boolean) => void,
    manifestChanged?: (entry: Entry | undefined) => void
  };

  constructor(readonly project: Project, private directory: FileHandle | undefined,
              private onIdle?: (state: ProjectState) => void,
              readonly lostRoot?: (project: Project) => void,
              private readonly entryLost?: (project: Project) => void) {
    const capture = (doc: vscode.TextDocument, edited: boolean, saved = false) => {
      if (doc.uri.scheme !== 'file') return;
      const name = relativeInput(project, doc.uri.fsPath);
      this.review?.track(name,doc);
      if (!name) return;
      if (saved) this.saved?.add(name);
      if (saved && this.review) {
        let text: string | undefined;
        try {text = doc.getText();} catch { /* A missing editor snapshot cannot account for a save. */ }
        void this.review.saved(name,doc.uri.fsPath,text);
      }
      if (edited) {
        this.revision++;
        if (this.executing) this.executing.changed = true;
      }
      if (name === manifest) {
        if (doc.isClosed) this.disk();
        else {
          const text = doc.getText();
          if (edited) this.executing?.manifestChanged?.(entryOf(text));
          this.observeManifest(text);
        }
      }
    };
    this.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument(e => capture(e.document, e.contentChanges.length > 0)),
      vscode.workspace.onDidSaveTextDocument(d => capture(d, false, true)),
      vscode.workspace.onDidOpenTextDocument(d => capture(d, d.isDirty)),
      vscode.workspace.onDidCloseTextDocument(d => capture(d, false))
    );
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(project.folder), '{mognitio.toml,src/**/*}'));
    const event = (uri: vscode.Uri, removed: boolean) => {
      if (this.disposed) return;
      const name = relativeInput(project, uri.fsPath);
      if (!name) return;
      const active = this.executing;
      const review = this.review;
      const value = review?.observe(name,uri.fsPath,removed);
      if (name === manifest) {
        // A later asynchronous read may already see a restored file.
        // Share the first observation with history and active operations.
        if (removed) this.forgetEntry();
        const observed = (review || removed) ? value : currentInput(uri.fsPath,name,this.manifestUnavailable);
        if (active && (!observed || observed !== active.stamps.get(name))) active.changed = true;
        this.disk();
        return;
      }
      if (!active) return;
      if (removed || !active.stamps.has(name)) active.changed = true;
      else void fs.lstat(uri.fsPath, {bigint:true}).then(s => {
        if (stamp(s) !== active.stamps.get(name)) active.changed = true;
      }, () => {active.changed = true;});
    };
    this.subscriptions.push(watcher, watcher.onDidChange(u => event(u,false)),
      watcher.onDidCreate(u => event(u,false)), watcher.onDidDelete(u => event(u,true)));
  }

  beginReview() {
    const review = this.review = new InputReview(this);
    const saved = this.saved = new Set<string>();
    const initialRevision = this.revision;
    documents(this.project,review);
    return {state:this,review,saved,initialRevision};
  }

  async openDirectory(): Promise<void> {
    if (this.directory) return;
    const directory = await fs.open(this.project.root,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (keyOf(await directory.stat({bigint:true})) !== this.project.key || this.disposed) {
        throw new Error('Project replaced.');
      }
      this.directory = directory;
    } catch (error) {await directory.close(); throw error;}
  }

  readonly manifestUnavailable = () => this.forgetEntry();

  forgetEntry(): void {
    if (this.disposed) return;
    this.history.forget();
    this.entryLost?.(this.project);
    this.executing?.manifestChanged?.(undefined);
  }

  private enqueue(observation: string | Promise<string | undefined>, draft?: string): void {
    // Hold outstanding grants from receipt until every earlier observation
    // has been interpreted, including an entry change followed by a reversal.
    if (++this.pending === 1) this.executing?.observing?.(true);
    this.timeline = this.timeline.then(async () => {
      const generation = this.history.generation;
      try {
        const text = await observation;
        if (this.disposed || text === undefined) return;
        if (typeof observation === 'string') this.history.observe(text);
        else this.history.observeDisk(text,draft);
      } catch {
        if (!this.disposed) this.history.forget();
      }
      if (!this.disposed && generation !== this.history.generation) this.entryLost?.(this.project);
    }).then(() => {
      if (this.disposed) return;
      this.executing?.manifestChanged?.(this.history.entry);
      if (--this.pending === 0) this.executing?.observing?.(false);
      if (!this.history.retained) this.onIdle?.(this);
    });
  }
  private disk(): void {
    // Start the read at notification time and apply observations in arrival order.
    const observation = (async () => {
      const file = await fs.open(path.join(this.project.root, manifest), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        inputStamp(await file.stat({bigint:true}));
        return await file.readFile('utf8');
      } finally {await file.close();}
    })();
    this.observeManifest(observation);
  }

  // Disk reads and editor events share one ordered timeline. Keep a dirty
  // editor's entry selected after accounting for any intervening disk value.
  readonly observeManifest: ManifestObserver = observation => {
    if (typeof observation !== 'string') void observation.catch(() => {});
    if (this.disposed) return;
    if (typeof observation === 'string') return this.enqueue(observation);
    try {
      const doc = documents(this.project,this.review).get(manifest);
      this.enqueue(observation,doc?.isDirty ? doc.getText() : undefined);
    } catch {
      this.forgetEntry();
    }
  };
  async refresh(): Promise<void> {
    // Establish the disk baseline even when the command starts with a draft.
    this.disk();
    await this.settled();
    if (!this.directory || keyOf(await this.directory.stat({bigint:true})) !== this.project.key) throw new Error('Project directory changed.');
  }
  private async settled(): Promise<void> {
    let pending;
    do {pending = this.timeline; await pending;} while (pending !== this.timeline);
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const item of this.subscriptions) item.dispose();
    this.history.forget();
    if (this.directory) close(this.directory);
  }
}
