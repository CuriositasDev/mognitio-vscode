import * as vscode from 'vscode';
import {unsupportedEnvironment} from './policy';
import {captureProtection, discover, type Exclusion, type Project, resolveFolder, ubuntu} from './projectContext';
import {ProjectState} from './projectHistory';
import {ProjectLinks} from './projectLinks';
import {ProjectOperation} from './projectOperation';
import {folders, type LanguageServer, selectProject, titleOf} from './projectPrompts';
import {Cancelled} from './projectSave';
import {checkLocation} from './projectInputs';
import type {ProjectCommand} from './projectSupervisor';

function checkEnvironment(): void {
  if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before running project commands.');
  if (vscode.env.uiKind !== vscode.UIKind.Desktop || process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP ||
      unsupportedEnvironment(process.platform, process.arch, vscode.env.remoteName)) {
    throw new Error('Project commands require a local Ubuntu amd64 desktop.');
  }
  folders();
}

export class ProjectCommands {
  // Keep the last observed root for each open folder, even when only a
  // diagnostic terminal remains and the heavier ProjectState was released.
  private roots = new Map<string,Project & {membership: symbol}>();
  private states = new Map<string,ProjectState>();
  private active = new Map<string,ProjectOperation>();
  private links?: ProjectLinks;
  private closed = false;
  private workspaceGeneration = 0;

  get generation() {return this.workspaceGeneration;}

  constructor(readonly extensionPath: string, readonly server: (folder: string) => LanguageServer) {}

  foldersChanged(event: vscode.WorkspaceFoldersChangeEvent): void {
    this.workspaceGeneration++;
    for (const removed of event.removed) {
      const prior = this.roots.get(removed.uri.fsPath);
      if (prior) this.lostRoot(prior);
    }
    if (!vscode.workspace.isTrusted || this.closed) {this.revoke(); return;}
    // Capture the new workspace even when no language server is running.
    const local = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file' && !f.uri.authority);
    this.inspectWorkspace(local.map(f => f.uri.fsPath));
  }

  readonly observeInput = (key: string) => {
    for (const task of this.active.values()) task.publication?.input(key);
  };

  // Reconcile every observation before filtering candidates or showing the
  // picker. Closing a picker cannot undo an identity change it has observed.
  private inspectFolder = (folder: string): Project | undefined => {
    const prior = this.roots.get(folder);
    const current = resolveFolder(folder);
    if (prior) {
      if (current?.key !== prior.key || current.root !== prior.root) this.lostRoot(prior);
      else if (current.source === prior.source && current.sourceKey === prior.sourceKey) return prior;
    }
    if (!current) return;
    // A source-tree change can refresh a project without rejoining the workspace.
    const project = {...current,membership:this.roots.get(folder)?.membership ?? Symbol()};
    this.roots.set(folder,project);
    return project;
  };

  private excluded = ({project,message}: Exclusion): void => {
    this.lostRoot(project,message);
  };

  // Root evidence from any component ends the same membership. Never
  // revoke a newer project that happens to reuse an old display path.
  readonly lostRoot = ({root,folder,key}: Pick<Project,'root'|'folder'|'key'>, failure?: string): void => {
    const matches = (p: Project) => p.folder === folder && p.root === root;
    const prior = this.roots.get(folder);
    if (prior?.key === key && matches(prior)) this.roots.delete(folder);
    const task = this.active.get(key);
    if (task && matches(task.project)) task.cancel(failure);
    const state = this.states.get(key);
    if (state && matches(state.project)) this.drop(state);
    this.links?.invalidate(root,folder,key);
  };

  inspectWorkspace(paths = folders()) {
    return discover(paths,this.inspectFolder,this.excluded, (roots,manifests) => {
      const builds = [...this.active.values()].flatMap(t => t.publication ? [t.publication] : []);
      if (!builds.length) return;
      try {
        const live = folders();
        const areas = roots.map((project,i) => {
          if (!project) throw new Error('Cannot resolve ' + paths[i]);
          return captureProtection(project,manifests.get(project));
        });
        for (const build of builds) build.update(areas,live);
      } catch (error) {
        for (const build of builds) build.conflict('Cannot verify the protected workspace areas. ' + String(error));
      }
    });
  }

  resultLinks(): ProjectLinks {
    return this.links ??= new ProjectLinks((root,folder,key,failure) => this.lostRoot({root,folder,key},failure),
      (folder,key) => this.observerFor(folder,key), () => this.inspectWorkspace(), this.observeInput,
      folder => this.roots.get(folder)?.membership);
  }

  checkWorkspace(project: Project): void {
    if (this.closed || this.active.get(project.key)?.project !== project) throw new Cancelled();
    checkEnvironment();
    if (!folders().includes(project.folder)) throw new Error('The selected project was removed.');
  }

