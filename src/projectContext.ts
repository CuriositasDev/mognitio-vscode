import * as path from 'node:path';
import {constants, promises as fs, lstatSync, readlinkSync, realpathSync, statSync, type BigIntStats, type Dirent} from 'node:fs';
import type {parse as ParseToml} from 'smol-toml' with {'resolution-mode': 'import'};
const {parse}: {parse: typeof ParseToml} = require('smol-toml');
import {conflicts, contains} from './policy';

export const manifest = 'mognitio.toml';
// A skipped diagnostic read resolves without text. A failed read rejects.
export type ManifestObserver = (text: string | Promise<string | undefined>) => void;
// A single set of observations for saved inputs, scans and diagnostics.
// Report the identity even if the input later fails validation or moves.
export type SourceRead = {initial: string; after?: string; current: string; bytes: Buffer};
export interface InputTracking {
  observeDirectory?: (name: string, entries: Dirent[]) => void;
  observeSource?: (read: SourceRead | undefined) => void;
  observeInput?: (key: string) => void;
  manifestUnavailable?: () => void;
}
export interface ManifestTracking extends InputTracking {
  observeManifest: ManifestObserver;
  manifestUnavailable: () => void;
}

// All byte reads for commands and links have the same file requirements.
// An unusable manifest breaks continuity even if a later scan sees it restored.
// A stamp mismatch on an otherwise regular file only invalidates this read.
export function inputStamp(st: BigIntStats, tracking?: InputTracking): string {
  tracking?.observeInput?.(keyOf(st));
  if (!st.isFile() || st.nlink !== 1n) throw new Error('Unsafe project input. Use regular files without links.');
  return stamp(st);
}

// An open source file can lose its last link during a save. Its bytes are
// unusable, but the path itself still has to pass the usual checks.
function descriptorStamp(st: BigIntStats, name: string, tracking?: InputTracking): string | undefined {
  if (name !== manifest && st.isFile() && st.nlink === 0n) {
    tracking?.observeInput?.(keyOf(st));
    return;
  }
  return inputStamp(st,tracking);
}

