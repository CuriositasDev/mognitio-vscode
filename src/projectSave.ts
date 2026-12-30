import * as vscode from 'vscode';
import {realpathSync, statSync} from 'node:fs';
import {documents, ProjectState, verifiedSave} from './projectHistory';
import {inspectInputs, keyOf, listInputs, matchesInput, sameInputs, snapshot, type Inputs} from './projectContext';

export class Cancelled extends Error {}
export function chosen<T>(value: T | undefined): T {
  if (value === undefined) throw new Cancelled();
  return value;
}

function dirty(state: ProjectState, reporting = false) {
  const current = documents(state.project);
  const items = [...current].filter(([,doc]) => doc.isDirty)
    .map(([name,doc]) => ({name,doc,version:doc.version}));
  if (state.review) {
    for (const {name,doc} of items) state.review.track(name,doc);
    for (const [doc,name] of state.review.drafts) {
      if (!doc.isDirty || doc.isClosed || current.get(name) === doc) continue;
      if (!reporting) throw new Error('The save destination changed. Review ' + name + ' before retrying.');
      items.push({name,doc,version:doc.version});
    }
  }
  return items;
}

type Item = ReturnType<typeof dirty>[number];
const maxSaveChecks = 4;

// VS Code saves via the original URI, which may go through a workspace alias.
// Do the final path checks in the same extension-host turn as the request.
export function checkLocation(state: ProjectState): void {
  const {project} = state;
  try {
    if (realpathSync.native(project.folder) === project.root &&
        keyOf(statSync(project.folder, {bigint:true})) === project.key) return;
  } catch { /* An inaccessible root also breaks continuity. */ }
  if (state.lostRoot) state.lostRoot(project);
  else state.history.forget();
  throw new Error('The selected project changed. Select the project again.');
}

function checkSaveTarget(state: ProjectState, item: Item, expected: string): void {
  checkLocation(state);
  const file = item.doc.uri.fsPath;
  if (item.doc.uri.scheme !== 'file' || !matchesInput(state.project.root,item.name,file,expected,state.manifestUnavailable)) {
    throw new Error('The save destination changed. Review ' + item.name + ' before retrying.');
  }
}

async function accountSave(state: ProjectState, item: Item, expected: string): Promise<string | undefined> {
  let text: string | undefined;
  try {text = item.doc.getText();} catch {return;}
  if (typeof text !== 'string') return;
  return state.review ? state.review.account(item.name,item.doc.uri.fsPath,text,expected) :
    verifiedSave(item.doc.uri.fsPath,text,state,item.name);
}

function unchanged(state: ProjectState, revision: number, items: Item[]): boolean {
  const current = dirty(state);
  if (state.revision !== revision || state.review?.changed) return false;
  return current.every(now => items.some(old =>
    old.name === now.name && old.doc === now.doc && old.version === now.version));
}

function report(saved: Set<string>, pending: Item[]): string {
  return 'Saved: ' + ([...saved].join(', ') || 'none') + '\nUnsaved: ' + (pending.map(i => i.name).join(', ') || 'none');
}

