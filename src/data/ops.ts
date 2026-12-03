import type { Dial, Doc, Folder, Note, Todo } from '../types';
import { letterColor } from './defaults';

const uid = (): string =>
  typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `id-${Math.random().toString(36).slice(2)}`;

export function normalizeUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (!url.hostname.includes('.')) return null;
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
  const dial: Dial = {
    id: uid(),
    title: label,
    url: clean,
    folderId: null,
    position: Math.max(-1, ...doc.dials.filter((d) => d.folderId === null).map((d) => d.position)) + 1,
    iconType: 'favicon',
    color: letterColor(label),
    createdAt: Date.now(),
  };
  doc.dials.push(dial);
  return dial;
}

export function addFolder(doc: Doc, title: string): Folder {
  const folder: Folder = {
    id: uid(),
    title: title.trim() || 'Folder',
    position: Math.max(-1, ...doc.folders.map((f) => f.position)) + 1,
  };
  doc.folders.push(folder);
  return folder;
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
  const from = dial.folderId;
  dial.folderId = targetFolderId;
  resequence(doc, from);
  const list = dialsIn(doc, targetFolderId).filter((d) => d.id !== dialId);
  const index = beforeDialId ? list.findIndex((d) => d.id === beforeDialId) : -1;
  if (index >= 0) list.splice(index, 0, dial);
  else list.push(dial);
  list.forEach((d, i) => {
    d.position = i;
  });
}

/** Move a root-level dial to a zero-based slot, then resequence every root dial. */
export function reorderRootDial(doc: Doc, dialId: string, index: number): void {
  const dial = doc.dials.find((d) => d.id === dialId);
  if (!dial) return;
  dial.folderId = null;
  const list = dialsIn(doc, null).filter((d) => d.id !== dialId);
  const at = Math.max(0, Math.min(index, list.length));
  list.splice(at, 0, dial);
  list.forEach((d, i) => {
    d.position = i;
  });
}

/** Move a folder to a zero-based slot and resequence the folders. */
export function reorderFolder(doc: Doc, folderId: string, index: number): void {
  const folder = doc.folders.find((f) => f.id === folderId);
  if (!folder) return;
  const list = doc.folders.filter((f) => f.id !== folderId).sort((a, b) => a.position - b.position);
  const at = Math.max(0, Math.min(index, list.length));
  list.splice(at, 0, folder);
  list.forEach((f, i) => {
    f.position = i;
  });
}

export function deleteDial(doc: Doc, dialId: string): void {
  const dial = doc.dials.find((d) => d.id === dialId);
  if (!dial) return;
  doc.dials = doc.dials.filter((d) => d.id !== dialId);
  resequence(doc, dial.folderId);
}

export function deleteFolder(doc: Doc, folderId: string, keepDials: boolean): void {
  const inside = dialsIn(doc, folderId);
  if (keepDials) {
    const start = Math.max(-1, ...dialsIn(doc, null).map((d) => d.position)) + 1;
    inside.forEach((d, i) => {
      d.folderId = null;
      d.position = start + i;
    });
  } else {
    const ids = new Set(inside.map((d) => d.id));
    doc.dials = doc.dials.filter((d) => !ids.has(d.id));
  }
  doc.folders = doc.folders.filter((f) => f.id !== folderId);
  resequence(doc, null);
}

export function moveFolder(doc: Doc, folderId: string, beforeFolderId: string | null): void {
  const list = doc.folders.sort((a, b) => a.position - b.position).filter((f) => f.id !== folderId);
  const folder = doc.folders.find((f) => f.id === folderId);
  if (!folder) return;
  const index = beforeFolderId ? list.findIndex((f) => f.id === beforeFolderId) : -1;
  if (index >= 0) list.splice(index, 0, folder);
  else list.push(folder);
  list.forEach((f, i) => {
    f.position = i;
  });
}

export function addTodo(doc: Doc, text: string): Todo | null {
  const clean = text.trim();
  if (!clean) return null;
  const todo: Todo = {
    id: uid(),
    text: clean,
    done: false,
    position: doc.todos.length,
    createdAt: Date.now(),
  };
  doc.todos.push(todo);
  return todo;
}

export function addNote(doc: Doc): Note {
  const note: Note = { id: uid(), title: 'Untitled note', body: '', updatedAt: Date.now() };
  doc.notes.unshift(note);
  return note;
}

export function openTodoCount(doc: Doc): number {
  return doc.todos.filter((t) => !t.done).length;
}

export function sortNotes(notes: Note[]): Note[] {
  return [...notes].sort((a, b) => b.updatedAt - a.updatedAt);
}
