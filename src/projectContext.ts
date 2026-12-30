import * as path from 'node:path';
import {constants, promises as fs, realpathSync, statSync, type BigIntStats} from 'node:fs';
import type {parse as ParseToml} from 'smol-toml' with {'resolution-mode': 'import'};
const {parse}: {parse: typeof ParseToml} = require('smol-toml');
import {conflicts, contains} from './policy';

export const manifest = 'mognitio.toml';
export type Entry = {name: string, root_namespace: string};
export type Project = {folder: string, root: string, key: string, source: string, sourceKey?: string};
export type Inputs = {files: Map<string, Buffer>, stamps: Map<string, string>};

export function supportedOS(release: string): boolean {
  const fields = new Map<string, string>();
  for (const line of release.split(/\r?\n/)) {
    const key = line.split('=', 1)[0].trim();
    if (key !== 'ID' && key !== 'VERSION_ID') continue;
    const match = /^(ID|VERSION_ID)=(?:"([^"]*)"|'([^']*)'|([a-z0-9.]+))$/.exec(line);
    if (!match || fields.has(key)) return false;
    fields.set(key, match[2] ?? match[3] ?? match[4]);
  }
  return fields.get('ID') === 'ubuntu' && ['24.04','26.04'].includes(fields.get('VERSION_ID') ?? '');
}

export async function ubuntu(): Promise<boolean> {
  const release = await fs.readFile('/etc/os-release', 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return fs.readFile('/usr/lib/os-release', 'utf8');
  });
  return supportedOS(release);
}

// This key is for history only. The compiler remains authoritative for project errors.
export function entryOf(text: string): Entry | undefined {
  try {
    const doc = parse(text);
    const p = doc.project;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(doc).length !== 1 ||
        Object.keys(p).length !== 2 || !('name' in p) || !('root_namespace' in p)) return;
    const {name, root_namespace} = p;
    if (typeof name === 'string' && /^[a-z][a-z0-9_]*$/.test(name) &&
        typeof root_namespace === 'string' && root_namespace.split('\\').every(x => /^[A-Za-z_][A-Za-z0-9_]*$/.test(x))) {
      return {name, root_namespace};
    }
  } catch { /* An intermediate edit may not be parseable yet. */ }
}

export function keyOf(st: BigIntStats): string {return st.dev + ':' + st.ino;}
export function stamp(st: BigIntStats): string {
  return [keyOf(st), st.size, st.ctimeNs, st.mtimeNs, st.mode, st.nlink].join(':');
}
export function relativeInput(p: Project, file: string): string | undefined {
  for (const root of [p.folder, p.root]) {
    if (file === path.join(root, manifest)) return manifest;
    if (file.endsWith('.mgn') && contains(path.join(root, 'src'), file)) return path.relative(root, file);
  }
}
export function missing(e: unknown): boolean {return (e as NodeJS.ErrnoException)?.code === 'ENOENT';}

// Only the workspace roots and their immediate src entries are inspected
// synchronously. A folder event alone cannot detect a retargeted alias.
export function resolveFolder(folder: string): Project | undefined {
  try {
    const root = realpathSync.native(folder);
    const key = keyOf(statSync(root,{bigint:true}));
    const source = path.join(root,'src');
    try {
      const resolved = realpathSync.native(source);
      return {folder,root,key,source:resolved,sourceKey:keyOf(statSync(resolved,{bigint:true}))};
    } catch (e) {
      if (!missing(e)) throw e;
      return {folder,root,key,source};
    }
  } catch {return undefined;}
}

export async function discover(folders: string[], inspect = resolveFolder) {
  const problems: string[] = [];
  const observed = folders.map(inspect);
  const roots: Project[] = [];
  for (const [i, root] of observed.entries()) {
    if (root) roots.push(root);
    else problems.push('Cannot resolve ' + folders[i]);
  }
  const current = () => {
    let stable = true;
    for (const [i, prior] of observed.entries()) {
      const now = inspect(folders[i]);
      if (prior?.root !== now?.root || prior?.key !== now?.key) stable = false;
      if (prior?.source !== now?.source || prior?.sourceKey !== now?.sourceKey) stable = false;
    }
    return stable;
  };
  const blocked = conflicts(roots.map(p => p.source));
  const projects: Project[] = [];
  for (const [i, p] of roots.entries()) {
    if (blocked.has(i)) {problems.push('Overlapping source root: ' + p.folder + ' → ' + p.source); continue;}
    try {
      const m = await fs.lstat(path.join(p.root, manifest));
      if (!m.isFile() || m.nlink !== 1) throw new Error();
      projects.push(p);
    } catch {problems.push('Missing or unsafe mognitio.toml in ' + p.folder);}
  }
  const overlap = (selected: Project) => roots.find(other => other.folder !== selected.folder &&
    conflicts([selected.source,other.source]).size > 0);
  return {projects, problems, current, overlap};
}

export async function listInputs(root: string): Promise<Map<string,string>> {
  const stamps = new Map<string,string>();
  const add = async (name: string) => {
    const file = path.join(root, name);
    const st = await fs.lstat(file, {bigint:true});
    if (!st.isFile() || st.nlink !== 1n || await fs.realpath(file) !== file) {
      throw new Error('Unsafe project input: ' + file + '. Use regular files without links.');
    }
    stamps.set(name, stamp(st));
  };
  const visit = async (name: string): Promise<void> => {
    const dir = path.join(root, name);
    const st = await fs.lstat(dir).catch(e => {if (name === 'src' && missing(e)) return; throw e;});
    if (!st) return;
    if (!st.isDirectory() || await fs.realpath(dir) !== dir) throw new Error('Unsafe source directory: ' + dir);
    for (const entry of await fs.readdir(dir, {withFileTypes:true})) {
      const child = path.join(name, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Remove the link from the source tree: ' + child);
      if (entry.isDirectory()) await visit(child);
      else if (entry.name.endsWith('.mgn')) await add(child);
    }
  };
  await add(manifest);
  await visit('src');
  return stamps;
}

export function sameInputs(a: Map<string,string>, b: Map<string,string>): boolean {
  return a.size === b.size && [...a].every(([file, value]) => b.get(file) === value);
}
export async function snapshot(root: string, stamps: Map<string,string>): Promise<Inputs> {
  const files = new Map<string,Buffer>();
  for (const [name, expected] of stamps) {
    const fd = await fs.open(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (stamp(await fd.stat({bigint:true})) !== expected) throw new Error('Changed input: ' + name);
      files.set(name, await fd.readFile());
      if (stamp(await fd.stat({bigint:true})) !== expected) throw new Error('Changed input: ' + name);
    } finally {await fd.close();}
  }
  if (!sameInputs(stamps, await listInputs(root))) throw new Error('Project inputs changed. Retry the command.');
  return {files, stamps};
}
