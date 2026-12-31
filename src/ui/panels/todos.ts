import type { Doc, Todo, TodoSortMode } from '../../types';
import { addTodo, captureTodoUndo, clearCompletedTodos, deleteTodo, openTodoCount, restoreTodoUndo } from '../../data/ops';
import { formatDueDateLabel, partitionTodos, reorderTodo } from '../../data/todos';
import { el, icon, showUndoToast } from '../dom';
import type { PanelRendererCtx } from './shared';

export function renderTodosPanel(ctx: PanelRendererCtx): void {
  const { body } = ctx;
  const input = el('input', { class: 'input', type: 'text', placeholder: 'What needs doing?', 'aria-label': 'New to-do' });
  const dueInput = el('input', { id: 'todo-new-due', class: 'input todo-date-input', type: 'date', 'aria-label': 'Due date' });
  const addBtn = el('button', { class: 'btn btn-primary', type: 'submit', text: 'Add' });
  const addForm = el('form', { class: 'todo-add' }, input, addBtn);
  const addMeta = el('div', { class: 'todo-add-meta' }, el('label', { class: 'todo-date-label', for: 'todo-new-due', text: 'Due' }), dueInput);

  const sortSelect = el('select', { class: 'select todo-sort-select', 'aria-label': 'Sort to-dos' },
    el('option', { value: 'manual', text: 'Manual order' }),
    el('option', { value: 'dueDate', text: 'Due date' }),
    el('option', { value: 'createdAt', text: 'Newest first' })) as HTMLSelectElement;
  sortSelect.value = ctx.getDoc().settings.todoSort ?? 'manual';

  const weekSelect = el('select', { class: 'select todo-week-select', 'aria-label': 'Week starts on' },
    el('option', { value: 'monday', text: 'Mon' }),
    el('option', { value: 'sunday', text: 'Sun' })) as HTMLSelectElement;
  weekSelect.value = ctx.getDoc().settings.weekStart ?? 'monday';

  const toolbar = el('div', { class: 'todo-toolbar' },
    el('label', { class: 'todo-toolbar-group' }, el('span', { class: 'todo-date-label', text: 'Week' }), weekSelect),
    el('label', { class: 'todo-toolbar-group' }, el('span', { class: 'todo-date-label', text: 'Sort' }), sortSelect));

  const list = el('div', { class: 'todo-list' });
  const footer = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-top:14px' });
  const bodyWrap = el('div', {}, addForm, addMeta, toolbar, list, footer);
  body.replaceChildren(bodyWrap);

  let draggedId: string | null = null;

  const commit = async (fn: (d: Doc) => void, msg?: string) => {
    await ctx.mutate(fn, msg);
    draw();
  };

  sortSelect.addEventListener('change', () => {
    const mode = sortSelect.value as TodoSortMode;
    void commit((d) => { d.settings.todoSort = mode; });
  });

  weekSelect.addEventListener('change', () => {
    const ws = weekSelect.value === 'sunday' ? 'sunday' : 'monday';
    void commit((d) => { d.settings.weekStart = ws; });
  });

  const draw = () => {
    const doc = ctx.getDoc();
    const sortMode: TodoSortMode = doc.settings.todoSort ?? 'manual';
    const weekStart = doc.settings.weekStart ?? 'monday';
    const collapsed = Boolean(doc.settings.todoCompletedCollapsed);
    sortSelect.value = sortMode;
    weekSelect.value = weekStart;

    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
      ? document.activeElement
      : null;
    const focusedRowId = focused?.closest<HTMLElement>('.todo-row')?.dataset.todoId ?? null;
    const focusedRole = focused?.classList.contains('cbx')
      ? 'cbx'
      : focused?.classList.contains('todo-date-inline')
        ? 'date'
        : focused?.classList.contains('todo-text')
          ? 'text'
          : focused?.classList.contains('todo-completed-toggle')
            ? 'toggle'
            : null;

    const { open: openItems, completed } = partitionTodos(doc.todos, sortMode);
    list.replaceChildren();

    if (doc.todos.length === 0) {
      list.append(el('p', { class: 'panel-empty', text: 'No to-dos yet.' }));
    }

    const bindReorder = (rowEl: HTMLElement, todo: Todo) => {
      if (sortMode !== 'manual' || todo.done) return;
      rowEl.draggable = true;
      rowEl.addEventListener('dragstart', (e) => {
        draggedId = todo.id;
        e.dataTransfer?.setData('text/plain', todo.id);
        rowEl.classList.add('dragging');
      });
      rowEl.addEventListener('dragend', () => {
        draggedId = null;
        rowEl.classList.remove('dragging');
      });
      rowEl.addEventListener('dragover', (e) => {
        if (!draggedId || draggedId === todo.id) return;
        e.preventDefault();
        rowEl.classList.add('drop-target');
      });
      rowEl.addEventListener('dragleave', () => rowEl.classList.remove('drop-target'));
      rowEl.addEventListener('drop', (e) => {
        e.preventDefault();
        rowEl.classList.remove('drop-target');
        if (!draggedId || draggedId === todo.id) return;
        const from = draggedId;
        draggedId = null;
        void commit((d) => reorderTodo(d, from, todo.id));
      });
    };

    for (const todo of openItems) {
      const r = todoRow(ctx, todo, weekStart, sortMode === 'manual', commit);
      bindReorder(r, todo);
      list.append(r);
    }

    if (completed.length > 0) {
      const toggleBtn = el('button', {
        class: 'todo-completed-toggle',
        type: 'button',
        'data-focus-key': 'todo-completed-toggle',
        'aria-expanded': String(!collapsed),
        text: `${collapsed ? 'Show' : 'Hide'} completed (${completed.length})`,
        onclick: () => void commit((d) => { d.settings.todoCompletedCollapsed = !collapsed; }),
      });
      list.append(toggleBtn);
      if (!collapsed) {
        for (const todo of completed) {
          list.append(todoRow(ctx, todo, weekStart, false, commit));
        }
      }
    }

    const open = openTodoCount(doc);
    footer.replaceChildren(
      el('span', { class: 'muted', style: 'font-size:12px;color:var(--faint)', text: `${open} open · ${doc.todos.length - open} done` }),
      el('button', {
        class: 'btn',
        type: 'button',
        text: 'Clear completed',
        disabled: doc.todos.every((t) => !t.done),
        onclick: () => void commit((d) => { clearCompletedTodos(d); }, 'Completed to-dos cleared'),
      }),
    );

    if (focusedRole === 'toggle') {
      list.querySelector<HTMLElement>('.todo-completed-toggle')?.focus({ preventScroll: true });
    } else if (focusedRowId && focusedRole) {
      const targetRow = [...list.querySelectorAll<HTMLElement>('.todo-row')].find((r) => r.dataset.todoId === focusedRowId);
      const cls = focusedRole === 'cbx' ? '.cbx' : focusedRole === 'date' ? '.todo-date-inline' : '.todo-text';
      const targetEl = targetRow?.querySelector<HTMLElement>(cls) ?? list.querySelector<HTMLElement>('.todo-completed-toggle') ?? input;
      targetEl?.focus({ preventScroll: true });
    }
  };

  addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!input.value.trim()) return;
    const due = dueInput.value || null;
    await commit((d) => { addTodo(d, input.value, due); });
    input.value = '';
    dueInput.value = '';
    input.focus();
  });
  draw();
}

