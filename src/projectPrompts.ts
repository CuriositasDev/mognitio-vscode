import * as vscode from 'vscode';
import * as path from 'node:path';
import {promises as fs} from 'node:fs';
import {discover, missing, Project, relativeInput, resolveFolder} from './projectContext';
import {chosen} from './projectSave';
import type {Candidates} from './projectHistory';
import type {CliIdentity, ProjectCommand, SupervisorValidation} from './projectSupervisor';

export function folders(): string[] {
  const list = vscode.workspace.workspaceFolders ?? [];
  if (list.some(f => f.uri.scheme !== 'file' || f.uri.authority)) throw new Error('Open a local file workspace.');
  return list.map(f => f.uri.fsPath);
}

export async function selectProject(command: ProjectCommand, inspect = resolveFolder): Promise<Project> {
  const {projects, problems} = await discover(folders(),inspect);
  if (!projects.length) throw new Error(['Open a project folder with mognitio.toml at its root.', ...problems].join('\n'));
  const active = vscode.window.activeTextEditor?.document.uri;
  const owner = active?.scheme === 'file' ? projects.find(p => relativeInput(p, active.fsPath)) : undefined;
  if (problems.length) void vscode.window.showWarningMessage('Mognitio · Excluded folders\n' + problems.join('\n'));
  const ordered = owner ? [owner, ...projects.filter(p => p !== owner)] : projects;
  const items = ordered.map(p => ({
    label: path.basename(p.folder), description: p === owner ? 'Active file' : undefined,
    detail: p.root === p.folder ? p.root : p.folder + ' → ' + p.root, project:p
  }));
  return chosen(await vscode.window.showQuickPick(items, {
    title:'Mognitio · ' + titleOf(command), placeHolder:'Select one project folder', matchOnDetail:true
  })).project;
}

export function titleOf(command: ProjectCommand): string {
  return command[0].toUpperCase() + command.slice(1) + ' Project';
}
export function argumentError(s: string): string | undefined {
  if (/\0|[\ud800-\udfff]/u.test(s)) return 'Arguments cannot contain NUL or an unpaired surrogate.';
}

export async function argumentsForRun(previous: string[], token: vscode.CancellationToken): Promise<string[]> {
  const args = [...previous];
  for (;;) {
    const items = [{label:args.length ? 'Run with these arguments' : 'Run without arguments', id:'confirm'},
      {label:'Add argument', id:'add'}, {label:'Add empty string', id:'empty'}];
    if (args.length) items.push({label:'Run without arguments', id:'none'});
    const choice = chosen(await vscode.window.showQuickPick([
      ...items, ...args.map((arg, i) => ({label:(i+1) + '. ' + JSON.stringify(arg), id:String(i)}))
    ], {title:'Run Project · ' + args.length + ' arguments', placeHolder:'Select an argument to edit, move or remove it'},token));
    if (choice.id === 'confirm') return args;
    if (choice.id === 'none') return [];
    if (choice.id === 'empty') {args.push(''); continue;}
    const at = choice.id === 'add' ? args.length : Number(choice.id);
    if (at < args.length) {
      const action = chosen(await vscode.window.showQuickPick(['Edit','Remove', ...(at ? ['Move up'] : []),
        ...(at + 1 < args.length ? ['Move down'] : [])], {title:'Argument ' + (at + 1)}, token));
      if (action === 'Remove') {args.splice(at,1); continue;}
      if (action !== 'Edit') {
        const target = at + (action === 'Move up' ? -1 : 1);
        [args[at],args[target]] = [args[target],args[at]];
        continue;
      }
    }
    args[at] = chosen(await vscode.window.showInputBox({
      title:'Argument ' + (at+1), prompt:'One literal argument. Spaces and quotes are preserved.', value:args[at],
      validateInput:argumentError, ignoreFocusOut:true
    },token));
    if (argumentError(args[at])) throw new Error(argumentError(args[at]));
  }
}

export type Destination = NonNullable<SupervisorValidation['output']>;
export async function destination(root: string, history: Candidates, token: vscode.CancellationToken): Promise<Destination> {
  const file = chosen(await vscode.window.showInputBox({
    title:'Build Project · Output executable', prompt:'Enter an absolute file path in an existing directory.',
    value:root + path.sep, valueSelection:[root.length+1,root.length+1], ignoreFocusOut:true,
    validateInput:value => path.isAbsolute(value) && path.normalize(value) === value && !value.endsWith('/') && !argumentError(value)
      ? undefined : 'Enter an absolute path with a file name and no dot segments.'
  },token));
  const existing = await fs.lstat(file).catch(e => {if (!missing(e)) throw e;});
  if (!existing) return {path:file};
  const previous = history.previous(file);
  if (!previous) throw new Error('This file is not a previous build of this project. Choose a new output name.');
  return {path:file,previous};
}

export type LanguageServer = {path: string, version: string} | 'unknown' | undefined;
export async function confirmCommand(project: Project, command: ProjectCommand, cli: CliIdentity,
  server: LanguageServer, args: string[], output?: Destination): Promise<boolean> {
  const lsp = !server ? 'not connected' : server === 'unknown' ? server : server.path + ' · ' + server.version;
  const lines = [project.root, 'CLI ' + cli.version + ' · ' + cli.selected,
    'Distribution ' + cli.distribution, 'Build ID ' + cli.build, 'Language server · ' + lsp];
  if (server && server !== 'unknown' && server.version !== cli.version) {
    lines.push('Versions differ. Editor diagnostics may disagree with command results.');
  }
  if (command === 'run') lines.push('Arguments (' + args.length + ') ' + JSON.stringify(args));
  if (output) {
    lines.push((output.previous ? 'Replace previous build · ' : 'Create · ') + output.path);
    if (output.previous) lines.push('Another window or tool could change the file just after the final check. ' +
      'Replacing it could overwrite that update. Choose another path to keep both.');
  }
  const action = output?.previous ? 'Replace Once' : titleOf(command);
  const result = chosen(await vscode.window.showWarningMessage('Confirm ' + titleOf(command),
    {modal:true, detail:lines.join('\n\n')}, action, ...(output ? ['Choose Another Path'] : [])));
  return result === action;
}
