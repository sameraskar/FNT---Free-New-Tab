import type { Doc, Todo } from '../../types';
import { addTodo, captureTodoUndo, deleteTodo, openTodoCount, restoreTodoUndo } from '../../data/ops';
import { el, icon, showUndoToast } from '../dom';
import type { PanelRendererCtx } from './shared';

export function renderTodosPanel(ctx: PanelRendererCtx): void {
  const { body } = ctx;
  const input = el('input', { class: 'input', type: 'text', placeholder: 'What needs doing?', 'aria-label': 'New to-do' });
  const addBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Add' });
  const addForm = el('form', { class: 'todo-add' }, input, addBtn);
  const list = el('div', {});
  const footer = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-top:14px' });
  const bodyWrap = el('div', {}, addForm, list, footer);
  body.replaceChildren(bodyWrap);

  const commit = async (fn: (d: Doc) => void, msg?: string) => {
    await ctx.mutate(fn, msg);
    draw();
  };

  const draw = () => {
    const todos = [...ctx.getDoc().todos].sort((a, b) => a.position - b.position);
    list.replaceChildren();
    if (todos.length === 0) {
      list.append(el('p', { class: 'panel-empty', text: 'No to-dos yet. Add one above; the count shows on the rail badge.' }));
    }
    for (const todo of todos) list.append(todoRow(ctx, todo, commit));
    const open = openTodoCount(ctx.getDoc());
    footer.replaceChildren(
      el('span', { class: 'muted', style: 'font-size:12px;color:var(--faint)', text: `${open} open · ${todos.length - open} done` }),
      el('button', {
        class: 'btn',
        type: 'button',
        text: 'Clear completed',
        disabled: todos.every((t) => !t.done),
        onclick: () => void commit((d) => { d.todos = d.todos.filter((t) => !t.done); }, 'Completed to-dos cleared'),
      }),
    );
  };

  addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!input.value.trim()) return;
    await commit((d) => { addTodo(d, input.value); });
    input.value = '';
    input.focus();
  });
  draw();
}

function todoRow(
  ctx: PanelRendererCtx,
  todo: Todo,
  commit: (fn: (d: Doc) => void, msg?: string) => Promise<void>,
): HTMLElement {
  const cb = el('input', { class: 'cbx', type: 'checkbox', 'aria-label': `Mark "${todo.text}" ${todo.done ? 'not done' : 'done'}` });
  cb.checked = todo.done;
  cb.addEventListener('change', () => void commit((d) => {
    const t = d.todos.find((x) => x.id === todo.id);
    if (t) {
      t.done = cb.checked;
      t.updatedAt = Date.now();
    }
  }));
  const text = el('input', { class: 'todo-text', type: 'text', value: todo.text, 'aria-label': 'To-do text' });
  const save = () => void commit((d) => {
    const t = d.todos.find((x) => x.id === todo.id);
    if (t) {
      t.text = text.value.trim() || t.text;
      t.updatedAt = Date.now();
    }
  });
  text.addEventListener('change', save);
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); });
  const del = el('button', {
    class: 'mini-btn',
    type: 'button',
    'aria-label': `Delete "${todo.text}"`,
    onclick: () => {
      const snap = captureTodoUndo(ctx.getDoc(), todo.id);
      void commit((d) => { deleteTodo(d, todo.id); }).then(() => {
        if (snap) showUndoToast('To-do deleted', () => commit((d) => restoreTodoUndo(d, snap)));
      }, () => undefined);
    },
  }, icon('trash'));
  return el('div', { class: `todo-row${todo.done ? ' done' : ''}` }, cb, text, el('div', { class: 'todo-actions' }, del));
}