  async verifyRoot(state: ProjectState, guard: () => void) {
    const {project} = state;
    const {root,folder,key} = project;
    const task = this.active.get(key);
    if (!task) throw new Cancelled();
    for (;;) {
      guard();
      const membership = this.workspaceGeneration;
      checkLocation(state);
      const now = this.inspectWorkspace();
      checkLocation(state);
      guard();
      if (membership !== this.workspaceGeneration) continue;
      if (!now.projects.some(p => p.key === key && p.root === root && p.folder === folder && p.source === project.source)) {
        this.drop(state);
        throw new Error('The selected project changed. Select the project again.');
      }
      const areas = task.publication?.revision;
      await state.refresh();
      guard();
      const current = () => membership === this.workspaceGeneration && !state.observing &&
        now.current(project) && areas === task.publication?.revision && !state.disposed;
      if (current()) return current;
    }
  }

  private observerFor(folder: string, key = this.roots.get(folder)?.key) {
    const state = key && this.states.get(key);
    if (state && state.project.folder === folder && !state.disposed) return state;
  }

  manifestFor(folder: string) {return this.observerFor(folder)?.observeManifest;}

  private drop(state: ProjectState): void {
    if (this.states.get(state.project.key) === state) this.states.delete(state.project.key);
    state.dispose();
  }
  trustChanged(): void {
    this.workspaceGeneration++;
    this.revoke();
  }
  private revoke(): void {
    this.roots.clear();
    this.links?.invalidateAll();
    for (const task of this.active.values()) task.cancel();
    for (const state of this.states.values()) this.drop(state);
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    this.revoke();
    this.links?.dispose();
    await Promise.allSettled([...this.active.values()].map(t => t.supervisor?.dispose()));
  }

  async run(command: ProjectCommand): Promise<void> {
    try {
      if (this.closed) return;
      if (!vscode.workspace.isTrusted) this.revoke();
      checkEnvironment();
      if (!await ubuntu()) throw new Error('Project commands require Ubuntu 24.04 or 26.04.');
      checkEnvironment();
      const membership = this.workspaceGeneration;
      const project = await selectProject(command,this.inspectWorkspace());
      if (this.closed || this.workspaceGeneration !== membership || this.roots.get(project.folder) !== project) {
        throw new Error('Workspace changed. Select the project again.');
      }
      checkEnvironment();
      const occupied = this.active.get(project.key);
      if (occupied) {
        const action = await vscode.window.showWarningMessage('Mognitio · ' + titleOf(occupied.command) +
          ' is already in progress for ' + project.root + '.', 'Stop Operation');
        if (action && occupied === this.active.get(project.key)) occupied.cancel();
        return;
      }
      // Record draft ownership in the selection turn, before progress setup.
      const state = this.stateFor(project);
      try {
        const operation = new ProjectOperation(command,project,state,this);
        this.active.set(project.key,operation);
        this.links?.reviewStarted(state);
        await vscode.window.withProgress({location:vscode.ProgressLocation.Notification, cancellable:true,
          title:'Mognitio · ' + titleOf(command) + ' · ' + project.folder}, async (progress,token) => {
          const cancel = token.onCancellationRequested(() => operation.cancel());
          const watch = setInterval(() => {if (!vscode.workspace.isTrusted) this.revoke();}, 250);
          try {await operation.run(message => progress.report({message}));}
          finally {clearInterval(watch); cancel.dispose();}
        });
      } finally {
        await this.active.get(project.key)?.dispose();
        this.active.delete(project.key);
        state.review = undefined;
        if (!state.history.retained) this.drop(state);
      }
    } catch (e) {
      if (e instanceof Cancelled || this.closed) return;
      const message = e instanceof Error ? e.message : String(e);
      const settings = /toolchain|distribution|\bCLI\b|\bmgn\b|cliPath/i.test(message);
      void vscode.window.showErrorMessage('Mognitio · ' + titleOf(command) + '\n' + message +
        '\nCorrect the problem and retry the command.', ...(settings ? ['Open CLI Settings'] : []))
        .then(action => {if (action) void vscode.commands.executeCommand('workbench.action.openSettings','mognitio.cliPath');});
    }
  }

  private stateFor(project: Project): ProjectState {
    for (const state of this.states.values()) {
      if (state.project.folder === project.folder && state.project.key !== project.key) {
        this.lostRoot(state.project);
      }
    }
    const prior = this.states.get(project.key);
    if (prior?.project.folder === project.folder && prior.project.root === project.root) return prior;
    if (prior) this.lostRoot(prior.project);
    const state = new ProjectState(project,undefined, current => {
      if (!this.active.has(project.key)) this.drop(current);
    },this.lostRoot,p => this.links?.invalidate(p.root,p.folder,p.key),this.observeInput);
    this.states.set(project.key,state);
    return state;
  }
}
