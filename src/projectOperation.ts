import * as vscode from 'vscode';
import {randomUUID} from 'node:crypto';
import type {ProjectCommands} from './projectCommands';
import {listInputs, sameInputs, type Entry, type Project} from './projectContext';
import type {ProjectState} from './projectHistory';
import {checkLocation, documents} from './projectInputs';
import {argumentsForRun, confirmCommand, destination, type Destination, folders, titleOf} from './projectPrompts';
import {BuildPublication} from './projectPublication';
import {Cancelled, dirtyInputs, initialInputs, prepareInputs, saveReport} from './projectSave';
import {ProjectSupervisor, type CliIdentity, type ExecutionResult, type ProjectCommand, WorkspaceFolderError} from './projectSupervisor';
import {ProjectTerminal} from './projectTerminal';

type Report = (message: string) => void;
type Approval = {generation: number, entry?: Entry, args: string[], output?: Destination};

function configuredPath(): string {
  const configured = vscode.workspace.getConfiguration('mognitio').inspect<string>('cliPath')?.globalValue ?? '';
  if (typeof configured !== 'string' || (configured && !configured.startsWith('/'))) {
    throw new Error('Set mognitio.cliPath in User settings to an absolute executable path, or clear it to search PATH.');
  }
  return configured;
}

// One selection owns its cancellation, supervisor and optional publication.
// Only the pre-launch path may retry. A started command has one final result.
export class ProjectOperation {
  private readonly id = randomUUID();
  private readonly source: vscode.CancellationTokenSource;
  private readonly selection: ReturnType<ProjectState['beginReview']>;
  private readonly cliPath: string;
  private failure?: string;
  supervisor!: ProjectSupervisor;
  publication?: BuildPublication;

  constructor(readonly command: ProjectCommand, readonly project: Project,
              private readonly state: ProjectState, private readonly host: ProjectCommands) {
    this.cliPath = configuredPath();
    this.selection = state.beginReview();
    this.source = new vscode.CancellationTokenSource();
  }

  cancel = (reason?: string): void => {
    this.failure ??= reason;
    if (this.source.token.isCancellationRequested) return;
    this.source.cancel();
    void this.supervisor?.cancel().catch(() => {});
  };

  async dispose(): Promise<void> {
    this.selection.review.dispose();
    this.publication?.dispose();
    await this.supervisor?.dispose();
    this.source.dispose();
  }

  private guard = (): void => {
    if (this.failure) throw new Error(this.failure);
    if (this.source.token.isCancellationRequested) throw new Cancelled();
    this.host.checkWorkspace(this.project);
    if (this.cliPath !== configuredPath()) throw new Error('The CLI setting changed. Confirm the new CLI.');
  };

  private check(approval: Approval): void {
    this.guard();
    const {history} = this.state;
    if (approval.generation !== history.generation || JSON.stringify(approval.entry) !== JSON.stringify(history.entry)) {
      throw new Error('The project entry changed. Select the arguments or destination again.');
    }
  }

  private async inspect(report: Report): Promise<CliIdentity> {
    const {root} = this.project;
    this.guard();
    this.selection.review.watchLocation();
    await this.state.openDirectory();
    this.guard();
    checkLocation(this.state);
    const {review} = this.selection;
    review.checkDrafts(documents(this.project,review));
    const initial = await initialInputs(this.state,this.guard);
    await review.settled();
    if (review.reset(initial)) this.state.revision++;
    await this.host.verifyRoot(this.state,this.guard);
    report('Checking the project and CLI');
    const pending = await ProjectSupervisor.pending(root,this.host.extensionPath);
    this.guard();
    if (pending) throw new Error(pending);
    this.supervisor = new ProjectSupervisor(this.host.extensionPath,root,this.id,reason => {
      if (this.state.executing) this.state.executing.changed = true;
      if (reason === 'inputs') {
        const {folder,key} = this.project;
        this.host.resultLinks().invalidate(root,folder,key,'The compiler inputs changed.');
      } else if (reason === 'entry') this.state.forgetEntry();
      else this.host.lostRoot(this.project, reason === 'manifest' ?
        'The project manifest became unavailable. Select the project again.' : undefined);
    });
    const cli = await this.supervisor.inspectCli(this.cliPath,folders(),this.project).catch(error => {
      this.guard();
      throw new Error('CLI check failed: ' + error.message);
    });
    await this.host.verifyRoot(this.state,this.guard);
    return cli;
  }

