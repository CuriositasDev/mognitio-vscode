import * as vscode from 'vscode';
import type {ProjectState} from './projectHistory';
import {documents, verifiedSave} from './projectInputs';
import {InputsChanged, inspectInputs, sameRoot, listInputs, matchesInput, relativeInput, sameInputs, snapshot, type Inputs} from './projectContext';

export class Cancelled extends Error {
  constructor() {super('Operation cancelled.');}
}
export function chosen<T>(value: T | undefined): T {
  if (value === undefined) throw new Cancelled();
  return value;
}

export function dirtyInputs(state: ProjectState) {
  const current = documents(state.project,state.review);
  state.review?.checkDrafts(current);
  return [...current].filter(([,doc]) => doc.isDirty)
    .map(([name,doc]) => ({name,doc,version:doc.version}));
}

// Reporting must work even when duplicate editor aliases caused the failure.
function remaining(state: ProjectState): string[] {
  const names = new Set<string>();
  const drafts = state.review?.drafts;
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.isClosed || !doc.isDirty || doc.uri.scheme !== 'file') continue;
    const name = drafts?.has(doc) ? drafts.get(doc) : relativeInput(state.project,doc.uri.fsPath);
    if (name) names.add(name);
  }
  return [...names];
}

type Item = ReturnType<typeof dirtyInputs>[number];
const maxInputChecks = 4;

// Discard partial scans and keep the evidence until a stable review is
// possible. Only a new user decision resets the automatic retry budget.
function retryScan(state: ProjectState, error: unknown, attempt: number): boolean {
  if (!(error instanceof InputsChanged) || attempt >= maxInputChecks) return false;
  state.review?.interrupted(error);
  return true;
}

export async function initialInputs(state: ProjectState, guard: () => void) {
  for (let attempt = 1; ; attempt++) {
    guard();
    try {return (await inspectInputs(state.project.root,state,{listed:state.review?.listed})).stamps;}
    catch (error) {if (!retryScan(state,error,attempt)) throw error;}
  }
}

// VS Code saves via the original URI, which may go through a workspace alias.
// Do the final path checks in the same extension-host turn as the request.
export function checkLocation(state: ProjectState): void {
  const {project} = state;
  if (sameRoot(project)) return;
  if (state.lostRoot) state.lostRoot(project);
  else state.history.forget();
  throw new Error('The selected project changed. Select the project again.');
}

function checkSaveTarget(state: ProjectState, item: Item, expected: string): void {
  checkLocation(state);
  const file = item.doc.uri.fsPath;
  if (item.doc.uri.scheme !== 'file' || !matchesInput(state.project.root,item.name,file,expected,state)) {
    throw new Error('The save destination changed. Review ' + item.name + ' before retrying.');
  }
}

async function accountSave(state: ProjectState, item: Item): Promise<string | undefined> {
  let text: string | undefined;
  try {text = item.doc.getText();} catch {return;}
  if (typeof text !== 'string') return;
  return state.review ? state.review.account(item.name,item.doc.uri.fsPath,text) :
    verifiedSave(item.doc.uri.fsPath,text,state,item.name);
}

type Validate = (saved: boolean) => Promise<() => boolean>;

// One batch corresponds to one list shown to the user. A changed input
// ends the entire batch, even when all its editors have become clean.
class SaveBatch {
  private readonly accounted = new Set<string>();
  private readonly byName: Map<string,Item>;

  constructor(private readonly state: ProjectState, private readonly revision: number,
              private readonly items: Item[], private readonly stamps: Map<string,string>,
              private readonly saved: Set<string>, private readonly guard: () => void) {
    this.byName = new Map(items.map(item => [item.name,item]));
  }

  unchanged(): boolean {
    const current = dirtyInputs(this.state);
    if (this.state.revision !== this.revision || this.state.review?.changed) return false;
    return this.items.every(i => !i.doc.isClosed && i.doc.version === i.version) &&
      current.every(i => this.byName.get(i.name)?.doc === i.doc);
  }

  private async accountClean(current: Map<string,string>): Promise<boolean> {
    const {state,items,stamps,saved,guard,accounted} = this;
    const {root} = state.project;
    const retry = () => {
      // Preserve even a transient difference without an extra comparison
      // on the normal path through a batch of saves.
      state.review?.compare(stamps,current);
      return false;
    };
    // An earlier item can finish while a later write is being verified.
    // Each successful iteration consumes one item from this approval.
    for (;;) {
      const approved = items.find(i => !i.doc.isDirty && !accounted.has(i.name));
      if (!approved) break;
      if (approved.doc.isClosed || approved.doc.version !== approved.version) return retry();
      const expected = current.get(approved.name);
      if (!expected) return retry();
      const verified = await accountSave(state,approved);
      if (!verified) return retry();
      if (verified !== expected) {
        // The scan can see the pre-save stamp immediately before Auto Save.
        // Only advance that exact stamp to a verified, still-current write.
        if (expected !== stamps.get(approved.name) ||
            !matchesInput(root,approved.name,approved.doc.uri.fsPath,verified,state)) return retry();
        current.set(approved.name,verified);
      }
      await state.review?.settled();
      guard();
      if (approved.doc.isDirty) return retry();
      stamps.set(approved.name,verified);
      accounted.add(approved.name);
      saved.add(approved.name);
    }
    if (!this.unchanged() || (state.review && !state.review.matches(current)) || !sameInputs(stamps,current)) return retry();
    return true;
  }

