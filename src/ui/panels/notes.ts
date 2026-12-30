import type { Note } from '../../types';
import { addNote, captureNoteUndo, deleteNote, restoreNoteUndo } from '../../data/ops';
import { el, formatRelative, openDialog, showUndoToast } from '../dom';
import { panelRow, type PanelRendererCtx } from './shared';

export function renderNotesPanel(ctx: PanelRendererCtx): void {
  const { body } = ctx;
  const doc = ctx.getDoc();
  const notes = [...doc.notes].sort((a, b) => b.updatedAt - a.updatedAt);
  const list = el('div', { class: 'list', role: 'list' });
  const newBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'New note' });
  newBtn.addEventListener('click', async () => {
    let created: Note | null = null;
    await ctx.mutate((d) => { created = addNote(d); });
    if (created) openNote(ctx, (created as Note).id);
  });
  const toolbar = el(
    'div',
    { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px' },
    el('span', { class: 'muted', style: 'font-size:12px;color:var(--faint)', text: `${notes.length} note${notes.length === 1 ? '' : 's'}` }),
    newBtn,
  );
  body.replaceChildren(toolbar, list);
  if (notes.length === 0) {
    list.append(el('p', { class: 'panel-empty', text: 'No notes yet. Notes save automatically as you type.' }));
    return;
  }
  for (const note of notes) {
    list.append(panelRow(note.title || 'Untitled note', `${formatRelative(note.updatedAt)} · ${note.body.slice(0, 60) || 'empty'}`, () => openNote(ctx, note.id)));
  }
}

function openNote(ctx: PanelRendererCtx, noteId: string): void {
  const note = ctx.getDoc().notes.find((n) => n.id === noteId);
  if (!note) return;
  const title = el('input', { class: 'input', value: note.title, 'aria-label': 'Note title' });
  const area = el('textarea', { class: 'textarea', 'aria-label': 'Note body', placeholder: 'Write something. Changes save automatically.' });
  area.value = note.body;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const savedLabel = el('span', { class: 'row-sub', text: 'Saved' });
  const flush = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    await ctx.mutate((d) => {
      const n = d.notes.find((x) => x.id === note.id);
      if (n) {
        n.title = title.value.trim() || 'Untitled note';
        n.body = area.value;
        n.updatedAt = Date.now();
      }
    });
    savedLabel.textContent = 'Saved just now';
  };
  const schedule = () => {
    savedLabel.textContent = 'Saving...';
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void flush(), 500);
  };
  title.addEventListener('input', schedule);
  area.addEventListener('input', schedule);

  let closed = false;
  const dialog = openDialog({
    title: 'Note',
    wide: true,
    body: el('div', { class: 'field' }, title, area,
      el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-top:6px' }, savedLabel,
        el('button', {
          class: 'btn btn-danger',
          type: 'button',
          text: 'Delete note',
          onclick: async () => {
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            const snap = captureNoteUndo(ctx.getDoc(), note.id);
            await ctx.mutate((d) => { deleteNote(d, note.id); });
            if (snap) {
              showUndoToast('Note deleted', async () => {
                await ctx.mutate((d) => restoreNoteUndo(d, snap));
                ctx.rerender();
              });
            }
            closed = true;
            dialog.close();
            ctx.rerender();
          },
        }))),
    actions: [{
      label: 'Done',
      kind: 'primary',
      onClick: async () => {
        await flush();
        closed = true;
        ctx.rerender();
      },
    }],
    onClose: () => {
      if (!closed) {
        closed = true;
        if (timer) {
          void flush().then(() => ctx.rerender(), () => undefined);
        } else {
          ctx.rerender();
        }
      }
    },
  });
}
