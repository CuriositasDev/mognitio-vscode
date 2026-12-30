import * as vscode from 'vscode';
import {randomUUID} from 'node:crypto';
import type {BigIntStats} from 'node:fs';
import {unsupportedEnvironment} from './policy';
import {captureProtection, discover, type Exclusion, listInputs, Project, resolveFolder, sameInputs, ubuntu} from './projectContext';
import {documents, ProjectState} from './projectHistory';
import {ProjectLinks} from './projectLinks';
import {argumentsForRun, confirmCommand, destination, Destination, folders, LanguageServer, selectProject, titleOf} from './projectPrompts';
import {Cancelled, checkLocation, dirtyInputs, prepareInputs} from './projectSave';
import {ProjectSupervisor, ProjectCommand, SupervisorValidation, WorkspaceFolderError} from './projectSupervisor';
import {ProjectTerminal} from './projectTerminal';

function checkEnvironment(): void {
  if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before running project commands.');
  if (vscode.env.uiKind !== vscode.UIKind.Desktop || process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP ||
      unsupportedEnvironment(process.platform, process.arch, vscode.env.remoteName)) {
    throw new Error('Project commands require a local Ubuntu amd64 desktop.');
  }
  folders();
}
function configuredPath(): string {
  const configured = vscode.workspace.getConfiguration('mognitio').inspect<string>('cliPath')?.globalValue ?? '';
  if (typeof configured !== 'string' || (configured && !configured.startsWith('/'))) {
    throw new Error('Set mognitio.cliPath in User settings to an absolute executable path, or clear it to search PATH.');
  }
  return configured;
}
type Task = {
  command: ProjectCommand, project: Project, source: vscode.CancellationTokenSource,
  supervisor?: ProjectSupervisor, cancel: () => void, failure?: string,
  protection?: {areas: Map<string,string>, pending: Set<Promise<void>>, warning?: string}
};

export class ProjectCommands {
  // Keep the last observed root for each open folder, even when only a
  // diagnostic terminal remains and the heavier ProjectState was released.
  private roots = new Map<string,Project>();
  private states = new Map<string,ProjectState>();
  private active = new Map<string,Task>();
  private links?: ProjectLinks;
  private closed = false;
  private workspaceGeneration = 0;

  constructor(private extensionPath: string, private server: (folder: string) => LanguageServer) {}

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

  // Every discovery path can be the only witness to a retargeted alias.
  // Send each new observation once, in order, alongside the live folder list.
  private protectOutputs(observed: (Project | undefined)[], manifests: Map<Project,BigIntStats>): void {
    const builds = [...this.active.values()].filter(t => t.protection);
    if (!builds.length) return;
    try {
      const paths = folders();
      const areas = observed.map((project,i) => {
        if (!project) throw new Error('Cannot resolve ' + paths[i]);
        return captureProtection(project,manifests.get(project));
      });
      for (const task of builds) {
        const protection = task.protection!;
        const previous = protection.areas;
        const next = new Map<string,string>();
        const changed = areas.filter(area => {
          const identity = JSON.stringify(area);
          next.set(area.folder,identity);
          return previous.get(area.folder) !== identity;
        }).map(area => ({...area,selected:area.folder === task.project.folder}));
        if (!changed.length && previous.size === next.size) continue;
        protection.areas = next;
        const check = task.supervisor!.protect(changed,paths).then(({warning}) => {
          protection.warning ??= warning;
        }, error => {
          protection.warning ??= 'Cannot verify the protected workspace areas. ' + String(error);
          task.cancel();
        });
        protection.pending.add(check);
        void check.then(() => protection.pending.delete(check));
      }
    } catch (error) {
      for (const task of builds) {
        task.failure ??= 'Cannot verify the protected workspace areas. ' + String(error);
        task.protection!.warning ??= task.failure;
        task.cancel();
      }
    }
  }

  // Reconcile every observation before filtering candidates or showing the
  // picker. Closing a picker cannot undo an identity change it has observed.
  private inspectFolder = (folder: string): Project | undefined => {
    const prior = this.roots.get(folder);
    const current = resolveFolder(folder);
    if (prior) {
      if (current?.key !== prior.key || current.root !== prior.root) this.lostRoot(prior);
      else if (current.source === prior.source && current.sourceKey === prior.sourceKey) return prior;
    }
    if (current) this.roots.set(folder,current);
    return current;
  };

