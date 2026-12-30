import * as vscode from 'vscode';
import {documents, ProjectState} from './projectHistory';
import {listInputs, sameInputs, snapshot, type Inputs} from './projectContext';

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

function unchanged(state: ProjectState, revision: number, items: Item[]): boolean {
  if (state.revision !== revision) return false;
  return dirty(state).every(now => items.some(old =>
    old.name === now.name && old.doc === now.doc && old.version === now.version));
}

function report(saved: Set<string>, pending: Item[]): string {
  return 'Saved: ' + ([...saved].join(', ') || 'none') + '\nUnsaved: ' + (pending.map(i => i.name).join(', ') || 'none');
}

export async function prepareInputs(state: ProjectState, guard: () => void,
  validate: (saved: boolean) => Promise<void>, initialRevision: number): Promise<Inputs> {
  const saved = new Set<string>();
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
      guard();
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
      for (const item of items) {
        if (item.doc.isDirty) await validate(false);
        const current = await listInputs(root);
        guard();
        if (!unchanged(state,revision,items) || items.some(i => i.doc.isClosed || i.doc.version !== i.version)) {
          changed = true; continue confirm;
        }
        // Auto Save can finish for any approved document while a modal is open.
        for (const approved of items) {
          if (!approved.doc.isDirty && !saved.has(approved.name) && current.has(approved.name)) {
            stamps.set(approved.name, current.get(approved.name)!);
            saved.add(approved.name);
          }
        }
        if (!sameInputs(stamps,current)) {changed = true; continue confirm;}
        if (!item.doc.isDirty) {saved.add(item.name); continue;}
        // Do not yield between the last document checks and save().
        if (!await item.doc.save()) throw new Error('Save failed or was cancelled: ' + item.name);
        saved.add(item.name);
        guard();
        const after = await listInputs(root);
        if (!after.has(item.name)) throw new Error('The saved input disappeared: ' + item.name);
        stamps.set(item.name, after.get(item.name)!);
        if (!sameInputs(stamps,after) || !unchanged(state,revision,items) || item.doc.isDirty ||
            item.doc.isClosed || item.doc.version !== item.version) {
          changed = true; continue confirm;
        }
        stamps = after;
      }
      await validate(true);
      guard();
      if (state.revision !== revision || dirty(state).length) {changed = true; continue;}
      const latest = await listInputs(root);
      if (!sameInputs(stamps,latest)) {changed = true; continue;}
      const inputs = await snapshot(root, latest);
      guard();
      if (state.revision !== revision || dirty(state).length) {changed = true; continue;}
      return inputs;
    }
  } catch (e) {
    if (e instanceof Cancelled && !saved.size) throw e;
    throw new Error((e instanceof Cancelled ? 'Operation cancelled.' : String(e)) + '\n' + report(saved,dirty(state)));
  }
}
