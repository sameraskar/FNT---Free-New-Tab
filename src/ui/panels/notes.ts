import type { Note } from '../../types';
import { addNote, captureNoteUndo, deleteNote, restoreNoteUndo } from '../../data/ops';
import { el, formatRelative, icon, plural, showUndoToast } from '../dom';
import { panelRow, type PanelRendererCtx } from './shared';

export function renderNotesPanel(ctx: PanelRendererCtx): void {
  const { body } = ctx;
  const doc = ctx.getDoc();
  const notes = [...doc.notes].sort((a, b) => b.updatedAt - a.updatedAt);
  const list = el('div', { class: 'list', role: 'list' });
  const newBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'New note' });
  newBtn.addEventListener('click', async () => {
    let created: Note | null = null;
    body.dataset.notesOpening = '1';
    try {
      await ctx.mutate((d) => { created = addNote(d); });
      if (ctx.isActive?.() === false) return;
      if (created) openNoteInline(ctx, (created as Note).id);
    } catch {
      return;
    } finally {
      delete body.dataset.notesOpening;
    }
  });
  const toolbar = el(
    'div',
    { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px' },
    el('span', { class: 'muted', style: 'font-size:12px;color:var(--faint)', text: plural(notes.length, 'note') }),
    newBtn,
  );
  body.replaceChildren(toolbar, list);
  if (notes.length === 0) {
    list.append(el('p', { class: 'panel-empty', text: 'No notes yet.' }));
    return;
  }
  for (const note of notes) {
    list.append(
      panelRow(
        note.title || 'Untitled note',
        `${formatRelative(note.updatedAt)} · ${note.body.slice(0, 60) || 'Empty'}`,
        () => openNoteInline(ctx, note.id),
      ),
    );
  }
}

function openNoteInline(ctx: PanelRendererCtx, noteId: string): void {
  const note = ctx.getDoc().notes.find((n) => n.id === noteId);
  if (!note) {
    renderNotesPanel(ctx);
    return;
  }
  const { body } = ctx;
  const title = el('input', { class: 'input', value: note.title, 'aria-label': 'Note title', placeholder: 'Title' }) as HTMLInputElement;
  const area = el('textarea', { class: 'textarea note-inline-area', 'aria-label': 'Note body', placeholder: 'Write a note...' }) as HTMLTextAreaElement;
  area.value = note.body;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const savedLabel = el('span', { class: 'row-sub', text: 'Saved' });
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const flush = async () => {
    clearTimer();
    try {
      await ctx.mutate((d) => {
        const n = d.notes.find((x) => x.id === note.id);
        if (n) {
          n.title = title.value.trim() || 'Untitled note';
          n.body = area.value;
          n.updatedAt = Date.now();
        }
      });
      if (!disposed && savedLabel.isConnected) savedLabel.textContent = 'Saved just now';
    } catch {
      if (!disposed && savedLabel.isConnected) savedLabel.textContent = 'Could not save';
    }
  };
  const schedule = () => {
    if (disposed) return;
    savedLabel.textContent = 'Saving...';
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      if (!disposed && inlineEl.isConnected) void flush();
    }, 500);
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  title.addEventListener('input', schedule);
  area.addEventListener('input', schedule);

  ctx.onCleanup?.(() => {
    if (timer !== null) {
      void flush();
    }
    disposed = true;
    clearTimer();
  });

  const backBtn = el('button', {
    class: 'btn',
    type: 'button',
    onclick: async () => {
      if (timer) await flush();
      disposed = true;
      ctx.rerender();
    },
  }, icon('chevronLeft'), el('span', { text: 'Notes' }));

  const delBtn = el('button', {
    class: 'btn btn-danger',
    type: 'button',
    text: 'Delete note',
    onclick: async () => {
      clearTimer();
      const snap = captureNoteUndo(ctx.getDoc(), note.id);
      try {
        await ctx.mutate((d) => { deleteNote(d, note.id); });
      } catch {
        return;
      }
      disposed = true;
      if (snap) {
        showUndoToast('Note deleted', async () => {
          await ctx.mutate((d) => restoreNoteUndo(d, snap));
          ctx.rerender();
        });
      }
      ctx.rerender();
    },
  });

  const nav = el('div', { class: 'note-inline-nav' }, backBtn, savedLabel);
  const foot = el('div', { class: 'note-inline-foot' }, delBtn);
  const inlineEl = el('div', { class: 'note-inline' }, nav, title, area, foot);
  body.replaceChildren(inlineEl);
  area.focus();
}