  private async confirm(cli: CliIdentity): Promise<Approval> {
    const {project,command} = this;
    const {history} = this.state;
    const {token} = this.source;
    const {generation,entry} = history;
    const args = command === 'run' ? await argumentsForRun(entry ? history.args : [],token) : [];
    for (;;) {
      this.check({generation,entry,args});
      const output = command === 'build' ? await destination(project.root,history,token) : undefined;
      const approval = {generation,entry,args,output};
      await this.validate(approval,false);
      if (!await confirmCommand(project,command,cli,this.host.server(project.folder),args,output)) continue;
      this.check(approval);
      if (output) {
        this.publication = new BuildPublication(project.folder,output,this.supervisor,this.cancel);
        this.host.inspectWorkspace();
      }
      this.check(approval);
      return approval;
    }
  }

  private removed(failed: string, generation: number, paths: string[]): boolean {
    return generation !== this.host.generation && paths.includes(failed) && !folders().includes(failed);
  }

  private async validate(approval: Approval, saved: boolean) {
    for (;;) {
      const current = await this.host.verifyRoot(this.state,this.guard);
      this.check(approval);
      if (!current()) continue;
      const generation = this.host.generation, workspaceFolders = folders();
      try {
        await this.supervisor.validate({workspaceFolders,output:approval.output,expectedEntry:saved ? approval.entry : undefined});
      } catch (error) {
        this.check(approval);
        if (error instanceof WorkspaceFolderError && this.removed(error.folder,generation,workspaceFolders)) continue;
        throw error;
      }
      this.check(approval);
      if (current()) return current;
    }
  }

  private async destination(approval: Approval, report: Report): Promise<string[]> {
    report('Checking output destination');
    for (;;) {
      const current = await this.host.verifyRoot(this.state,this.guard);
      this.check(approval);
      checkLocation(this.state);
      if (current()) return folders();
    }
  }

  private async attempt(approval: Approval, revision: number, terminal: ProjectTerminal, report: Report) {
    const {state,command,supervisor} = this;
    const {review} = this.selection;
    const {entry,generation,args,output} = approval;
    const snapshot = await prepareInputs(state,() => this.check(approval),
      saved => this.validate(approval,saved),revision);
    this.check(approval);
    const prepared = state.revision;
    let publishing = false, inputsChanged = false;
    // Draft edits invalidate diagnostics. Only an observed disk change
    // can invalidate the compiled inputs. Let the CLI finish reporting.
    let diskChanged = false, staging = false;
    const reason = 'Project inputs changed. Output was not published. Run Build again.';
    const revoke = () => {
      if (staging && diskChanged && !state.observing) this.cancel(reason);
    };
    const tracking: NonNullable<ProjectState['executing']> = {
      stamps:snapshot.stamps, changed:false,
      diskChanged: () => {tracking.revokeLaunch?.(); diskChanged = true; revoke();},
      observing: pending => {
        if (!pending) revoke();
        if (publishing || tracking.revokeLaunch) void supervisor.observing(pending).catch(() => this.cancel());
      },
      manifestChanged: current => {
        if (generation === state.history.generation && JSON.stringify(entry) === JSON.stringify(current)) return;
        if (tracking.revokeLaunch) tracking.revokeLaunch();
        else if (publishing) this.cancel('The project entry changed before publication. Confirm the destination again.');
      }
    };
    state.executing = tracking;
    const membership = this.host.generation, workspaceFolders = folders();
    const checkOutput = () => {
      staging = true;
      if (diskChanged) throw new Error(reason);
      return this.destination(approval,report);
    };
    const execution: Promise<ExecutionResult> = supervisor.execute({workspaceFolders,output,expectedEntry:entry,command,args,inputs:snapshot.files},{
      beforeLaunch: () => {
        this.check(approval);
        checkLocation(state);
        // A pending check blocks launch, but may complete without finding a change.
        if (state.observing || review.checking) return false;
        inputsChanged = review.changed || tracking.changed || state.revision !== prepared || dirtyInputs(state).length > 0;
        const allowed = snapshot.current() && !inputsChanged;
        // Consent remains revocable while the supervisor completes its
        // own checks. After start, edits affect only results and publication.
        if (allowed) tracking.revokeLaunch = () => {
          if (inputsChanged) return;
          inputsChanged = true;
          void supervisor.revokeLaunch().catch(() => this.cancel());
        };
        publishing = allowed && !!output;
        // Only now has the supervisor subscribed and checked the snapshot.
        if (publishing) {
          const finish = () => {tracking.build = undefined;};
          tracking.build = {done:execution.then(finish,finish),hasDirectory:snapshot.hasDirectory};
        }
        return allowed;
      },
      started: () => {
        tracking.revokeLaunch = undefined;
        review.dispose();
        state.review = undefined;
        report('Running');
        if (command === 'run') {
          if (entry && generation === state.history.generation && !state.disposed) state.history.args = args;
          terminal.enableInput();
        }
      },
      stream:terminal.stream, beforeStage:checkOutput, beforePublication:checkOutput,
      beforeCommit: async () => {
        if (!publishing) return false;
        await checkOutput();
        this.publication?.beforeCommit();
        return !state.observing && !this.source.token.isCancellationRequested;
      }
    });
    const result = await execution;
    tracking.revokeLaunch = undefined;
    if (result.status === 'retry' && result.workspaceFolder && !this.removed(result.workspaceFolder,membership,workspaceFolders)) {
      throw new Error(result.error ?? 'Cannot verify a workspace folder.');
    }
    for (const name of result.changedPaths ?? []) review.record(name);
    return {snapshot,tracking,result,revision:inputsChanged || result.inputsChanged ? -1 : prepared};
  }

