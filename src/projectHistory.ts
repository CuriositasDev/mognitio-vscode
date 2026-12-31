import * as vscode from 'vscode';
import * as path from 'node:path';
import {documents, InputReview, watchInputs} from './projectInputs';
import {constants, lstatSync, promises as fs} from 'node:fs';
import type {FileHandle} from 'node:fs/promises';
import {changedPaths, currentInput, editorStamp, entryOf, inputStamp, InputsChanged, type InputScan, type Inputs, inspectInputs, keyOf, manifest, type Entry, type ManifestObserver, type ManifestTracking, type SourceRead,
  Project, relativeInput, sameRoot} from './projectContext';
import type {ArtifactIdentity} from './projectSupervisor';

function close(fd: FileHandle): void {void fd.close().catch(() => {});}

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

export class ProjectState implements vscode.Disposable, ManifestTracking {
  readonly history = new Candidates();
  readonly subscriptions: vscode.Disposable[] = [];
  private timeline = Promise.resolve();
  private pending = new Set<Promise<unknown>>();
  get observing(): boolean {return this.pending.size > 0;}
  revision = 0;
  review?: InputReview;
  disposed = false;
  executing?: {
    stamps: Map<string,string>, changed: boolean, diskChanged?: () => void,
    build?: {done: Promise<void>; hasDirectory: Inputs['hasDirectory']};
    revokeLaunch?: () => void,
    observing?: (pending: boolean) => void,
    manifestChanged?: (entry: Entry | undefined) => void
  };

  constructor(readonly project: Project, private directory: FileHandle | undefined,
              private onIdle?: (state: ProjectState) => void,
              readonly lostRoot?: (project: Project, reason?: string) => void,
              private readonly entryLost?: (project: Project) => void,
              readonly observeInput?: (key: string) => void) {
    const diskInput = (name: string, value?: string) => {
      const active = this.executing;
      if (!active || (value && value === active.stamps.get(name))) return;
      active.changed = true;
      active.diskChanged?.();
    };
    const capture = (doc: vscode.TextDocument, edited: boolean, saved = false) => {
      if (doc.uri.scheme !== 'file') return;
      const name = relativeInput(project, doc.uri.fsPath);
      this.review?.track(name,doc);
      if (!name) return;
      if (saved && !sameRoot(project)) {
        this.review?.destinationChanged(name);
        this.lostRoot?.(project,'The selected project changed. Select the project again.');
        return;
      }
      if (saved && this.review && !this.review.onSave(name,doc)) return;
      if (edited) {
        this.review?.record(name);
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
      if (saved && this.executing) diskInput(name,editorStamp(project.root,name,doc.uri.fsPath,this));
    };
    this.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument(e => capture(e.document, e.contentChanges.length > 0)),
      vscode.workspace.onDidSaveTextDocument(d => capture(d, false, true)),
      vscode.workspace.onDidOpenTextDocument(d => capture(d, d.isDirty)),
      vscode.workspace.onDidCloseTextDocument(d => capture(d, false))
    );
    this.subscriptions.push(...watchInputs(project.root,project.folder,(name,kind,file) => {
      if (this.disposed) return;
      if (name !== manifest && !name.endsWith('.mgn')) {
        if (kind === 'change') return;
        const prefix = name && name + path.sep;
        this.review?.directoryChanged(prefix,kind === 'create');
        for (const input of this.executing?.stamps.keys() ?? []) {
          if (input.startsWith(prefix)) {diskInput(input); return;}
        }
        if (kind === 'create' && name) this.created(name,file);
        return;
      }
      if (name === manifest && kind === 'delete') {
        if (this.lostRoot) this.lostRoot(project,'The project manifest was removed or replaced.');
        else this.forgetEntry();
        return;
      }
      const value = this.review ? this.review.observe(name,file,kind) :
        kind === 'delete' ? undefined : currentInput(file,name,this);
      if (name === manifest) this.disk();
      diskInput(name,value);
    }));
  }

