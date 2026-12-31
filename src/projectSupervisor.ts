import {spawn, execFile, ChildProcessWithoutNullStreams} from 'node:child_process';
import {join} from 'node:path';
import type {ProtectedFolder} from './projectContext';
import {promisify} from 'node:util';

export type ProjectCommand = 'run' | 'test' | 'build';
export interface ArtifactIdentity {
  path: string;
  parent: {dev: string; ino: string};
  dev: string; ino: string; size: number; mode: number; sha256: string;
}
export interface CliIdentity {
  selected: string; distribution: string; version: string; build: string;
  identity: Record<string, unknown>;
}
export class WorkspaceFolderError extends Error {
  constructor(message: string, readonly folder: string) {super(message);}
}
export interface SupervisorValidation {
  workspaceFolders: string[];
  expectedEntry?: {name: string; root_namespace: string};
  output?: {path: string; previous?: ArtifactIdentity};
}
export interface ExecutionOptions extends SupervisorValidation {
  command: ProjectCommand;
  args?: string[];
  inputs: ReadonlyMap<string, Buffer>;
}
export interface ExecutionResult {
  status: 'finished' | 'cancelled' | 'failed' | 'pending' | 'retry';
  workspaceFolder?: string;
  inputsChanged?: boolean;
  changedPaths?: string[];
  cleanupPending?: boolean;
  exitCode?: number;
  signal?: string;
  confirmedStderr?: string;
  artifact?: ArtifactIdentity;
  error?: string;
  outputComplete: boolean;
}
export interface ExecutionHooks {
  beforeLaunch?(): boolean;
  beforeCommit?(): boolean | Promise<boolean>;
  started?(): void;
  stream?(stream: 'stdout' | 'stderr', bytes: Buffer): void;
  beforeStage?(): Promise<string[]>;
  beforePublication?(): Promise<boolean | string[]>;
  published?(artifact: ArtifactIdentity): void;
}

/** A private, operation-scoped transport. Program output is never control input. */
export class ProjectSupervisor {
  private readonly child: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private incoming = Buffer.alloc(0);
  private pendingRequests = new Map<number, {resolve(value: any): void; reject(error: Error): void}>();
  private hooks?: ExecutionHooks;
  private commitGranted = false;
  private published?: ArtifactIdentity;
  private ended = false;
  private disposing?: Promise<void>;
  private errors = '';
  private exited: Promise<void>;
  private closeResolve!: () => void;

  constructor(extensionPath: string, readonly root: string, readonly operationId: string,
              private invalidated?: (reason: 'root' | 'entry' | 'manifest' | 'inputs') => void) {
    this.exited = new Promise(resolve => this.closeResolve = resolve);
    this.child = spawn('/usr/bin/python3', ['-I', '-B', join(extensionPath, 'runtime', 'supervisor.py'), root, operationId],
      {stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true});
    this.child.stdout.on('data', (raw: Buffer) => {
      try {this.receive(raw);} catch (error) {this.fail(error as Error); this.child.stdin.destroy();}
    });
    this.child.stderr.on('data', (raw: Buffer) => {
      this.errors = (this.errors + raw.toString('utf8')).slice(0, 4096);
    });
    this.child.stdin.on('error', error => this.fail(error));
    this.child.on('error', error => this.fail(new Error(`Cannot start the operation supervisor: ${error.message}`)));
    this.child.on('close', () => {
      this.ended = true;
      this.fail(new Error(this.errors.trim() || 'The operation supervisor stopped before confirming a result. The project may require recovery.'));
      this.closeResolve();
    });
  }

  static async pending(root: string, extensionPath = join(__dirname, '..')): Promise<string | undefined> {
    try {
      const result = await promisify(execFile)('/usr/bin/python3', ['-I', '-B', join(extensionPath, 'runtime', 'supervisor.py'), '--pending', root],
        {timeout: 5000, maxBuffer: 8192, windowsHide: true});
      return JSON.parse(result.stdout) || undefined;
    } catch {
      return 'Previous operation cleanup cannot be checked. Verify the runtime directory and retry.';
    }
  }

  inspectCli(cliPath: string, workspaceFolders: string[], project?: {folder:string; key:string}): Promise<CliIdentity> {
    return this.request('inspect', {cliPath, workspaceFolders, folder:project?.folder, rootKey:project?.key});
  }

  validate(options: SupervisorValidation): Promise<{output?: unknown}> {
    return this.request('validate', options);
  }

  async execute(options: ExecutionOptions, hooks: ExecutionHooks = {}): Promise<ExecutionResult> {
    if (this.hooks) throw new Error('The project command was already requested.');
    this.hooks = hooks;
    const inputs: Record<string, string> = Object.create(null);
    for (const [name, bytes] of options.inputs) inputs[name] = bytes.toString('base64');
    try {
      const result: ExecutionResult = await this.request('execute', {...options, inputs});
      if (result.status === 'retry') this.hooks = undefined;
      return result;
    } catch (error) {
      // Only a verified publication notification proves success if the final
      // response was lost. A sent grant alone is never proof of a rename.
      if (options.command !== 'build' || !options.output || !this.commitGranted) throw error;
      const cleanup = 'Supervisor cleanup is unconfirmed. Check the operation before retrying.';
      if (this.published) {
        return {status:'finished', artifact:this.published, exitCode:0, outputComplete:true,
          cleanupPending:true, error:cleanup};
      }
      return {status:'pending', outputComplete:false, cleanupPending:true,
        error:'Publication result unknown. Inspect ' + options.output.path + ' before retrying. ' + cleanup};
    }
  }