function todoRow(
  ctx: PanelRendererCtx,
  todo: Todo,
  weekStart: 'monday' | 'sunday',
  showGrip: boolean,
  commit: (fn: (d: Doc) => void, msg?: string) => Promise<void>,
): HTMLElement {
  const grip = showGrip
    ? el('span', { class: 'todo-grip', 'aria-hidden': 'true', title: 'Drag to reorder' }, icon('grip'))
    : null;
  const cb = el('input', {
    class: 'cbx',
    type: 'checkbox',
    'aria-label': `Mark "${todo.text}" ${todo.done ? 'not done' : 'done'}`,
  });
  cb.checked = todo.done;
  cb.addEventListener('change', () => void commit((d) => {
    const t = d.todos.find((x) => x.id === todo.id);
    if (t) {
      t.done = cb.checked;
      t.updatedAt = Date.now();
    }
  }));

  const text = el('input', { class: 'todo-text', type: 'text', value: todo.text, title: todo.text, 'aria-label': 'To-do text' });
  const save = () => void commit((d) => {
    const t = d.todos.find((x) => x.id === todo.id);
    if (t) {
      t.text = text.value.trim() || t.text;
      t.updatedAt = Date.now();
    }
  });
  text.addEventListener('change', save);
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); });

  const dueInfo = formatDueDateLabel(todo, new Date(), weekStart);
  const badge = dueInfo.status !== 'none'
    ? el('span', {
        class: `todo-due todo-due-${dueInfo.status}`,
        text: dueInfo.status === 'overdue' ? `! ${dueInfo.label}` : dueInfo.label,
      })
    : null;

  const mainWrap = el('div', { class: 'todo-main' }, text, badge);

  const dateEdit = el('input', {
    class: 'todo-date-inline',
    type: 'date',
    value: todo.dueDate ?? '',
    'aria-label': `Due date for "${todo.text}"`,
  });
  dateEdit.addEventListener('change', () => void commit((d) => {
    const t = d.todos.find((x) => x.id === todo.id);
    if (t) {
      t.dueDate = dateEdit.value || null;
      t.updatedAt = Date.now();
    }
  }));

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

  return el(
    'div',
    { class: `todo-row${todo.done ? ' done' : ''}${dueInfo.status === 'overdue' ? ' is-overdue' : ''}`, 'data-todo-id': todo.id },
    grip,
    cb,
    mainWrap,
    el('div', { class: 'todo-actions' }, dateEdit, del),
  );
}