  async save(validate: Validate): Promise<boolean> {
    const {state,items,stamps,saved,guard,accounted} = this;
    const {root} = state.project;
    // The post-save enumeration also starts the next check. Its file and
    // directory stamps must still match synchronously at the save request.
    let carried: Awaited<ReturnType<typeof inspectInputs>> | undefined;
    nextItem: for (const item of items) {
      // Keep the last checks synchronous with the save. Retry metadata
      // churn only a few times, even when unrelated writes never settle.
      let stalled = 0;
      for (;;) {
        guard();
        if (stalled++ >= maxInputChecks) throw new Error('Project files keep changing. Wait for writes to finish and retry.');
        const priorCount = accounted.size;
        // A fresh scan needs a workspace check on each side. A scan from
        // the previous save already has its first check.
        const valid = !carried && item.doc.isDirty ? await validate(false) : undefined;
        const inputs = carried ?? await inspectInputs(root,state);
        carried = undefined;
        const current = inputs.stamps;
        await state.review?.settled();
        guard();
        // Compare the completed enumeration even if workspace validation expired.
        if (!await this.accountClean(current)) return false;
        // A verified save consumes one approved item. Only consecutive
        // retries without such progress count towards the churn limit.
        if (accounted.size > priorCount) stalled = 0;
        if (!item.doc.isDirty) {
          if (accounted.has(item.name)) continue nextItem;
          continue;
        }
        if (valid && !valid()) continue;
        const grant = await validate(false);
        await state.review?.settled();
        guard();
        if (!inputs.current((name,value) => state.review?.record(name,value)) ||
            items.some(i => !i.doc.isDirty && !accounted.has(i.name))) continue;
        if (!this.unchanged() || (state.review && !state.review.matches(current))) return false;
        checkSaveTarget(state,item,stamps.get(item.name)!);
        guard();
        if (grant()) break;
      }
      if (!await item.doc.save()) throw new Error('Save failed or was cancelled: ' + item.name);
      state.review?.checkDestination();
      saved.add(item.name);
      guard();
      carried = await inspectInputs(root,state);
      const after = carried.stamps;
      await state.review?.settled();
      guard();
      if (!after.has(item.name)) throw new Error('The saved input disappeared: ' + item.name);
      if (!await this.accountClean(after) || item.doc.isDirty) return false;
    }
    return true;
  }
}

function names(files: string[]): string {
  return files.map(name => /[,"\x00-\x1f]/.test(name) ? JSON.stringify(name) : name).join(', ') || 'none';
}

function report(saved: Set<string>, pending: string[]): string {
  return 'Saved: ' + names([...saved]) + '\nUnsaved: ' + names(pending);
}

export function saveReport(state: ProjectState): string | undefined {
  const saved = state.review?.savedNames;
  if (saved?.size) return report(saved,remaining(state));
}

function changes(state: ProjectState, stamps: Map<string,string>): string {
  const groups: Record<string,string[]> = state.review?.takeChanges(stamps) ?? {};
  const lines = Object.entries(groups).filter(([,files]) => files.length)
    .map(([kind,files]) => kind + ': ' + names(files.sort()));
  return [...lines, 'The command will use the files on disk after any remaining saves.'].join('\n');
}

export async function prepareInputs(state: ProjectState, guard: () => void,
  validate: Validate, initialRevision: number,
  saved = state.review?.savedNames ?? new Set<string>()): Promise<Inputs & {current: () => boolean}> {
  const root = state.project.root;
  let changed = initialRevision !== state.revision;
  let interrupted = 0;
  // A new pass always discards the preceding approval, even when an editor
  // participant saved the new revision and no documents remain dirty.
  for (;;) {
    try {
      guard();
      const revision = state.revision;
      const items = dirtyInputs(state);
      const record = state.review?.beginScan();
      const stamps = await listInputs(root,state);
      await state.review?.settled();
      guard();
      // Auto Save may have completed midway through enumeration. Collect
      // the list and stamps together again before resetting the review.
      if (items.some(i => !i.doc.isDirty)) {
        record?.(stamps);
        if (revision !== state.revision) changed = true;
        continue;
      }
      if (state.review?.reset(stamps)) changed = true;
      if (items.some(i => !stamps.has(i.name))) throw new Error('An input is missing. Restore it or close the deleted document.');
      const batch = new SaveBatch(state,revision,items,stamps,saved,guard);
      if (!batch.unchanged()) {changed = true; continue;}
      if (items.length || changed) {
        const action = items.length ? 'Save and Continue' : 'Continue';
        const detail = [root, report(saved,items.map(i => i.name)),
          ...(changed ? [changes(state,stamps)] : []),
          'Standard VS Code saves can include edits made during a save, including formatting. ' +
          'If inputs change, further saves and execution will wait for confirmation.'].join('\n\n');
        chosen(await vscode.window.showWarningMessage(changed ? 'Project inputs changed. Review before continuing.' :
          'Save the selected project inputs?', {modal:true, detail}, action));
        interrupted = 0;
      }
      guard();
      if (!await batch.save(validate)) {changed = true; continue;}
      const current = await validate(true);
      await state.review?.settled();
      guard();
      if (state.revision !== revision || dirtyInputs(state).length) {changed = true; continue;}
      const latest = await listInputs(root,state);
      await state.review?.settled();
      guard();
      if (!sameInputs(stamps,latest)) {
        state.review?.compare(stamps,latest);
        changed = true;
        continue;
      }
      const inputs = await snapshot(root,latest,state);
      await state.review?.settled();
      guard();
      if (state.revision !== revision || dirtyInputs(state).length) {changed = true; continue;}
      if (state.review?.changed) {changed = true; continue;}
      if (!current()) continue;
      return {...inputs,current};
    } catch (e) {
      if (retryScan(state,e,++interrupted)) {changed = true; continue;}
      if (e instanceof Cancelled) throw e;
      throw new Error(String(e) + '\n' + report(saved,remaining(state)));
    }
  }
}