export async function readInputFile(file: string, name: string, tracking?: Partial<ManifestTracking>, expected?: string) {
  try {
    const initial = inputStamp(await fs.lstat(file,{bigint:true}),tracking);
    if (expected !== undefined && initial !== expected) return;
    const fd = await fs.open(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let evidence: SourceRead | undefined;
    try {
      if (descriptorStamp(await fd.stat({bigint:true}),name,tracking) !== initial) return;
      // Register before yielding, even if a subsequent check rejects the read.
      const read = fd.readFile();
      if (name === manifest) tracking?.observeManifest?.(read.then(bytes => bytes.toString('utf8')));
      const bytes = await read;
      const after = descriptorStamp(await fd.stat({bigint:true}),name,tracking);
      const current = inputStamp(await fs.lstat(file,{bigint:true}),tracking);
      evidence = {initial,after,current,bytes};
      if (initial === after && after === current) return {bytes,identity:initial};
    } finally {
      try {if (name !== manifest) tracking?.observeSource?.(evidence);}
      finally {await fd.close();}
    }
  } catch (error) {
    if (name === manifest) tracking?.manifestUnavailable?.();
    else if (missing(error)) return;
    throw error;
  }
}
export type Entry = {name: string, root_namespace: string};
export type Project = {folder: string, root: string, key: string, source: string, sourceKey?: string};
export type Inputs = {files: Map<string, Buffer>, stamps: Map<string, string>,
  hasDirectory: (name: string, key: string) => boolean};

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
function inputName(root: string, file: string): string | undefined {
  if (file === path.join(root,manifest)) return manifest;
  if (file.endsWith('.mgn') && contains(path.join(root,'src'),file)) return path.relative(root,file);
}

// For draft membership only, look past a missing or non-directory parent.
// Saving and launching still require a live, validated input.
function unresolvedInput(error: unknown): boolean {
  return missing(error) || (error as NodeJS.ErrnoException)?.code === 'ENOTDIR';
}

// Include deleted drafts and directory aliases when collecting candidates.
// A save also requires a live binding to the selected project.
export function relativeInput(p: Pick<Project,'folder'|'root'>, file: string): string | undefined {
  const direct = inputName(p.folder,file) ?? inputName(p.root,file);
  if (direct) return direct;
  // A directory alias may itself be dangling after deletion. Expand its
  // target before appending the missing suffix. This establishes membership
  // only; a save still needs the exact live file identity.
  let ancestor = file, suffix = '';
  for (let links = 0; links <= 40;) {
    try {
      return inputName(p.root,path.join(realpathSync.native(ancestor),suffix));
    } catch (error) {
      if (!unresolvedInput(error)) return;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return;
    try {
      const target = readlinkSync(ancestor);
      ancestor = path.isAbsolute(target) ? target : parent + path.sep + target;
      links++;
    } catch (error) {
      if (!unresolvedInput(error)) return;
      suffix = path.join(path.basename(ancestor),suffix);
      ancestor = parent;
    }
  }
}
export function sameRoot(project: Project): boolean {
  try {
    return realpathSync.native(project.folder) === project.root &&
      keyOf(statSync(project.folder,{bigint:true})) === project.key;
  } catch {return false;}
}

export function currentInput(file: string, name: string, tracking?: InputTracking): string | undefined {
  try {
    return inputStamp(lstatSync(file,{bigint:true}),tracking);
  } catch {
    if (name === manifest) tracking?.manifestUnavailable?.();
    return undefined;
  }
}

// Save notifications, requests and navigation share the same live binding.
// A lexical match alone also names a missing draft or a redirected alias.
export function editorStamp(root: string, name: string, file: string, tracking?: InputTracking): string | undefined {
  try {
    const actual = realpathSync.native(file);
    if (actual === path.join(root,name)) return currentInput(file,name,tracking);
  } catch { /* Missing inputs have no verified destination. */ }
  if (name === manifest) tracking?.manifestUnavailable?.();
}

export function matchesInput(root: string, name: string, file: string, expected: string, tracking?: InputTracking): boolean {
  return !!expected && editorStamp(root,name,file,tracking) === expected;
}
export function missing(e: unknown): boolean {return (e as NodeJS.ErrnoException)?.code === 'ENOENT';}

// Discovery inspects only roots and their immediate src and manifest entries.
// A folder event alone cannot detect a retargeted alias.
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

export type ProtectedFolder = Pick<Project,'folder'|'root'|'source'|'sourceKey'> &
  {rootKey: string, manifest: string, manifestKey?: string};

// Capture paths in the same turn as discovery. Only an absent entry
// can use the unresolved basename. A dangling link is not an absent entry.
export function captureProtection(project: Project, observed?: BigIntStats): ProtectedFolder {
  const {folder,root,source,sourceKey} = project;
  if (!sourceKey && lstatSync(source,{throwIfNoEntry:false})) throw new Error('Cannot resolve ' + source);
  const file = path.join(root,manifest);
  // Preserve the identity seen by the eligibility check, even when the
  // entry is moved back before the supervisor processes this observation.
  const entry = observed ?? lstatSync(file,{bigint:true,throwIfNoEntry:false});
  const target = entry?.isSymbolicLink() ? realpathSync.native(file) : file;
  const info = entry?.isSymbolicLink() ? statSync(target,{bigint:true}) : entry;
  return {folder,root,rootKey:project.key,source,sourceKey,manifest:target,manifestKey:info && keyOf(info)};
}

export type Exclusion = {project: Project; reason: 'manifest' | 'overlap'; message: string};

// Discovery and the last synchronous save/launch check report the same
// exclusions. Notify the host even if the picker will have no valid items.
export function discover(folders: string[], inspect = resolveFolder, exclude?: (failure: Exclusion) => void,
                         observe?: (roots: (Project | undefined)[], manifests: Map<Project,BigIntStats>) => void) {
  const scan = () => {
    const problems: string[] = [], projects: Project[] = [];
    const observed = folders.map(inspect);
    const manifests = new Map<Project,BigIntStats>();
    const roots = observed.filter((p): p is Project => !!p);
    for (const [i,p] of observed.entries()) if (!p) problems.push('Cannot resolve ' + folders[i]);
    const blocked = conflicts(roots.map(p => p.source));
    for (const [i,project] of roots.entries()) {
      let failure: Exclusion;
      if (blocked.has(i)) {
        const other = roots.find(p => p !== project && conflicts([project.source,p.source]).size)!;
        failure = {project, reason:'overlap', message:'Overlapping source root: ' + project.source +
          ' in ' + project.folder + ' overlaps ' + other.source + ' in ' + other.folder + '.'};
      } else {
        try {
          const file = lstatSync(path.join(project.root,manifest),{bigint:true});
          manifests.set(project,file);
          if (file.isFile() && file.nlink === 1n) {projects.push(project); continue;}
        } catch { /* An unavailable manifest also ends the selection. */ }
        failure = {project, reason:'manifest', message:'Missing or unsafe mognitio.toml in ' + project.folder};
      }
      exclude?.(failure);
      problems.push(failure.message);
    }
    observe?.(observed,manifests);
    return {observed,projects,problems};
  };
  const {observed,projects,problems} = scan();
  const current = (selected: Project) => {
    const next = scan();
    // All roots matter for protection, but an independent folder gaining or
    // losing a manifest cannot change the selected project's input approval.
    return next.projects.some(p => p.folder === selected.folder && p.key === selected.key) &&
      observed.every((prior,i) => {
        const now = next.observed[i];
        return prior?.root === now?.root && prior?.key === now?.key &&
          prior?.source === now?.source && prior?.sourceKey === now?.sourceKey;
      });
  };
  return {projects,problems,observed,current};
}

// A directory listing establishes absence. A file's stat establishes its
// identity. A diagnostic scan crossing a new selection can have done either.
function pendingParent(name: string, pending?: ReadonlySet<string>): boolean {
  for (let end = name.lastIndexOf(path.sep); end > 0; end = name.lastIndexOf(path.sep,end - 1)) {
    if (pending?.has(name.slice(0,end))) return true;
  }
  return false;
}

export type ScanScope = (name: string, observation: 'stamp' | 'missing' | 'absence') => boolean;

export class InputScan {
  readonly stamps = new Map<string,string>();
  readonly unvisited: Set<string>;
  readonly missing = new Set<string>();
  constructor(subtree = 'src', readonly visit?: Inputs['hasDirectory']) {this.unvisited = new Set([subtree]);}

  remaining(): ScanScope | undefined {
    if (!this.stamps.size && !this.missing.size) return;
    const seen = new Set(this.stamps.keys()), pending = new Set(this.unvisited), missing = new Set(this.missing);
    // A failed lookup, just like a stat, belongs to the turn it completed.
    return (name,observation) => {
      if (observation === 'missing') return !missing.has(name);
      return observation === 'stamp' ? !seen.has(name) : pendingParent(name,pending);
    };
  }
}

// Only a known change to a project input can be resolved by fresh consent.
export class InputsChanged extends Error {
  constructor(readonly paths: string[], readonly partial?: ReadonlyMap<string,string>,
              private readonly unvisited?: ReadonlySet<string>) {
    super('Project inputs changed. Retry the command.');
  }

  // An interrupted walk says nothing about a listed but unread subtree.
  absent(name: string): boolean {
    return !!this.partial && !this.partial.has(name) && !pendingParent(name,this.unvisited);
  }
}

export async function listInputs(root: string, tracking?: InputTracking, scan?: InputScan): Promise<Map<string,string>> {
  return (await inspectInputs(root,tracking,{scan})).stamps;
}

export async function inspectInputs(root: string, tracking?: InputTracking, options: {
  scan?: InputScan; subtree?: string; directory?: (dir: string, name: string, key: string) => void;
  listed?: (name: string, value: string | null) => void;
} = {}) {
  const {subtree,directory,listed} = options;
  const {stamps,unvisited} = options.scan ?? new InputScan(subtree);
  const directories = new Map<string,string | undefined>();
  const add = async (name: string) => {
    const file = path.join(root, name);
    const st = await fs.lstat(file, {bigint:true});
    tracking?.observeInput?.(keyOf(st));
    const value = stamp(st);
    listed?.(name,value);
    // The stamp belongs to the stat, even if path validation finishes later.
    stamps.set(name,value);
    if (!st.isFile() || st.nlink !== 1n || await fs.realpath(file) !== file) {
      throw new Error('Unsafe project input: ' + file + '. Use regular files without links.');
    }
  };
  const children = async (name: string) => {
    const dir = path.join(root, name);
    const st = await fs.lstat(dir,{bigint:true}).catch(e => {if (name === 'src' && missing(e)) return undefined; throw e;});
    directories.set(name,st && stamp(st));
    if (!st) return [];
    if (!st.isDirectory() || await fs.realpath(dir) !== dir) throw new Error('Unsafe source directory: ' + dir);
    if (options.scan?.visit && !options.scan.visit(name,keyOf(st))) return [];
    directory?.(dir,name,keyOf(st));
    return fs.readdir(dir,{withFileTypes:true});
  };
  if (!subtree) {
    try {await add(manifest);} catch (error) {tracking?.manifestUnavailable?.(); throw error;}
  }
  // Set iteration includes each child queued while processing its parent.
  for (const name of unvisited) {
    const entries = await children(name).catch(error => {
      if (missing(error)) throw new InputsChanged([name + path.sep],stamps,unvisited);
      throw error;
    });
    // Account for every source in this listing before descending. A lost
    // child directory must not hide its siblings later in the same listing.
    unvisited.delete(name);
    const removed: string[] = [];
    if (!subtree) tracking?.observeDirectory?.(name,entries);
    // A new selection can arrive while a sibling file's stat is pending.
    for (const entry of entries) if (entry.isDirectory()) unvisited.add(path.join(name,entry.name));
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      const child = path.join(name, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Remove the link from the source tree: ' + child);
      if (!entry.name.endsWith('.mgn')) continue;
      try {await add(child);}
      catch (error) {
        if (!missing(error)) throw error;
        stamps.delete(child);
        options.scan?.missing.add(child);
        removed.push(child);
      }
    }
    if (removed.length) throw new InputsChanged(removed,stamps,unvisited);
  }
  // A file stamp covers edits and a directory stamp covers additions and
  // removals. Do no traversal or content reads in the final save turn.
  const current = (changed?: (name: string, value?: string) => void) => {
    for (const [name,expected] of directories) {
      const st = lstatSync(path.join(root,name),{bigint:true,throwIfNoEntry:false});
      if ((st && stamp(st)) !== expected) return false;
    }
    for (const [name,expected] of stamps) {
      const value = currentInput(path.join(root,name),name,tracking);
      if (value !== expected) {changed?.(name,value); return false;}
    }
    return true;
  };
  const hasDirectory = (name: string, key: string) => !!directories.get(name)?.startsWith(key + ':');
  return {stamps,current,hasDirectory};
}

export function sameInputs(a: Map<string,string>, b: Map<string,string>): boolean {
  return a.size === b.size && [...a].every(([file, value]) => b.get(file) === value);
}

export function* changedPaths(before: Map<string,string>, current: Map<string,string>) {
  for (const [name,value] of before) if (current.get(name) !== value) yield name;
  for (const name of current.keys()) if (!before.has(name)) yield name;
}

export async function snapshot(root: string, stamps: Map<string,string>, tracking: ManifestTracking): Promise<Inputs> {
  const files = new Map<string,Buffer>();
  for (const [name, expected] of stamps) {
    const observed = await readInputFile(path.join(root,name),name,tracking,expected);
    if (!observed) throw new InputsChanged([name]);
    files.set(name,observed.bytes);
  }
  const current = await inspectInputs(root,tracking);
  if (!sameInputs(stamps,current.stamps)) throw new InputsChanged([...changedPaths(stamps,current.stamps)]);
  return {files, stamps, hasDirectory: current.hasDirectory};
}
