import * as vscode from 'vscode';
import {StringDecoder} from 'node:string_decoder';
import type {ProjectSupervisor, ExecutionResult} from './projectSupervisor';
import type {ProjectLinks} from './projectLinks';

const escapeControls = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
  c => '\\u{' + c.codePointAt(0)!.toString(16) + '}');

export class ProjectTerminal implements vscode.Pseudoterminal {
  private readonly emitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.emitter.event;
  private readonly decoders = {stdout:new StringDecoder('utf8'), stderr:new StringDecoder('utf8')};
  private streamName?: string;
  private input = '';
  private accepting = false;
  private closed = false;
  private opened!: () => void;
  readonly ready = new Promise<void>(resolve => {this.opened = resolve;});
  readonly terminal: vscode.Terminal;
  cols?: number;

  constructor(name: string, private links: ProjectLinks, private supervisor?: ProjectSupervisor,
              private stop?: () => void) {
    this.terminal = vscode.window.createTerminal({name, pty:this, isTransient:true});
    this.terminal.show(true);
  }
  open(dimensions: vscode.TerminalDimensions | undefined): void {
    this.cols = dimensions?.columns;
    this.opened();
  }
  setDimensions(dimensions: vscode.TerminalDimensions): void {
    this.cols = dimensions.columns;
    this.links.resize(this.terminal, this.cols);
  }
  close(): void {
    this.closed = true;
    this.stop?.();
    this.opened();
    this.links.close(this.terminal);
    this.emitter.dispose();
  }
  write = (text: string) => {if (!this.closed) this.emitter.fire(text);};
  private endLine(): void {
    if (this.streamName) this.write('\r\n');
    this.streamName = undefined;
  }
  note(text: string): void {
    this.endLine();
    this.write('[Mognitio] ' + escapeControls(text) + '\r\n');
  }
  private output(name: string, text: string): void {
    if (!text) return;
    if (this.streamName && this.streamName !== name) this.endLine();
    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
      if (index > 0) this.endLine();
      if (line || index < lines.length - 1) {
        if (!this.streamName) this.write('[' + name + '] ');
        this.streamName = name;
        this.write(escapeControls(line));
      }
    }
  }
  stream = (name:'stdout'|'stderr', data: Buffer) => this.output(name, this.decoders[name].write(data));
  enableInput(): void {this.accepting = true;}

  private submit(text: string): void {
    void this.supervisor?.writeInput(text).catch(error => this.note('Input failed: ' + String(error)));
  }
  handleInput(data: string): void {
    if (this.closed || !this.supervisor) return;
    if (data.includes('\x03')) {this.stop?.(); return;}
    if (!this.accepting) return;
    for (const c of data.replace(/\x1b\[[0-9;]*[A-Za-z~]/g,'').replace(/\r\n?/g,'\n')) {
      if (c === '\x04') {
        if (this.input) this.submit(this.input);
        this.input = '';
        this.supervisor.endInput();
        this.accepting = false;
        this.note('Input closed');
        break;
      } else if (c === '\n') {
        this.submit(this.input + '\n');
        this.input = '';
        this.endLine();
      } else if (c === '\b' || c === '\x7f') {
        this.input = [...this.input].slice(0,-1).join('');
        if (this.streamName === 'input') {
          this.write('\r\x1b[2K');
          this.streamName = undefined;
          this.output('input', this.input);
        }
      } else if (c >= ' ' || c === '\t') {
        this.input += c;
        this.output('input', c);
      }
    }
  }
  get available(): boolean {return !this.closed;}
  finish(result: ExecutionResult): void {
    this.accepting = false;
    this.stop = this.supervisor = undefined;
    this.input = '';
    for (const source of ['stdout','stderr'] as const) this.output(source, this.decoders[source].end());
    const status = result.status === 'finished' && (result.exitCode !== 0 || !result.outputComplete) ? 'failed' : result.status;
    const reason = result.signal ? 'Signal ' + result.signal :
      result.exitCode === undefined ? '' : 'Exit code ' + result.exitCode;
    this.note([status, reason, result.error, result.outputComplete ? '' : 'Output incomplete'].filter(Boolean).join(' · '));
    if (result.artifact) this.note('Built ' + result.artifact.path);
  }
}