  private excluded = ({project,message}: Exclusion): void => {
    this.lostRoot(project,message);
  };

  // Root evidence from any component ends the same membership. Never
  // revoke a newer project that happens to reuse an old display path.
  private lostRoot = ({root,folder,key}: Pick<Project,'root'|'folder'|'key'>, failure?: string): void => {
    const matches = (p: Project) => p.folder === folder && p.root === root;
    const prior = this.roots.get(folder);
    if (prior?.key === key && matches(prior)) this.roots.delete(folder);
    const task = this.active.get(key);
    if (task && matches(task.project)) {
      task.failure ??= failure;
      task.cancel();
    }
    const state = this.states.get(key);
    if (state && matches(state.project)) this.drop(state);
    this.links?.invalidate(root,folder,key);
  };

  inspectWorkspace(paths = folders()) {
    return discover(paths,this.inspectFolder,this.excluded, (roots,manifests) => this.protectOutputs(roots,manifests));
  }

  manifestFor(folder: string, key = this.roots.get(folder)?.key) {
    const state = key && this.states.get(key);
    if (state && state.project.folder === folder && !state.disposed) return state.observeManifest;
  }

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
      const source = new vscode.CancellationTokenSource();
      const task: Task = {command, project, source, cancel: () => {
        if (source.token.isCancellationRequested) return;
        source.cancel();
        void task.supervisor?.cancel().catch(() => {});
      }};
      this.active.set(project.key,task);
      try {
        // Capture ownership in the selection turn, before progress setup or
        // opening the directory can give an editor alias time to move.
        const selection = this.stateFor(project).beginReview();
        await vscode.window.withProgress({location:vscode.ProgressLocation.Notification, cancellable:true,
          title:'Mognitio · ' + titleOf(command) + ' · ' + project.folder}, async (progress,token) => {
          const cancel = token.onCancellationRequested(task.cancel);
          const watch = setInterval(() => {if (!vscode.workspace.isTrusted) this.revoke();}, 250);
          try {await this.perform(task,selection, message => progress.report({message}));}
          finally {clearInterval(watch); cancel.dispose();}
        });
      } finally {
        await task.supervisor?.dispose();
        source.dispose();
        this.active.delete(project.key);
        const state = this.states.get(project.key);
        if (state) {
          state.saved = undefined;
          state.review = undefined;
          if (!state.history.retained) this.drop(state);
        }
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
    },this.lostRoot,p => this.links?.invalidate(p.root,p.folder,p.key));
    this.states.set(project.key,state);
    return state;
  }

  private async perform(task: Task, selection: ReturnType<ProjectState['beginReview']>,
                        report: (message:string)=>void): Promise<void> {
    const {state,review,saved,initialRevision} = selection;
    const {command, project, source} = task;
    const {root,folder,key} = project;
    const token = source.token;
    const guard = () => {
      if (task.failure) throw new Error(task.failure);
      if (token.isCancellationRequested || this.closed || this.active.get(key) !== task) throw new Cancelled();
      checkEnvironment();
      if (!folders().includes(folder)) throw new Error('The selected project was removed.');
    };
    guard();
    await state.openDirectory();
    guard();
    checkLocation(state);
    review.checkDrafts(documents(project,review));
    const initial = await listInputs(root,state.manifestUnavailable);
    await review.settled();
    if (review.reset(initial)) state.revision++;
    const {history} = state;
    const verifyRoot = async () => {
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
        const areas = task.protection?.areas;
        await state.refresh();
        guard();
        const current = () => membership === this.workspaceGeneration && !state.observing &&
          now.current(project) && areas === task.protection?.areas && !token.isCancellationRequested;
        if (current()) return current;
      }
    };
    await verifyRoot();
    report('Checking the project and CLI');
    const pending = await ProjectSupervisor.pending(root, this.extensionPath);
    guard();
    if (pending) throw new Error(pending);
    const cliPath = configuredPath();
    const id = randomUUID();
    const sup = task.supervisor = new ProjectSupervisor(this.extensionPath,root,id, reason => {
      if (reason === 'root') this.lostRoot(project);
      else if (reason === 'manifest') this.lostRoot(project,'The project manifest became unavailable. Select the project again.');
      else state.forgetEntry();
    });
    const cli = await sup.inspectCli(cliPath,folders()).catch(error => {
      guard();
      throw new Error('CLI check failed: ' + error.message);
    });
    await verifyRoot();
    const generation = history.generation;
    const entry = history.entry;
    const checkSelection = () => {
      guard();
      if (cliPath !== configuredPath()) throw new Error('The CLI setting changed. Confirm the new CLI.');
      if (generation !== history.generation || JSON.stringify(entry) !== JSON.stringify(history.entry)) {
        throw new Error('The project entry changed. Select the arguments or destination again.');
      }
    };
    report('Confirming options');
    const args = command === 'run' ? await argumentsForRun(entry ? history.args : [],token) : [];
    let output: Destination | undefined;
    const validation = (saved: boolean): SupervisorValidation => ({workspaceFolders:folders(), output,
      expectedEntry:saved ? entry : undefined});
    const removed = (failed: string, membership: number, options: SupervisorValidation) =>
      membership !== this.workspaceGeneration && options.workspaceFolders.includes(failed) && !folders().includes(failed);
    const validate = async (saved: boolean) => {
      // Discovery and supervisor validation must cover the same workspace.
      for (;;) {
        const current = await verifyRoot();
        checkSelection();
        if (!current()) continue;
        const membership = this.workspaceGeneration;
        const options = validation(saved);
        try {
          await sup.validate(options);
        } catch (error) {
          checkSelection();
          // A removed folder can disappear while the supervisor is checking
          // its paths. Retry only a failure attributed to that folder.
          if (error instanceof WorkspaceFolderError && removed(error.folder,membership,options)) continue;
          throw error;
        }
        checkSelection();
        if (current()) return current;
      }
    };
    for (;;) {
      checkSelection();
      if (command === 'build') output = await destination(root,history,token);
      await validate(false);
      if (!await confirmCommand(project,command,cli,this.server(folder),args,output)) continue;
      checkSelection();
      if (output) {
        // Start a fresh observation set at consent, including changes made
        // while the destination dialog was open.
        task.protection = {areas:new Map(),pending:new Set()};
        this.inspectWorkspace();
      }
      break;
    }
    checkSelection();
    report('Checking inputs');
    const links = this.links ??= new ProjectLinks((root,folder,key,failure) => this.lostRoot({root,folder,key},failure),
      (folder,key) => this.manifestFor(folder,key), () => this.inspectWorkspace());
    const terminal = new ProjectTerminal('Mognitio · ' + titleOf(command) + ' · ' + folder + ' · ' + id.slice(0,6),
      links,sup,task.cancel);
    let completed = false;
    let executing = false;
    try {
      await Promise.race([terminal.ready, new Promise<void>(resolve => token.onCancellationRequested(() => resolve()))]);
      checkSelection();
      terminal.note(titleOf(command) + ' · ' + root + ' · CLI ' + cli.version + ' · ' + cli.build);
      let approvedRevision = initialRevision;
      const attempt = async () => {
        const snapshot = await prepareInputs(state,checkSelection,validate,approvedRevision,saved);
        checkSelection();
        const revision = state.revision;
        const checkDestination = async () => {
          report('Checking output destination');
          for (;;) {
            const current = await verifyRoot();
            checkSelection();
            checkLocation(state);
            if (!current()) continue;
            return folders();
          }
        };
        let publishing = false;
        const tracking: NonNullable<ProjectState['executing']> = {
          stamps:snapshot.stamps, changed:false,
          observing: pending => {
            if (publishing) void sup.observing(pending).catch(task.cancel);
          },
          manifestChanged: current => {
            if (publishing && (generation !== history.generation ||
                JSON.stringify(entry) !== JSON.stringify(current))) {
              task.failure ??= 'The project entry changed before publication. Confirm the destination again.';
              task.cancel();
            }
          }
        };
        state.executing = tracking;
        executing = true;
        const membership = this.workspaceGeneration;
        const launch = validation(true);
        let inputsChanged = false;
        const result = await sup.execute({...launch,command,args,inputs:snapshot.files},{
          beforeLaunch: () => {
            checkSelection();
            checkLocation(state);
            inputsChanged = review.changed || tracking.changed || state.revision !== revision ||
              dirtyInputs(state).length > 0;
            const allowed = snapshot.current() && !inputsChanged;
            publishing = allowed && command === 'build';
            return allowed;
          },
          started: () => {
            state.review = undefined;
            report('Running');
            if (command === 'run') {
              if (entry && history.generation === generation && !state.disposed) history.args = args;
              terminal.enableInput();
            }
          },
          stream:terminal.stream,
          beforeStage: checkDestination,
          beforePublication: checkDestination,
          beforeCommit: async () => {
            if (!publishing) return false;
            // Recheck aliases and drain all manifest reads, including any
            // observations queued while the supervisor checked its inputs.
            await checkDestination();
            return !state.observing && !token.isCancellationRequested;
          }
        });
        if (result.status === 'retry' && result.workspaceFolder && !removed(result.workspaceFolder,membership,launch)) {
          throw new Error(result.error ?? 'Cannot verify a workspace folder.');
        }
        return {snapshot,tracking,result,revision,inputsChanged};
      };
      let run = await attempt();
      while (run.result.status === 'retry') {
        state.executing = undefined;
        executing = false;
        checkSelection();
        checkLocation(state);
        report('Reviewing changed inputs');
        // Retry stale workspace checks against the approved revision.
        // The next pass still compares every file, edit and pending save.
        approvedRevision = run.inputsChanged || run.result.inputsChanged ? -1 : run.revision;
        run = await attempt();
      }
      const {snapshot,tracking,result} = run;
      if (result.status === 'cancelled' && task.failure) result.error ??= task.failure;
      const protection = task.protection;
      if (result.artifact && !protection?.warning && !result.cleanupPending && entry && generation === history.generation && !state.disposed) {
        try {await history.remember(result.artifact,generation);}
        catch {history.discard(result.artifact.path); terminal.note('Cannot verify this output for future replacement. Check the file.');}
      } else if (output && (result.cleanupPending || result.status === 'pending' || result.status === 'failed')) history.discard(output.path);
      if (result.artifact && protection) {
        // An update sent during rename or while retaining the output can
        // finish after execute. Report it without undoing publication.
        while (protection.pending.size) await Promise.all([...protection.pending]);
        if (protection.warning) {
          history.discard(result.artifact.path);
          result.error = [result.error,'Published ' + result.artifact.path + '. ' + protection.warning +
            ' Check the output before rebuilding. It will not be offered for replacement.'].filter(Boolean).join(' ');
        }
      }
      task.protection = undefined;
      terminal.finish(result);
      completed = true;
      if (result.error || result.status === 'pending') {
        void vscode.window.showWarningMessage('Mognitio · ' + root + ' · ' + (result.error ?? 'Cleanup is pending.'));
      }
      if (result.confirmedStderr && terminal.available && !this.closed && !tracking.changed && !state.disposed &&
          vscode.workspace.isTrusted && ![...documents(project).values()].some(d => d.isDirty)) {
        const unchanged = await listInputs(root,state.manifestUnavailable).then(now => sameInputs(now,tracking.stamps),() => false);
        if (unchanged && terminal.available && !tracking.changed && !state.disposed && !this.closed) {
          links.attach(terminal.terminal,root,result.confirmedStderr,snapshot.files,terminal.write,terminal.cols,
            () => !tracking.changed && vscode.workspace.isTrusted,folder,{key,stamps:snapshot.stamps});
        }
      }
    } catch (e) {
      if (completed) {
        terminal.note('Unable to verify results for navigation. Run the command again.');
        return;
      }
      if (executing && output) history.discard(output.path);
      terminal.finish({status:e instanceof Cancelled ? 'cancelled' : 'failed',
        error:e instanceof Cancelled ? undefined : String(e), outputComplete:true});
      throw e;
    } finally {state.executing = undefined;}
  }
}