  private async execute(approval: Approval, terminal: ProjectTerminal, report: Report) {
    let revision = this.selection.initialRevision;
    for (;;) {
      const run = await this.attempt(approval,revision,terminal,report);
      run.tracking.diskChanged = run.tracking.observing = run.tracking.manifestChanged = undefined;
      if (run.result.status !== 'retry') return run;
      this.state.executing = undefined;
      this.check(approval);
      checkLocation(this.state);
      report('Reviewing changed inputs');
      revision = run.revision;
    }
  }

  private async attach(terminal: ProjectTerminal, run: Awaited<ReturnType<ProjectOperation['execute']>>): Promise<void> {
    const {snapshot,tracking} = run;
    const {confirmedStderr} = run.result;
    const {project,state} = this;
    const valid = () => !tracking.changed && vscode.workspace.isTrusted;
    if (!confirmedStderr || !terminal.available || state.disposed || !valid() ||
        [...documents(project).values()].some(d => d.isDirty)) return;
    const now = await listInputs(project.root,state);
    await state.settled();
    if (terminal.available && !state.disposed && !state.observing && valid() && sameInputs(now,tracking.stamps)) {
      this.host.resultLinks().attach(terminal.terminal,project.root,confirmedStderr,snapshot.files,terminal.write,
        terminal.cols,valid,project.folder,{key:project.key,stamps:snapshot.stamps});
    }
  }

  private finish(terminal: ProjectTerminal, result: ExecutionResult): void {
    // Both prompt and supervisor cancellation can follow a successful save.
    // The input review is released as soon as the project process starts.
    if (result.status === 'cancelled') {
      result.error ??= this.failure;
      const summary = saveReport(this.state);
      if (summary) {
        if (terminal.available) {
          for (const line of summary.split('\n')) terminal.note(line);
        } else void vscode.window.showInformationMessage('Operation cancelled.\n' + summary);
      }
    }
    terminal.finish(result);
  }

  async run(report: Report): Promise<void> {
    const cli = await this.inspect(report);
    report('Confirming options');
    const approval = await this.confirm(cli);
    report('Checking inputs');
    const {root,folder} = this.project;
    const {command,state} = this;
    const {token} = this.source;
    const terminal = new ProjectTerminal('Mognitio · ' + titleOf(command) + ' · ' + folder + ' · ' + this.id.slice(0,6),
      this.host.resultLinks(),this.supervisor,this.cancel);
    let completed = false;
    try {
      await Promise.race([terminal.ready,new Promise<void>(resolve => token.onCancellationRequested(() => resolve()))]);
      this.check(approval);
      terminal.note(titleOf(command) + ' · ' + root + ' · CLI ' + cli.version + ' · ' + cli.build);
      const run = await this.execute(approval,terminal,report);
      const {result} = run;
      await this.publication?.complete(result,state,approval.generation);
      this.publication = undefined;
      this.finish(terminal,result);
      completed = true;
      if (result.error || result.status === 'pending') {
        void vscode.window.showWarningMessage('Mognitio · ' + root + ' · ' + (result.error ?? 'Cleanup is pending.'));
      }
      await this.attach(terminal,run);
    } catch (error) {
      if (completed) {
        terminal.note('Unable to verify results for navigation. Run the command again.');
        return;
      }
      if (error instanceof Cancelled) {
        this.finish(terminal,{status:'cancelled',outputComplete:true});
        return;
      }
      if (state.executing && approval.output) state.history.discard(approval.output.path);
      terminal.finish({status:'failed', error:String(error), outputComplete:true});
      throw error;
    } finally {state.executing = undefined;}
  }
}
