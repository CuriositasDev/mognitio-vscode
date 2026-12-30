import * as vscode from 'vscode';
import {lstatSync} from 'node:fs';
import * as path from 'node:path';
import {contains} from './policy';
import {keyOf, manifest, type ProtectedFolder} from './projectContext';
import type {ProjectState} from './projectHistory';
import {notifyInputs, type DiskEvent} from './projectInputs';
import type {Destination} from './projectPrompts';
import type {ExecutionResult, ProjectSupervisor} from './projectSupervisor';

const identity = (file: {dev: string, ino: string}) => file.dev + ':' + file.ino;

// One destination, one grant. Workspace changes and input observations share
// its lifetime, from confirmation through the last publication response.
export class BuildPublication implements vscode.Disposable {
  private areas = new Map<string,string>();
  private pending = new Set<Promise<void>>();
  private warning?: string;
  private subscriptions: vscode.Disposable[];
  private protectedPaths: string[] = [];
  private committing?: Set<string>;
  get revision(): ReadonlyMap<string,string> {return this.areas;}

  constructor(private readonly folder: string, private readonly output: Destination,
              private readonly supervisor: ProjectSupervisor, private readonly stop: (reason:string)=>void) {
    // Include unselected projects and non-language files in their source trees.
    const watcher = vscode.workspace.createFileSystemWatcher('**/{mognitio.toml,src/**}');
    this.subscriptions = [watcher,watcher.onDidChange(this.changed('change')),
      watcher.onDidCreate(this.changed('create')),watcher.onDidDelete(this.changed('delete'))];
  }

  private changed = (kind: DiskEvent) => (uri: vscode.Uri) => {
    if (uri.scheme !== 'file' || !this.protectedPaths.some(area => contains(area,uri.fsPath))) return;
    notifyInputs(uri,kind);
    if (kind === 'delete') return;
    try {
      const info = lstatSync(uri.fsPath,{bigint:true,throwIfNoEntry:false});
      if (info) this.input(keyOf(info));
    } catch { /* A notification alone cannot establish a file identity. */ }
  };

  input(key: string): void {
    if (!this.subscriptions.length) return;
    if (this.output.previous && key === identity(this.output.previous)) {
      this.conflict('The approved output was observed as a protected workspace input.');
    }
    // The new inode becomes known to the host only after the rename.
    this.committing?.add(key);
  }

  beforeCommit(): void {this.committing ??= new Set();}

  conflict(message: string): void {
    if (this.warning) return;
    this.warning = message;
    this.stop(message);
  }

  update(areas: ProtectedFolder[], paths: string[]): void {
    if (!this.subscriptions.length) return;
    const next = new Map<string,string>();
    const changed = areas.filter(area => {
      const key = JSON.stringify(area);
      next.set(area.folder,key);
      return this.areas.get(area.folder) !== key;
    }).map(area => ({...area,selected:area.folder === this.folder}));
    if (!changed.length && this.areas.size === next.size) return;
    this.areas = next;
    this.protectedPaths = areas.flatMap(a => [path.join(a.folder,'src'),path.join(a.folder,manifest),a.source,a.manifest]);
    const check = this.supervisor.protect(changed,paths).then(({warning}) => {
      if (warning) this.warning ??= warning;
    }, error => this.conflict('Cannot verify the protected workspace areas. ' + String(error)));
    this.pending.add(check);
    void check.then(() => this.pending.delete(check));
  }

  async complete(result: ExecutionResult, state: ProjectState, generation: number): Promise<void> {
    const {history} = state;
    const {artifact} = result;
    if (!artifact) {
      this.dispose();
      if (result.cleanupPending || result.status === 'pending' || result.status === 'failed') history.discard(this.output.path);
      return;
    }
    if (!this.warning && !result.cleanupPending && history.entry && generation === history.generation && !state.disposed) {
      try {await history.remember(artifact,generation);}
      catch {this.warning ??= 'Cannot verify this output for future replacement.';}
    }
    // Updates can arrive during rename, fsync or retention of the file handle.
    while (this.pending.size) await Promise.all([...this.pending]);
    this.dispose();
    if (this.committing?.has(identity(artifact))) this.warning ??= 'The published output was observed as a protected workspace input.';
    if (this.warning || result.cleanupPending) history.discard(artifact.path);
    if (this.warning) {
      result.error = [result.error,'Published ' + artifact.path + '. ' + this.warning +
        ' Check the output before rebuilding. It will not be offered for replacement.'].filter(Boolean).join(' ');
    }
  }

  dispose(): void {for (const d of this.subscriptions.splice(0)) d.dispose();}
}