  // A folder can arrive in a single event, without any child notifications.
  // After launch the supervisor owns discovery. A second traversal here
  // would look like compiler access during native watch registration.
  private created(name: string, file: string): void {
    const {review} = this;
    if (!review) return;
    try {if (!lstatSync(file,{throwIfNoEntry:false})?.isDirectory()) return;} catch { /* Verify below. */ }
    // Record the listing itself. A later failed stat or unreadable child
    // does not erase names already seen, or imply anything about siblings.
    const scan = inspectInputs(this.project.root,{
      observeInput:this.observeInput,
      observeDirectory:(dir,entries) => {
        for (const child of entries) {
          if (child.isFile() && child.name.endsWith('.mgn')) review.record(path.join(dir,child.name),undefined,false);
        }
      }
    },{subtree:name,directory:review.watchDirectory});
    this.trackSources(scan.then(result => result.stamps.size > 0,() => {
      review.record(name + path.sep);
      return true;
    }));
  }

  // An earlier terminal may inspect the disk during a newer operation. Use
  // the active operation's baseline, never the contents of the old result.
  observeSources(inputs: Promise<Map<string,string>>, scan: InputScan): void {
    const {review,executing} = this;
    if (!review && !executing) return;
    const remaining = scan.remaining();
    const compare = review?.beginScan(remaining);
    this.trackSources(inputs.then(stamps => {
      compare?.(stamps);
      // Manifest reads already go through the shared entry observer.
      if (executing) {
        for (const name of changedPaths(executing.stamps,stamps)) if (name !== manifest) return true;
      }
      return false;
    }, error => {
      if (error instanceof InputsChanged) review?.interrupted(error,remaining);
      else review?.record('src' + path.sep);
      return true;
    }));
  }

  // A file can be replaced after a diagnostic listing, even during the read.
  observeRead(name: string, read: Promise<SourceRead | undefined>): void {
    const {review,executing} = this;
    if (name === manifest) {this.track(read); return;}
    if (!review && !executing) return;
    const compare = review?.beginRead(name);
    this.trackSources(read.then(value => {
      compare?.(value);
      return !value || value.initial !== value.after || value.after !== value.current ||
        (!!executing && executing.stamps.get(name) !== value.initial);
    }));
  }

  private trackSources(result: Promise<boolean>): void {
    const {executing} = this;
    const observation = result.then(changed => {
      if (changed && executing && executing === this.executing) {
        executing.changed = true;
        executing.diskChanged?.();
      }
    });
    this.review?.waitFor(observation);
    this.track(observation);
  }

  get observeDirectory() {return this.review?.observeDirectory;}

  beginReview() {
    const review = this.review = new InputReview(this);
    const initialRevision = this.revision;
    documents(this.project,review);
    return {review,initialRevision};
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

  track(observation: Promise<unknown>): void {
    if (this.pending.has(observation)) return;
    this.pending.add(observation);
    if (this.pending.size === 1) this.executing?.observing?.(true);
    const done = () => {
      this.pending.delete(observation);
      if (!this.observing && !this.disposed) this.executing?.observing?.(false);
    };
    void observation.then(done,done);
  }

  private enqueue(observation: string | Promise<string | undefined>, draft?: string): void {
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
      if (!this.history.retained) this.onIdle?.(this);
    });
    this.track(this.timeline);
  }
  private disk(): void {
    // Start the read at notification time and apply observations in arrival order.
    const observation = (async () => {
      const file = await fs.open(path.join(this.project.root, manifest), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        inputStamp(await file.stat({bigint:true}),this);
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
    // Membership loss already cancelled the operation and released its handle.
    if (this.disposed) return;
    if (!this.directory || keyOf(await this.directory.stat({bigint:true})) !== this.project.key) throw new Error('Project directory changed.');
  }
  async settled(): Promise<void> {
    while (this.observing) await Promise.all(this.pending);
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const item of this.subscriptions) item.dispose();
    this.history.forget();
    if (this.directory) close(this.directory);
  }
}
