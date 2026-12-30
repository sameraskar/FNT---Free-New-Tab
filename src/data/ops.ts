import type { Dial, Doc, Folder, Note, Todo, TombstoneKind } from '../types';
import { letterColor } from './defaults';
import { isValidDueDate } from './todos';

export const TOMBSTONE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const TOMBSTONE_MAX_COUNT = 500;

const uid = (): string =>
  typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `id-${Math.random().toString(36).slice(2)}`;

export function pruneTombstones(doc: Doc, now = Date.now()): void {
  if (!Array.isArray(doc.tombstones)) {
    doc.tombstones = [];
    return;
  }
  const cutoff = now - TOMBSTONE_MAX_AGE_MS;
  doc.tombstones = doc.tombstones
    .filter((t) => t.deletedAt >= cutoff)
    .sort((a, b) => b.deletedAt - a.deletedAt)
    .slice(0, TOMBSTONE_MAX_COUNT);
}

export function recordTombstone(doc: Doc, kind: TombstoneKind, id: string, now = Date.now()): void {
  if (!Array.isArray(doc.tombstones)) doc.tombstones = [];
  doc.tombstones = doc.tombstones.filter((t) => !(t.kind === kind && t.id === id));
  doc.tombstones.unshift({ id, kind, deletedAt: now });
  pruneTombstones(doc, now);
}

export function removeTombstone(doc: Doc, kind: TombstoneKind, id: string): void {
  if (!Array.isArray(doc.tombstones)) return;
  doc.tombstones = doc.tombstones.filter((t) => !(t.kind === kind && t.id === id));
}

export function normalizeUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const hasExplicitHttp = /^https?:\/\//i.test(trimmed);
  if (!hasExplicitHttp && /^[a-z][a-z0-9+.-]*:(?!\d+(?:\/|$))/i.test(trimmed)) return null;
  const withScheme = hasExplicitHttp ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;
    if (!hasExplicitHttp && !url.hostname.includes('.') && url.hostname !== 'localhost' && !url.hostname.startsWith('[')) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function titleFromUrl(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    const name = host.split('.')[0];
    return name.charAt(0).toUpperCase() + name.slice(1);
  } catch {
    return 'New dial';
  }
}

export function addDial(doc: Doc, url: string, title?: string): Dial {
  const clean = normalizeUrl(url);
  if (!clean) throw new Error('Enter a valid http(s) address.');
  const label = (title ?? '').trim() || titleFromUrl(clean);
  const now = Date.now();
  const dial: Dial = {
    id: uid(),
    title: label,
    url: clean,
    folderId: null,
    position: Math.max(-1, ...doc.dials.filter((d) => d.folderId === null).map((d) => d.position)) + 1,
    iconType: 'favicon',
    color: letterColor(label),
    createdAt: now,
    updatedAt: now,
  };
  doc.dials.push(dial);
  return dial;
}

export function addFolder(doc: Doc, title: string): Folder {
  const now = Date.now();
  const folder: Folder = {
    id: uid(),
    title: title.trim() || 'Folder',
    position: Math.max(-1, ...doc.folders.map((f) => f.position)) + 1,
    updatedAt: now,
  };
  doc.folders.push(folder);
  return folder;
}

export function renameFolder(doc: Doc, folderId: string, title: string): void {
  const folder = doc.folders.find((f) => f.id === folderId);
  const clean = title.trim();
  if (!folder || !clean) return;
  folder.title = clean;
  folder.updatedAt = Date.now();
}

export function dialsIn(doc: Doc, folderId: string | null): Dial[] {
  return doc.dials.filter((d) => d.folderId === folderId).sort((a, b) => a.position - b.position);
}

export function resequence(doc: Doc, folderId: string | null): void {
  dialsIn(doc, folderId).forEach((d, i) => {
    d.position = i;
  });
}

export function moveDial(doc: Doc, dialId: string, targetFolderId: string | null, beforeDialId: string | null): void {
  const dial = doc.dials.find((d) => d.id === dialId);
  if (!dial) return;
  const resolvedFolder = targetFolderId && doc.folders.some((f) => f.id === targetFolderId) ? targetFolderId : null;
  const now = Date.now();
  const from = dial.folderId;
  dial.folderId = resolvedFolder;
  dial.updatedAt = now;
  resequence(doc, from);
  const list = dialsIn(doc, resolvedFolder).filter((d) => d.id !== dialId);
  const index = beforeDialId ? list.findIndex((d) => d.id === beforeDialId) : -1;
  if (index >= 0) list.splice(index, 0, dial);
  else list.push(dial);
  list.forEach((d, i) => {
    if (d.position !== i) d.updatedAt = now;
    d.position = i;
  });
}