export async function prepareInputs(state: ProjectState, guard: () => void,
  validate: (saved: boolean) => Promise<() => boolean>, initialRevision: number,
  saved = new Set<string>()): Promise<Inputs & {current: () => boolean}> {
  const root = state.project.root;
  let changed = initialRevision !== state.revision;
  try {
    // A new pass always discards the preceding approval, even when an editor
    // participant saved the new revision and no documents remain dirty.
    confirm: for (;;) {
      guard();
      const revision = state.revision;
      const items = dirty(state);
      const stamps = await listInputs(root,state.manifestUnavailable);
      await state.review?.settled();
      guard();
      // Auto Save may have completed midway through enumeration. Collect
      // the list and stamps together again before resetting the review.
      if (items.some(i => !i.doc.isDirty)) {
        if (revision !== state.revision) changed = true;
        continue;
      }
      if (state.review?.reset(stamps)) changed = true;
      if (items.some(i => !stamps.has(i.name))) throw new Error('An input is missing. Restore it or close the deleted document.');
      if (!unchanged(state, revision, items)) {changed = true; continue;}
      if (items.length || changed) {
        const action = items.length ? 'Save and Continue' : 'Continue';
        const detail = [root, report(saved,items),
          'Standard VS Code saves can include edits made during a save, including formatting. ' +
          'If inputs change, further saves and execution will wait for confirmation.'].join('\n\n');
        chosen(await vscode.window.showWarningMessage(changed ? 'Project inputs changed. Review before continuing.' :
          'Save the selected project inputs?', {modal:true, detail}, action));
      }
      guard();
      // Save notifications span the operation, but stamps belong to this approval only.
      const accounted = new Set<string>();
      const stillApproved = () => unchanged(state,revision,items) &&
        items.every(i => !i.doc.isClosed && i.doc.version === i.version);
      // Any approved editor may have finished saving while we awaited
      // validation or another save. Account for each exact write once.
      const accountClean = async (current: Map<string,string>) => {
        for (const approved of items) {
          if (approved.doc.isDirty || accounted.has(approved.name)) continue;
          if (approved.doc.isClosed || approved.doc.version !== approved.version) return false;
          const expected = current.get(approved.name);
          if (!expected || await accountSave(state,approved,expected) !== expected) return false;
          await state.review?.settled();
          guard();
          if (approved.doc.isDirty) return false;
          stamps.set(approved.name,expected);
          accounted.add(approved.name);
          saved.add(approved.name);
        }
        return stillApproved() && (!state.review || state.review.matches(current)) && sameInputs(stamps,current);
      };
      nextItem: for (const item of items) {
        // Keep the last checks synchronous with the save. Retry metadata
        // churn only a few times, even when unrelated writes never settle.
        for (let attempt = 0; ; attempt++) {
          guard();
          if (attempt >= maxSaveChecks) throw new Error('Project files keep changing. Wait for writes to finish and retry.');
          const valid = item.doc.isDirty ? await validate(false) : undefined;
          const inputs = await inspectInputs(root,state.manifestUnavailable);
          const current = inputs.stamps;
          await state.review?.settled();
          guard();
          if (valid && !valid()) continue;
          if (!await accountClean(current)) {changed = true; continue confirm;}
          if (!item.doc.isDirty) continue nextItem;
          if (!valid?.()) continue;
          const grant = await validate(false);
          guard();
          if (!inputs.current() || items.some(i => !i.doc.isDirty && !accounted.has(i.name))) continue;
          if (!stillApproved() || (state.review && !state.review.matches(current))) {changed = true; continue confirm;}
          checkSaveTarget(state,item,stamps.get(item.name)!);
          guard();
          if (grant()) break;
        }
        if (!await item.doc.save()) throw new Error('Save failed or was cancelled: ' + item.name);
        saved.add(item.name);
        guard();
        const after = await listInputs(root,state.manifestUnavailable);
        await state.review?.settled();
        guard();
        if (!after.has(item.name)) throw new Error('The saved input disappeared: ' + item.name);
        if (!await accountClean(after) || item.doc.isDirty) {changed = true; continue confirm;}
      }
      const current = await validate(true);
      await state.review?.settled();
      guard();
      if (state.revision !== revision || dirty(state).length) {changed = true; continue;}
      const latest = await listInputs(root,state.manifestUnavailable);
      await state.review?.settled();
      guard();
      if (!sameInputs(stamps,latest)) {changed = true; continue;}
      const inputs = await snapshot(root,latest,state);
      guard();
      if (state.revision !== revision || dirty(state).length) {changed = true; continue;}
      if (state.review?.changed) {changed = true; continue;}
      if (!current()) continue;
      return {...inputs,current};
    }
  } catch (e) {
    if (e instanceof Cancelled && !saved.size) throw e;
    throw new Error((e instanceof Cancelled ? 'Operation cancelled.' : String(e)) + '\n' + report(saved,dirty(state,true)));
  }
}
