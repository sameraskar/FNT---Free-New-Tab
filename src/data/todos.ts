import type { Doc, Todo, TodoSortMode, WeekStart } from '../types';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDueDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function todayIso(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export type DueStatus = 'overdue' | 'today' | 'upcoming' | 'none';

export function classifyDueDate(todo: Pick<Todo, 'dueDate' | 'done'>, now: Date = new Date()): DueStatus {
  if (!isValidDueDate(todo.dueDate)) return 'none';
  if (todo.done) return 'upcoming';
  const today = todayIso(now);
  if (todo.dueDate < today) return 'overdue';
  if (todo.dueDate === today) return 'today';
  return 'upcoming';
}

function localMidnight(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/**
 * Checks whether an ISO date falls in the same calendar week as `now`,
 * respecting the configured week-start day (`monday` or `sunday`).
 */
export function isInCurrentWeek(dueDate: string, now: Date = new Date(), weekStart: WeekStart = 'monday'): boolean {
  if (!isValidDueDate(dueDate)) return false;
  const [y, m, d] = dueDate.split('-').map(Number);
  const target = new Date(y, m - 1, d);
  const today = localMidnight(now);
  const day = today.getDay(); // 0=Sun..6=Sat
  const offset = weekStart === 'monday' ? (day + 6) % 7 : day;
  const start = new Date(today);
  start.setDate(today.getDate() - offset);
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return target >= start && target <= end;
}

/**
 * Always returns explicit text for overdue and today states so urgency is
 * never communicated by colour alone.
 */
export function formatDueDateLabel(
  todo: Pick<Todo, 'dueDate' | 'done'>,
  now: Date = new Date(),
  weekStart: WeekStart = 'monday',
): { status: DueStatus; label: string } {
  const status = classifyDueDate(todo, now);
  if (status === 'none' || !todo.dueDate) return { status: 'none', label: '' };
  if (status === 'overdue') return { status: 'overdue', label: `Overdue: ${todo.dueDate}` };
  if (status === 'today') return { status: 'today', label: `Due today (${todo.dueDate})` };
  if (isInCurrentWeek(todo.dueDate, now, weekStart)) {
    return { status: 'upcoming', label: `This week: ${todo.dueDate}` };
  }
  return { status: 'upcoming', label: todo.dueDate };
}

export function sortTodos(todos: ReadonlyArray<Todo>, mode: TodoSortMode = 'manual'): Todo[] {
  const list = [...todos];
  if (mode === 'dueDate') {
    list.sort((a, b) => {
      const ad = isValidDueDate(a.dueDate) ? a.dueDate : '9999-12-31';
      const bd = isValidDueDate(b.dueDate) ? b.dueDate : '9999-12-31';
      if (ad !== bd) return ad.localeCompare(bd);
      return a.position - b.position;
    });
    return list;
  }
  if (mode === 'createdAt') {
    list.sort((a, b) => b.createdAt - a.createdAt || a.position - b.position);
    return list;
  }
  list.sort((a, b) => a.position - b.position);
  return list;
}

export function partitionTodos(
  todos: ReadonlyArray<Todo>,
  mode: TodoSortMode = 'manual',
): { open: Todo[]; completed: Todo[] } {
  const sorted = sortTodos(todos, mode);
  return {
    open: sorted.filter((t) => !t.done),
    completed: sorted.filter((t) => t.done),
  };
}

export function reorderTodo(doc: Doc, draggedId: string, targetId: string): void {
  if (draggedId === targetId) return;
  const list = [...doc.todos].sort((a, b) => a.position - b.position);
  const fromIdx = list.findIndex((t) => t.id === draggedId);
  const toIdx = list.findIndex((t) => t.id === targetId);
  if (fromIdx < 0 || toIdx < 0) return;
  const [moved] = list.splice(fromIdx, 1);
  list.splice(toIdx, 0, moved);
  const now = Date.now();
  list.forEach((t, i) => {
    if (t.position !== i) t.updatedAt = now;
    t.position = i;
  });
  moved.updatedAt = now;
  doc.todos = list;
}