  writeInput(data: string | Buffer): Promise<void> {
    return this.request('stdin', {bytes: Buffer.from(data).toString('base64')});
  }

  endInput(): void {void this.request('eof', {}).catch(() => {});}

  protect(added: (ProtectedFolder & {selected: boolean})[], workspaceFolders: string[]): Promise<{warning?: string}> {
    return this.request('protect', {added,workspaceFolders});
  }

  revokeLaunch(): Promise<void> {return this.request('revokeLaunch', {});}

  observing(pending: boolean): Promise<void> {
    return this.request('observing', {pending});
  }

  async cancel(): Promise<void> {
    if (!this.ended) await this.request('cancel', {});
  }

  dispose(): Promise<void> {
    return this.disposing ??= (async () => {
      if (this.ended) return;
      // EOF is also a stop request, including when an earlier request failed.
      try {await this.request('shutdown', {});} catch {}
      this.child.stdin.end();
      await this.exited;
    })();
  }

  private request(kind: string, data: unknown): Promise<any> {
    if (this.ended || this.child.stdin.destroyed) return Promise.reject(new Error('The operation supervisor is unavailable.'));
    const seq = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(seq, {resolve, reject});
      const bytes = Buffer.from(JSON.stringify({operationId: this.operationId, seq, kind, data}), 'utf8');
      if (bytes.length > 32 * 1024 * 1024) {
        this.pendingRequests.delete(seq);
        reject(new Error('The operation input exceeds the transport limit.'));
        return;
      }
      const header = Buffer.alloc(4);
      header.writeUInt32BE(bytes.length);
      this.child.stdin.write(Buffer.concat([header, bytes]), error => {
        if (error) {this.pendingRequests.delete(seq); reject(error);}
      });
    });
  }

  private receive(raw: Buffer): void {
    this.incoming = Buffer.concat([this.incoming, raw]);
    while (this.incoming.length >= 4) {
      const size = this.incoming.readUInt32BE(0);
      if (size < 2 || size > 32 * 1024 * 1024) throw new Error('The operation supervisor sent an invalid frame.');
      if (this.incoming.length < size + 4) return;
      const message = JSON.parse(this.incoming.subarray(4, size + 4).toString('utf8'));
      this.incoming = this.incoming.subarray(size + 4);
      if (message.operationId !== this.operationId) throw new Error('The operation supervisor sent an invalid operation identifier.');
      if (message.type === 'response') {
        const task = this.pendingRequests.get(message.seq);
        if (!task) continue;
        this.pendingRequests.delete(message.seq);
        if (message.error && typeof message.workspaceFolder === 'string') {
          task.reject(new WorkspaceFolderError(message.error,message.workspaceFolder));
        } else if (message.error) task.reject(new Error(message.error));
        else task.resolve(message.result);
      } else if (message.type === 'invalidated' && ['root','entry','manifest','inputs'].includes(message.reason)) {
        this.invalidated?.(message.reason);
      } else if (message.type === 'launch') {
        let allowed = false;
        try {allowed = !!this.hooks && (!this.hooks.beforeLaunch || this.hooks.beforeLaunch());} catch { /* Deny stale approvals. */ }
        void this.request('launch', {allowed}).catch(() => {});
      } else if (message.type === 'started') {
        this.hooks?.started?.();
      } else if (message.type === 'stream' && ['stdout', 'stderr'].includes(message.stream)) {
        this.hooks?.stream?.(message.stream, Buffer.from(message.bytes, 'base64'));
      } else if (message.type === 'stage' || message.type === 'publication' || message.type === 'commit') {
        void this.authorizeOutput(message.type);
      } else if (message.type === 'published') {
        this.published = message.artifact;
        this.hooks?.published?.(message.artifact);
      }
    }
  }

  private async authorizeOutput(kind: 'stage' | 'publication' | 'commit'): Promise<void> {
    let decision: boolean | string[] = false;
    let error: string | undefined;
    try {
      if (kind === 'commit') decision = !!this.hooks && (!this.hooks.beforeCommit || await this.hooks.beforeCommit());
      else {
        const check = kind === 'stage' ? this.hooks?.beforeStage : this.hooks?.beforePublication;
        decision = await check?.() ?? false;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (this.ended) return;
    const allowed = Array.isArray(decision) || decision === true;
    const workspaceFolders = Array.isArray(decision) ? decision : undefined;
    if (kind === 'commit') this.commitGranted = allowed;
    await this.request(kind, {allowed, workspaceFolders, error}).catch(() => {});
  }

  private fail(error: Error): void {
    for (const request of this.pendingRequests.values()) request.reject(error);
    this.pendingRequests.clear();
  }
}
