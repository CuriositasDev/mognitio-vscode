import * as vscode from 'vscode';
import * as path from 'node:path';
import {lstatSync, realpathSync, statSync} from 'node:fs';
import {documents, ProjectState, verifiedSave} from './projectHistory';
import {inspectInputs, keyOf, listInputs, sameInputs, snapshot, stamp, type Inputs} from './projectContext';

export class Cancelled extends Error {}
export function chosen<T>(value: T | undefined): T {
  if (value === undefined) throw new Cancelled();
  return value;
}

function dirty(state: ProjectState) {
  return [...documents(state.project)].filter(([,doc]) => doc.isDirty)
    .map(([name,doc]) => ({name, doc, version: doc.version}));
}

type Item = ReturnType<typeof dirty>[number];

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
  const st = lstatSync(file, {bigint:true});
  if (item.doc.uri.scheme !== 'file' || !st.isFile() || stamp(st) !== expected ||
      realpathSync.native(file) !== path.join(state.project.root,item.name)) {
    throw new Error('The save destination changed. Review ' + item.name + ' before retrying.');
  }
}

async function accountSave(state: ProjectState, item: Item, expected: string): Promise<string | undefined> {
  let text: string | undefined;
  try {text = item.doc.getText();} catch {return;}
  if (typeof text !== 'string') return;
  return state.review ? state.review.account(item.name,item.doc.uri.fsPath,text,expected) :
    verifiedSave(item.doc.uri.fsPath,text,state.observeManifest);
}

function unchanged(state: ProjectState, revision: number, items: Item[]): boolean {
  if (state.revision !== revision || state.review?.changed) return false;
  return dirty(state).every(now => items.some(old =>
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
      let stamps = await listInputs(root);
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
      for (const item of items) {
        let inputs: Awaited<ReturnType<typeof inspectInputs>>;
        let valid: (() => boolean) | undefined;
        for (;;) {
          valid = item.doc.isDirty ? await validate(false) : undefined;
          inputs = await inspectInputs(root);
          await state.review?.settled();
          guard();
          if (!valid || valid()) break;
        }
        const current = inputs.stamps;
        if (!unchanged(state,revision,items) || items.some(i => i.doc.isClosed || i.doc.version !== i.version)) {
          changed = true; continue confirm;
        }
        // Auto Save can finish for any approved document while a modal is open.
        for (const approved of items) {
          if (!approved.doc.isDirty && !accounted.has(approved.name) && current.has(approved.name)) {
            const verified = await accountSave(state,approved,current.get(approved.name)!);
            await state.review?.settled();
            guard();
            if (!verified || verified !== current.get(approved.name) || !unchanged(state,revision,items) ||
                approved.doc.isDirty || approved.doc.isClosed || approved.doc.version !== approved.version) {
              changed = true; continue confirm;
            }
            stamps.set(approved.name,verified);
            accounted.add(approved.name);
            saved.add(approved.name);
          }
        }
        if (!unchanged(state,revision,items) || items.some(i => i.doc.isClosed || i.doc.version !== i.version)) {
          changed = true; continue confirm;
        }
        if ((state.review && !state.review.matches(current)) || !sameInputs(stamps,current)) {changed = true; continue confirm;}
        if (!item.doc.isDirty) {saved.add(item.name); continue;}
        guard();
        if (!valid?.()) {changed = true; continue confirm;}
        // Notification and save accounting can outlive the full validation.
        // Recheck CLI and output conditions, then keep the remaining checks
        // synchronous with the save request.
        for (;;) {
          valid = await validate(false);
          guard();
          if (inputs.current()) break;
          // An unrelated file can change a directory stamp. Re-enumerate
          // asynchronously, then renew the grant only for identical inputs.
          inputs = await inspectInputs(root);
          guard();
          if (!sameInputs(stamps,inputs.stamps)) {changed = true; continue confirm;}
        }
        if (!unchanged(state,revision,items) || items.some(i => i.doc.isClosed || i.doc.version !== i.version) ||
            (state.review && !state.review.matches(inputs.stamps))) {
          changed = true; continue confirm;
        }
        if (!item.doc.isDirty) {saved.add(item.name); continue;}
        checkSaveTarget(state,item,stamps.get(item.name)!);
        guard();
        if (!valid()) {changed = true; continue confirm;}
        if (!await item.doc.save()) throw new Error('Save failed or was cancelled: ' + item.name);
        saved.add(item.name);
        accounted.add(item.name);
        guard();
        const after = await listInputs(root);
        await state.review?.settled();
        guard();
        if (!after.has(item.name)) throw new Error('The saved input disappeared: ' + item.name);
        const verified = await accountSave(state,item,after.get(item.name)!);
        await state.review?.settled();
        guard();
        if (!verified || verified !== after.get(item.name)) {changed = true; continue confirm;}
        stamps.set(item.name,verified);
        if ((state.review && !state.review.matches(after)) || !sameInputs(stamps,after) || !unchanged(state,revision,items) || item.doc.isDirty ||
            item.doc.isClosed || item.doc.version !== item.version) {
          changed = true; continue confirm;
        }
        stamps = after;
      }
      const current = await validate(true);
      await state.review?.settled();
      guard();
      if (state.revision !== revision || dirty(state).length) {changed = true; continue;}
      const latest = await listInputs(root);
      await state.review?.settled();
      guard();
      if (!sameInputs(stamps,latest)) {changed = true; continue;}
      const inputs = await snapshot(root, latest, state.observeManifest);
      guard();
      if (state.revision !== revision || dirty(state).length) {changed = true; continue;}
      if (state.review?.changed) {changed = true; continue;}
      if (!current()) continue;
      return {...inputs,current};
    }
  } catch (e) {
    if (e instanceof Cancelled && !saved.size) throw e;
    throw new Error((e instanceof Cancelled ? 'Operation cancelled.' : String(e)) + '\n' + report(saved,dirty(state)));
  }
}
