import type { DocumentSelector } from 'vscode-languageclient/node';
import * as vscode from 'vscode';
import { spawn, execFile, ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs, constants, lstatSync } from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import {
  LanguageClient, InitializeParams, MessageTransports, ErrorAction, CloseAction, State,
  DidOpenTextDocumentNotification, DidChangeTextDocumentNotification, DidCloseTextDocumentNotification, DidSaveTextDocumentNotification,
  TextDocumentSyncKind,
  SemanticTokensRegistrationType, SemanticTokensRefreshRequest, PublishDiagnosticsNotification
} from 'vscode-languageclient/node';
import { compatibleVersion, selectedClientCapabilities, contains } from './policy';
import { guardedTransports } from './transport';
import { DiagnosticGate } from './diagnostics';
import { ManifestBaseline, ManifestDiagnostics, type ManifestDisk } from './manifest';
import { keyOf, stamp, type ManifestObserver } from './projectContext';

type ManifestRead = {skipped: true; unusable: boolean} |
  {skipped?: false; hash: string; text?: string; initial: string; stable: boolean};

const execute = promisify(execFile);
class Client extends LanguageClient {
  folder?: vscode.WorkspaceFolder;
  probedVersion = '';
  expectedDevelopment?: string;
  connectionBasis?: string;
  protected async createMessageTransports(encoding: string): Promise<MessageTransports> {
    return guardedTransports(await super.createMessageTransports(encoding), this.probedVersion,
      this.expectedDevelopment, basis => {this.connectionBasis = basis;});
  }
  async stop(timeout?: number): Promise<void> {
    // languageclient 10.1.1 calls stop without awaiting it when initialize
    // fails, while its state is still Starting. Session owns process teardown
    // for these failures; consume only this expected library state error.
    const initializing = this.state === State.Starting || this.state === State.StartFailed;
    try {await super.stop(timeout);}
    catch (error) {
      if (!initializing || !(error instanceof Error) ||
          !error.message.startsWith("Client is not running and can't be stopped.")) throw error;
    }
  }
  protected fillInitializeParams(params: InitializeParams): void {
    super.fillInitializeParams(params);
    params.capabilities = selectedClientCapabilities(params.capabilities);
    params.processId = process.pid;
    params.rootUri = this.folder?.uri.toString() ?? null;
    params.workspaceFolders = this.folder ? [{uri: this.folder.uri.toString(), name: this.folder.name}] : null;
  }
}
export async function executable(): Promise<string> {
  const configured = vscode.workspace.getConfiguration('mognitio').get<string>('serverPath', '').trim();
  if (configured && !path.isAbsolute(configured)) throw new Error('mognitio.serverPath must be absolute.');
  const candidates = configured ? [configured] :
    (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(p => path.join(p, 'mognitio-lsp'));
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, constants.X_OK);
      if ((await fs.stat(candidate)).isFile()) return await fs.realpath(candidate);
    } catch { /* Inspect the next PATH candidate. */ }
  }
  throw new Error(configured ? 'Server is not executable: ' + configured : 'mognitio-lsp is not installed on PATH.');
}
async function executableStamp(file: string): Promise<string | undefined> {
  try {
    const s = await fs.stat(file, {bigint:true});
    return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
  } catch {return undefined;}
}
export class Session {
  private launched?: {path: string, version: string} | 'unknown';
  get connectedServer() {
    return !this.stopped && this.client?.state === State.Running ? this.launched ?? 'unknown' : undefined;
  }
  client?: Client;
  child?: ChildProcess;
  generation = 0;
  epoch = 0;
  stopped = false;
  cache = new Map<string, readonly vscode.Diagnostic[]>();
  private diagnostics = new DiagnosticGate();
  private manifestDiagnostics = new ManifestDiagnostics<readonly vscode.Diagnostic[]>();
  private manifestRead = 0;
  private manifestReceive = 0;
  private manifestObservation?: Promise<void>;
  private manifestBaseline?: ManifestBaseline;
  private watchers: vscode.Disposable[] = [];
  private rootless = new Map<string, {document: vscode.TextDocument}>();
  private pendingSynchronization = 0;
  private watchedFiles = Promise.resolve();
  private queuedWatch?: {uri: string, type: number};
  private cancellations = new Set<NodeJS.Timeout>();
  constructor(
    readonly key: string,
    readonly folder: vscode.WorkspaceFolder | undefined,
    readonly selector: DocumentSelector,
    readonly output: vscode.LogOutputChannel,
    readonly expected: string | undefined,
    private readonly manifestFor?: (folder: string) => ManifestObserver | undefined,
    private readonly observeInput?: (key: string) => void,
  ) {}
  async setRootlessDocuments(documents: readonly vscode.TextDocument[]): Promise<void> {
    const client = this.client;
    if (this.folder || this.stopped || !client) return;
    const desired = new Map(documents.map(document => [document.uri.toString(), document]));
    const open = client.getFeature(DidOpenTextDocumentNotification.method);
    const change = client.getFeature(DidChangeTextDocumentNotification.method);
    const close = client.getFeature(DidCloseTextDocumentNotification.method);
    const save = client.getFeature(DidSaveTextDocumentNotification.method);
    const semantic = client.getFeature(SemanticTokensRegistrationType.method);
    for (const [key, owned] of this.rootless) if (desired.get(key) !== owned.document) {
      this.rootless.delete(key);
      this.invalidate();
      const id = 'rootless:' + key;
      semantic.unregister(id);
      // Await close before another session can acquire this document. The send
      // provider also updates the client's synchronized-document bookkeeping.
      if ([...open.openDocuments].includes(owned.document)) await close.getProvider(owned.document)?.send(owned.document);
      open.unregister(id); change.unregister(id); close.unregister(id); save.unregister(id);
      this.cache.delete(key);
      this.diagnostics.forget(key);
      client.diagnostics?.delete(owned.document.uri);
    }
    for (const [key, document] of desired) if (!this.rootless.has(key)) {
      this.rootless.set(key, {document});
      this.invalidate();
      const id = 'rootless:' + key;
      const documentSelector: DocumentSelector = [{language: 'mognitio', scheme: 'file', pattern: {
        baseUri: vscode.Uri.file(path.dirname(document.uri.fsPath)).toString(),
        pattern: path.basename(document.uri.fsPath).replace(/[?*[\]{}]/g, '[$&]')
      }}];
      const registerOptions = {documentSelector};
      close.register({id, registerOptions});
      const saveOptions = {...registerOptions, includeText: false};
      save.register({id, registerOptions: saveOptions});
      change.register({id, registerOptions: {...registerOptions, syncKind: TextDocumentSyncKind.Full}});
      semantic.register({id, registerOptions: {...client.initializeResult!.capabilities.semanticTokensProvider!, documentSelector}});
      // Register last: this synchronizes documents opened before registration.
      open.register({id, registerOptions});
    }
  }
  private refresh(): void {
    if (this.stopped || this.pendingSynchronization || !this.client || this.client.state !== State.Running) return;
    const providers = new Set(vscode.workspace.textDocuments.map(d =>
      this.client!.getFeature(SemanticTokensRegistrationType.method).getProvider(d)));
    providers.forEach(provider => provider?.onDidChangeSemanticTokensEmitter.fire());
  }
  invalidate(): void {if (!this.stopped) {this.generation++; this.refresh();}}
  private async synchronize(send: () => Promise<void>): Promise<void> {
    if (this.stopped) return;
    ++this.pendingSynchronization;
    ++this.generation;
    try {await send();}
    catch (error) {await this.stop(); throw error;}
    finally {
      // Also retire requests attempted while a notification was pending. Refresh
      // only when all overlapping changes have reached the client's send path.
      ++this.generation;
      --this.pendingSynchronization;
      this.refresh();
    }
  }
  manifest(uri: vscode.Uri): boolean {
    return !!this.folder && uri.fsPath === path.join(this.folder.uri.fsPath, 'mognitio.toml');
  }
  private async manifestDisk(baseline?: ManifestBaseline): Promise<ManifestDisk | undefined> {
    if (!this.folder) return;
    const folder = this.folder.uri.fsPath;
    const manifest = path.join(folder, 'mognitio.toml');
    const observe = this.manifestFor?.(folder);
    const opened = fs.open(manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let previous: string | undefined;
    let consistent = true;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        // Register every read before yielding. A change back on retry must
        // not hide a different project entry from a pending command.
        const read = opened.then(file => this.readManifest(file,manifest,!!observe));
        if (observe) observe(read.then(result => {
          if (result?.skipped && !result.unusable) return;
          if (!result || result.skipped || result.text === undefined) {
            throw new Error('The project manifest could not be observed.');
          }
          return result.text;
        }));
        const result = await read;
        if (!result || result.skipped) return;
        // Diagnostics require matching bytes across attempts. Leave cache
        // updates to the caller after it checks for a newer notification.
        if (previous !== undefined && previous !== result.hash) consistent = false;
        // Even a stable read can start after a post-receipt write. Bind every
        // attempt to the same receipt evidence, including open/stat delays.
        if (baseline && !baseline.acceptsRead(result.hash,result.initial,result.stable)) consistent = false;
        if (result.stable) return consistent ? {hash:result.hash,stamp:result.initial} : undefined;
        previous = result.hash;
      }
      observe?.(Promise.reject(new Error('The project manifest kept changing.')));
    } catch {return undefined;}
    finally {await opened.then(file => file.close()).catch(() => {});}
  }
  private async readManifest(file: fs.FileHandle, manifest: string, capture: boolean): Promise<ManifestRead | undefined> {
    const stat = await file.stat({bigint:true});
    this.observeInput?.(keyOf(stat));
    if (!stat.isFile() || stat.nlink === 0n) return;
    const limit = 4 * 1024 * 1024;
    const unusable = stat.nlink !== 1n;
    if (stat.size > limit) return {skipped:true,unusable};
    const hash = createHash('sha256'), buffer = new Uint8Array(64 * 1024);
    const chunks: Buffer[] | undefined = capture && !unusable ? [] : undefined;
    let total = 0;
    for (;;) {
      // Retry on the original descriptor starting at byte zero.
      const {bytesRead} = await file.read(buffer, 0, buffer.length, total);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > limit) return {skipped:true,unusable};
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      chunks?.push(Buffer.from(chunk));
    }
    // A descriptor can outlive its directory entry. Do not retry a
    // replacement, deletion or symlink, even if a hard link survives.
    const after = await file.stat({bigint:true});
    const entry = await fs.lstat(manifest, {bigint:true});
    this.observeInput?.(keyOf(entry));
    if (!entry.isFile() || after.nlink === 0n || entry.nlink === 0n || keyOf(after) !== keyOf(entry)) return;
    // Hard links can support diagnostics but cannot be command inputs.
    const text = chunks && after.nlink === 1n && entry.nlink === 1n ? Buffer.concat(chunks).toString('utf8') : undefined;
    return {hash:hash.digest('hex'),text,initial:stamp(stat),stable:stamp(stat) === stamp(after) && stamp(after) === stamp(entry)};
  }
  private observeManifest(uri: vscode.Uri, disk: ManifestDisk | undefined): void {
    this.manifestBaseline?.observe(disk?.hash);
    const revision = this.manifestDiagnostics.revision;
    this.manifestDiagnostics.observe(disk?.hash,disk?.stamp);
    if (revision !== this.manifestDiagnostics.revision) this.cache.delete(uri.toString());
  }
  private showManifest(uri: vscode.Uri): void {
    const dirty = vscode.workspace.textDocuments.some(d => d.uri.toString() === uri.toString() && d.isDirty);
    this.client?.diagnostics?.set(uri, this.manifestDiagnostics.visible(dirty) ?? []);
  }
  async restoreManifest(changed?: vscode.Uri): Promise<void> {
    if (!this.client || !this.folder || this.stopped || (changed && !this.manifest(changed))) return;
    const uri = vscode.Uri.joinPath(this.folder.uri, 'mognitio.toml');
    const read = ++this.manifestRead;
    // The event can be an edit, discard, or save; only observed disk changes expire data.
    this.client.diagnostics?.set(uri, []);
    const observation = (async () => {
      const disk = await this.manifestDisk();
      if (this.stopped || read !== this.manifestRead) return;
      this.observeManifest(uri, disk);
      this.showManifest(uri);
    })();
    this.manifestObservation = observation;
    try {await observation;}
    finally {if (this.manifestObservation === observation) this.manifestObservation = undefined;}
  }
  private async publishManifest(uri: vscode.Uri, valid: () => boolean,
                                convert: () => Promise<vscode.Diagnostic[]>): Promise<void> {
    if (!valid()) return;
    const receive = ++this.manifestReceive;
    ++this.manifestRead;
    // Capture only metadata synchronously, before open or stat can yield to a
    // writer. Hashing and command observations remain asynchronous and bounded.
    let receipt: string | undefined;
    try {
      const entry = lstatSync(uri.fsPath,{bigint:true});
      this.observeInput?.(keyOf(entry));
      if (entry.isFile() && entry.nlink > 0n) receipt = stamp(entry);
    } catch { /* Missing or unsafe receipt entries cannot anchor diagnostics. */ }
    if (receipt === undefined && this.folder) {
      this.manifestFor?.(this.folder.uri.fsPath)?.(Promise.reject(new Error('Missing or unsafe project manifest.')));
    }
    const baseline = this.manifestBaseline = new ManifestBaseline(receipt,this.manifestDiagnostics.confirmedDisk);
    // A newer receipt supersedes earlier restore reads, without changing disk generation.
    this.manifestObservation = undefined;
    const current = () => valid() && receive === this.manifestReceive;
    const before = await this.manifestDisk(baseline);
    while (this.manifestObservation) await this.manifestObservation;
    if (!current()) return;
    this.manifestBaseline = undefined;
    if (before === undefined) {
      this.observeManifest(uri, undefined);
      this.showManifest(uri);
      return;
    }
    // Establish this notification's baseline, not the cache's pre-receipt generation.
    // Every authoritative observation since receipt must agree with the first hash.
    if (!baseline.accepts(before.hash)) return;
    this.observeManifest(uri, before);
    this.showManifest(uri);
    const revision = this.manifestDiagnostics.revision;
    const diagnostics = await convert();
    const after = await this.manifestDisk();
    // Apply in this continuation, with no await between the final check and cache/display.
    while (this.manifestObservation) await this.manifestObservation;
    if (!current() || revision !== this.manifestDiagnostics.revision) return;
    if (!after || before.hash !== after.hash || !this.manifestDiagnostics.matches(after.hash)) {
      this.observeManifest(uri, undefined);
      this.showManifest(uri);
      return;
    }
    this.manifestDiagnostics.publish(after.hash, diagnostics,after.stamp);
    this.cache.set(uri.toString(), diagnostics);
    this.showManifest(uri);
  }
  async start(): Promise<void> {
    const command = await executable();
    const before = await executableStamp(command);
    this.output.info('Selected language server: ' + command);
    const {stdout, stderr} = await execute(command, ['--version'], {timeout: 10000, maxBuffer: 4096});
    const match = /^mognitio-lsp ([^\r\n]+)\n$/.exec(stdout);
    if (stderr || !match || match[0] !== stdout || !compatibleVersion(match[1], this.expected)) throw new Error('Invalid language server version probe at ' + command + ': ' + stdout.trim() + '. Select a compatible formal server and restart.');
    const epoch = ++this.epoch;
    const client = new Client('mognitio:' + this.key, 'Mognitio', async () => {
      const child = spawn(command, ['--stdio'], {detached: true, stdio: 'pipe', shell: false});
      this.child = child;
      return {process: child, detached: true};
    }, {
      documentSelector: this.folder ? this.selector : undefined,
      workspaceFolder: this.folder,
      outputChannel: this.output,
      diagnosticCollectionName: 'Mognitio',
      initializationFailedHandler: () => false,
      errorHandler: {
        error: () => ({action: ErrorAction.Shutdown}),
        closed: () => {
          if (this.stopped) return {action: CloseAction.DoNotRestart};
          this.generation++;
          this.cache.clear();
          void this.stop();
          void vscode.window.showWarningMessage('Mognitio server stopped. Use Restart Language Server after resolving the cause.');
          return {action: CloseAction.DoNotRestart};
        }
      },
      middleware: {
        didOpen: (doc, next) => this.synchronize(() => next(doc)),
        didChange: (event, next) => this.synchronize(() => next(event)),
        didClose: (doc, next) => this.synchronize(() => next(doc)),
        didSave: (doc, next) => this.synchronize(() => next(doc)),
        handleRegisterCapability: async () => {throw new Error('Server capability registration is not supported.');},
        handleUnregisterCapability: async () => {throw new Error('Server capability unregistration is not supported.');},
        provideDocumentSemanticTokens: async (document, token, next) => {
          const key = document.uri.toString();
          const ownership = this.rootless.get(key);
          const owns = () => this.folder ? document.uri.scheme === 'file' && !document.uri.authority &&
            document.uri.fsPath.endsWith('.mgn') && contains(path.join(this.folder.uri.fsPath, 'src'), document.uri.fsPath)
            : this.rootless.get(key) === ownership && ownership?.document === document;
          if (this.stopped || this.pendingSynchronization || token.isCancellationRequested || !owns()) return null;
          const generation = this.generation, version = document.version;
          let watchdog: NodeJS.Timeout | undefined;
          const cancellation = token.onCancellationRequested(() => {
            watchdog = setTimeout(() => {void this.stop();}, 3000);
            this.cancellations.add(watchdog);
          });
          try {
            const result = await next(document, token);
            if (this.stopped || epoch !== this.epoch || generation !== this.generation ||
                version !== document.version || token.isCancellationRequested || !owns()) return null;
            return result;
          } finally {
            cancellation.dispose();
            if (watchdog) {clearTimeout(watchdog); this.cancellations.delete(watchdog);}
          }
        }
      }
    });
    client.folder = this.folder;
    client.probedVersion = match[1];
    client.expectedDevelopment = this.expected;
    this.client = client;
    // Register before start: pending handlers replace the built-in receiver before
    // initialized is sent. The built-in diagnostic queue discards params.version.
    this.watchers.push(client.onNotification(PublishDiagnosticsNotification.type, params => {
      const uri = vscode.Uri.parse(params.uri);
      const key = uri.toString();
      const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === key);
      const ownership = this.rootless.get(key);
      const belongs = uri.scheme === 'file' && !uri.authority && (this.folder
        ? this.manifest(uri) || (uri.fsPath.endsWith('.mgn') && contains(path.join(this.folder.uri.fsPath, 'src'), uri.fsPath))
        : ownership !== undefined);
      if (!belongs) return;
      const valid = () => {
        if (this.stopped || epoch !== this.epoch || !belongs ||
            (!this.folder && this.rootless.get(key) !== ownership)) return false;
        if (this.manifest(uri)) return true;
        const current = vscode.workspace.textDocuments.find(d => d.uri.toString() === key);
        return current === document && (current ? params.version === current.version : params.version === undefined);
      };
      const convert = () => client.protocol2CodeConverter.asDiagnostics(params.diagnostics);
      const publish = this.manifest(uri)
        ? this.publishManifest(uri, valid, convert)
        : this.diagnostics.publish(key, valid, convert, diagnostics => {
          this.cache.set(key, diagnostics);
          client.diagnostics?.set(uri, diagnostics);
        });
      void publish.catch(error => this.output.error('Diagnostic conversion failed: ' + String(error)));
    }));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([client.start(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Language server startup timed out.')), 10000);
      })]);
    } catch (error) {
      await this.stop();
      throw error;
    } finally {if (timer) clearTimeout(timer);}
    this.launched = before && before === await executableStamp(command)
      ? {path:command, version:match[1]} : 'unknown';
    this.output.info('Connected language server: ' + command + ' (mognitio-lsp ' + match[1] + ', ' + client.connectionBasis + ')');
    this.watchers.push(client.onRequest(SemanticTokensRefreshRequest.type, async () => {
      this.invalidate();
    }));
    if (this.folder) {
      for (const glob of ['src/**/*', 'mognitio.toml']) {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.folder, glob));
        const changed = (uri: vscode.Uri, type: number) => {
          if (this.stopped) return;
          const key = uri.toString();
          // Only adjacent, not-yet-started change events can be redundant.
          // Keep create/delete boundaries and any event arriving during a read/send.
          if (type === 2 && this.queuedWatch?.type === 2 && this.queuedWatch.uri === key) {
            ++this.generation;
            return;
          }
          const event = this.queuedWatch = {uri: key, type};
          const previous = this.watchedFiles;
          // Enter the semantic gate on receipt, before waiting for the FIFO slot.
          this.watchedFiles = this.synchronize(async () => {
            await previous;
            if (this.queuedWatch === event) this.queuedWatch = undefined;
            if (this.stopped) return;
            if (this.manifest(uri)) await this.restoreManifest(uri);
            if (!this.stopped) await client.sendNotification('workspace/didChangeWatchedFiles', {changes: [event]});
          }).catch(error => {this.output.error('File change notification failed: ' + String(error));});
        };
        this.watchers.push(watcher, watcher.onDidCreate(u => {void changed(u, 1);}),
          watcher.onDidChange(u => {void changed(u, 2);}), watcher.onDidDelete(u => {void changed(u, 3);}));
      }
    }
  }
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true; ++this.epoch; this.rootless.clear(); this.cache.clear(); this.diagnostics.clear();
    this.manifestDiagnostics.clear(); ++this.manifestRead; ++this.manifestReceive;
    this.manifestObservation = undefined; this.manifestBaseline = undefined; this.queuedWatch = undefined;
    this.watchers.forEach(w => w.dispose());
    this.cancellations.forEach(clearTimeout);
    const child = this.child;
    let timer: NodeJS.Timeout | undefined;
    const kill = () => {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        try {process.kill(-child.pid, 'SIGKILL');} catch { /* Already exited. */ }
      }
    };
    try {
      await Promise.race([this.client?.stop(2500), new Promise<void>(resolve => {
        timer = setTimeout(() => {kill(); resolve();}, 3000);
      })]);
    } catch {kill();}
    finally {if (timer) clearTimeout(timer); kill(); this.client?.diagnostics?.clear(); await this.client?.dispose();}
  }
}