/** Move a root-level dial to a zero-based slot, then resequence every root dial. */
export function reorderRootDial(doc: Doc, dialId: string, index: number): void {
  if (!Number.isFinite(index)) return;
  const dial = doc.dials.find((d) => d.id === dialId);
  if (!dial) return;
  const now = Date.now();
  dial.folderId = null;
  dial.updatedAt = now;
  const list = dialsIn(doc, null).filter((d) => d.id !== dialId);
  const at = Math.max(0, Math.min(index, list.length));
  list.splice(at, 0, dial);
  list.forEach((d, i) => {
    if (d.position !== i) d.updatedAt = now;
    d.position = i;
  });
}

/** Move a folder to a zero-based slot and resequence the folders. */
export function reorderFolder(doc: Doc, folderId: string, index: number): void {
  if (!Number.isFinite(index)) return;
  const folder = doc.folders.find((f) => f.id === folderId);
  if (!folder) return;
  const now = Date.now();
  folder.updatedAt = now;
  const list = doc.folders.filter((f) => f.id !== folderId).sort((a, b) => a.position - b.position);
  const at = Math.max(0, Math.min(index, list.length));
  list.splice(at, 0, folder);
  list.forEach((f, i) => {
    if (f.position !== i) f.updatedAt = now;
    f.position = i;
  });
}

export function deleteDial(doc: Doc, dialId: string, now = Date.now()): void {
  const dial = doc.dials.find((d) => d.id === dialId);
  if (!dial) return;
  doc.dials = doc.dials.filter((d) => d.id !== dialId);
  recordTombstone(doc, 'dial', dialId, now);
  resequence(doc, dial.folderId);
}

export function deleteFolder(doc: Doc, folderId: string, keepDials: boolean, now = Date.now()): void {
  const folder = doc.folders.find((f) => f.id === folderId);
  const inside = dialsIn(doc, folderId);
  if (keepDials) {
    const start = Math.max(-1, ...dialsIn(doc, null).map((d) => d.position)) + 1;
    inside.forEach((d, i) => {
      d.folderId = null;
      d.position = start + i;
      d.updatedAt = now;
    });
  } else {
    const ids = new Set(inside.map((d) => d.id));
    for (const id of ids) recordTombstone(doc, 'dial', id, now);
    doc.dials = doc.dials.filter((d) => !ids.has(d.id));
  }
  if (folder) {
    doc.folders = doc.folders.filter((f) => f.id !== folderId);
    recordTombstone(doc, 'folder', folderId, now);
  }
  resequence(doc, null);
}

export function addTodo(doc: Doc, text: string, dueDate?: string | null): Todo | null {
  const clean = text.trim();
  if (!clean) return null;
  const now = Date.now();
  const todo: Todo = {
    id: uid(),
    text: clean,
    done: false,
    position: doc.todos.length,
    createdAt: now,
    updatedAt: now,
    dueDate: isValidDueDate(dueDate) ? dueDate : null,
  };
  doc.todos.push(todo);
  return todo;
}

export function deleteTodo(doc: Doc, todoId: string, now = Date.now()): void {
  const exists = doc.todos.some((t) => t.id === todoId);
  if (!exists) return;
  doc.todos = doc.todos.filter((t) => t.id !== todoId);
  doc.todos.forEach((t, i) => {
    t.position = i;
  });
  recordTombstone(doc, 'todo', todoId, now);
}

/** Remove all completed to-dos, recording deletion tombstones for sync propagation. */
export function clearCompletedTodos(doc: Doc, now = Date.now()): number {
  const done = doc.todos.filter((t) => t.done);
  if (done.length === 0) return 0;
  for (const t of done) {
    recordTombstone(doc, 'todo', t.id, now);
  }
  doc.todos = doc.todos.filter((t) => !t.done);
  doc.todos.forEach((t, i) => {
    t.position = i;
  });
  return done.length;
}

export function addNote(doc: Doc): Note {
  const note: Note = { id: uid(), title: 'Untitled note', body: '', updatedAt: Date.now() };
  doc.notes.unshift(note);
  return note;
}

export function deleteNote(doc: Doc, noteId: string, now = Date.now()): void {
  const exists = doc.notes.some((n) => n.id === noteId);
  if (!exists) return;
  doc.notes = doc.notes.filter((n) => n.id !== noteId);
  recordTombstone(doc, 'note', noteId, now);
}

export function openTodoCount(doc: Doc): number {
  return doc.todos.filter((t) => !t.done).length;
}

/* Undo capture and restore helpers for all four entity types. */

export interface DialUndoSnapshot {
  dial: Dial;
}

export function captureDialUndo(doc: Doc, dialId: string): DialUndoSnapshot | null {
  const dial = doc.dials.find((d) => d.id === dialId);
  return dial ? { dial: structuredClone(dial) } : null;
}

function maxTombstoneDeletedAt(doc: Doc, kind: TombstoneKind, id: string): number {
  let max = 0;
  for (const t of doc.tombstones) {
    if (t.kind === kind && t.id === id && t.deletedAt > max) max = t.deletedAt;
  }
  return max;
}

