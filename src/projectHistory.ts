import * as vscode from 'vscode';
import * as path from 'node:path';
import {constants, promises as fs} from 'node:fs';
import type {FileHandle} from 'node:fs/promises';
import {entryOf, keyOf, manifest, Project, relativeInput, stamp, type Entry} from './projectContext';
import type {ArtifactIdentity} from './projectSupervisor';

function close(fd: FileHandle): void {void fd.close().catch(() => {});}

export function documents(project: Project): Map<string, vscode.TextDocument> {
  const result = new Map<string, vscode.TextDocument>();
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.scheme !== 'file') continue;
    const name = relativeInput(project, doc.uri.fsPath);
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
  entry?: Entry;
  args: string[] = [];
  private outputs = new Map<string,{value: ArtifactIdentity, file: FileHandle}>();

  observe(text: string): void {
    const entry = entryOf(text);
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

export class ProjectState implements vscode.Disposable {
  readonly history = new Candidates();
  readonly subscriptions: vscode.Disposable[] = [];
  private timeline = Promise.resolve();
  revision = 0;
  saved?: Set<string>;
  disposed = false;
  executing?: {
    stamps: Map<string,string>, changed: boolean,
    manifestChanged?: (entry: Entry | undefined) => void
  };

  constructor(readonly project: Project, private directory: FileHandle,
              private onIdle?: (state: ProjectState) => void) {
    const capture = (doc: vscode.TextDocument, edited: boolean, saved = false) => {
      if (doc.uri.scheme !== 'file') return;
      const name = relativeInput(project, doc.uri.fsPath);
      if (!name) return;
      if (saved) this.saved?.add(name);
      if (edited) {
        this.revision++;
        if (this.executing) this.executing.changed = true;
      }
      if (name === manifest) {
        if (doc.isClosed) this.disk();
        else {
          const text = doc.getText();
          if (edited) this.executing?.manifestChanged?.(entryOf(text));
          this.enqueue(() => text);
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
      if (name === manifest) {
        if (removed) {
          this.history.forget();
          this.executing?.manifestChanged?.(undefined);
        }
        this.disk();
      }
      const active = this.executing;
      if (!active) return;
      if (removed || !active.stamps.has(name)) active.changed = true;
      else void fs.lstat(uri.fsPath, {bigint:true}).then(s => {
        if (stamp(s) !== active.stamps.get(name)) active.changed = true;
      }, () => {active.changed = true;});
    };
    this.subscriptions.push(watcher, watcher.onDidChange(u => event(u,false)),
      watcher.onDidCreate(u => event(u,false)), watcher.onDidDelete(u => event(u,true)));
  }

  private enqueue(read: () => string | Promise<string>): void {
    this.timeline = this.timeline.then(async () => {
      const text = await read();
      if (!this.disposed) this.history.observe(text);
    }).catch(() => this.history.forget()).then(() => {
      if (this.disposed) return;
      this.executing?.manifestChanged?.(this.history.entry);
      if (!this.history.retained) this.onIdle?.(this);
    });
  }
  private disk(): void {
    // Start the read at notification time and apply observations in arrival order.
    const observation = (async () => {
      const file = await fs.open(path.join(this.project.root, manifest), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile()) throw new Error('Invalid project manifest.');
        return await file.readFile('utf8');
      } finally {await file.close();}
    })();
    void observation.catch(() => {});
    this.enqueue(() => observation);
    try {
      const dirty = documents(this.project).get(manifest);
      if (dirty?.isDirty) {
        const text = dirty.getText();
        this.enqueue(() => text);
      }
    } catch {
      this.history.forget();
      this.executing?.manifestChanged?.(undefined);
    }
  }
  async refresh(): Promise<void> {
    const current = documents(this.project).get(manifest);
    if (current?.isDirty) {
      const text = current.getText();
      this.enqueue(() => text);
    } else this.disk();
    let pending;
    do {pending = this.timeline; await pending;} while (pending !== this.timeline);
    if (keyOf(await this.directory.stat({bigint:true})) !== this.project.key) throw new Error('Project directory changed.');
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const item of this.subscriptions) item.dispose();
    this.history.forget();
    close(this.directory);
  }
}