export function restoreDialUndo(doc: Doc, snapshot: DialUndoSnapshot): void {
  if (doc.dials.some((d) => d.id === snapshot.dial.id)) return;
  const restored = structuredClone(snapshot.dial);
  const tombTs = maxTombstoneDeletedAt(doc, 'dial', restored.id);
  restored.updatedAt = Math.max(Date.now(), restored.updatedAt + 1, tombTs + 1);
  const folderExists = restored.folderId === null || doc.folders.some((f) => f.id === restored.folderId);
  if (!folderExists) restored.folderId = null;
  const siblings = dialsIn(doc, restored.folderId);
  const at = Math.max(0, Math.min(restored.position, siblings.length));
  siblings.splice(at, 0, restored);
  siblings.forEach((d, i) => {
    d.position = i;
  });
  doc.dials.push(restored);
  removeTombstone(doc, 'dial', restored.id);
}

export interface FolderUndoSnapshot {
  folder: Folder;
  children: Array<{ id: string; position: number; updatedAt: number; fullDial?: Dial }>;
  keptDials: boolean;
}

export function captureFolderUndo(doc: Doc, folderId: string, keptDials: boolean): FolderUndoSnapshot | null {
  const folder = doc.folders.find((f) => f.id === folderId);
  if (!folder) return null;
  const children = dialsIn(doc, folderId).map((d) => ({
    id: d.id,
    position: d.position,
    updatedAt: d.updatedAt,
    ...(keptDials ? {} : { fullDial: structuredClone(d) }),
  }));
  return { folder: structuredClone(folder), children, keptDials };
}

export function restoreFolderUndo(doc: Doc, snapshot: FolderUndoSnapshot): void {
  if (doc.folders.some((f) => f.id === snapshot.folder.id)) return;
  const now = Date.now();
  const restored = structuredClone(snapshot.folder);
  const folderTombTs = maxTombstoneDeletedAt(doc, 'folder', restored.id);
  restored.updatedAt = Math.max(now, restored.updatedAt + 1, folderTombTs + 1);
  const sorted = [...doc.folders].sort((a, b) => a.position - b.position);
  const at = Math.max(0, Math.min(restored.position, sorted.length));
  sorted.splice(at, 0, restored);
  sorted.forEach((f, i) => {
    f.position = i;
  });
  doc.folders.push(restored);
  removeTombstone(doc, 'folder', restored.id);

  for (const child of snapshot.children) {
    if (snapshot.keptDials) {
      const existing = doc.dials.find((d) => d.id === child.id);
      if (existing) {
        existing.folderId = restored.id;
        existing.position = child.position;
        existing.updatedAt = Math.max(now, existing.updatedAt + 1, child.updatedAt + 1);
      }
    } else if (child.fullDial && !doc.dials.some((d) => d.id === child.id)) {
      const restoredChild = structuredClone(child.fullDial);
      const childTombTs = maxTombstoneDeletedAt(doc, 'dial', restoredChild.id);
      restoredChild.updatedAt = Math.max(now, restoredChild.updatedAt + 1, childTombTs + 1);
      doc.dials.push(restoredChild);
      removeTombstone(doc, 'dial', child.id);
    }
  }
  resequence(doc, restored.id);
  resequence(doc, null);
}

export interface TodoUndoSnapshot {
  todo: Todo;
  index: number;
}

export function captureTodoUndo(doc: Doc, todoId: string): TodoUndoSnapshot | null {
  const index = doc.todos.findIndex((t) => t.id === todoId);
  if (index < 0) return null;
  return { todo: structuredClone(doc.todos[index]), index };
}

export function restoreTodoUndo(doc: Doc, snapshot: TodoUndoSnapshot): void {
  if (doc.todos.some((t) => t.id === snapshot.todo.id)) return;
  const restored = structuredClone(snapshot.todo);
  const tombTs = maxTombstoneDeletedAt(doc, 'todo', restored.id);
  restored.updatedAt = Math.max(Date.now(), restored.updatedAt + 1, tombTs + 1);
  const at = Math.max(0, Math.min(snapshot.index, doc.todos.length));
  doc.todos.splice(at, 0, restored);
  doc.todos.forEach((t, i) => {
    t.position = i;
  });
  removeTombstone(doc, 'todo', restored.id);
}

export interface NoteUndoSnapshot {
  note: Note;
  index: number;
}

export function captureNoteUndo(doc: Doc, noteId: string): NoteUndoSnapshot | null {
  const index = doc.notes.findIndex((n) => n.id === noteId);
  if (index < 0) return null;
  return { note: structuredClone(doc.notes[index]), index };
}

export function restoreNoteUndo(doc: Doc, snapshot: NoteUndoSnapshot): void {
  if (doc.notes.some((n) => n.id === snapshot.note.id)) return;
  const restored = structuredClone(snapshot.note);
  const tombTs = maxTombstoneDeletedAt(doc, 'note', restored.id);
  restored.updatedAt = Math.max(Date.now(), restored.updatedAt + 1, tombTs + 1);
  const at = Math.max(0, Math.min(snapshot.index, doc.notes.length));
  doc.notes.splice(at, 0, restored);
  removeTombstone(doc, 'note', restored.id);
}
