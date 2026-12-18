export interface CellRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function groupRows(cells: CellRect[]): number[][] {
  const rows: number[][] = [];
  let rowTop = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const height = Math.max(1, cell.bottom - cell.top);
    if (rows.length === 0 || Math.abs(cell.top - rowTop) > height / 2) {
      rows.push([i]);
      rowTop = cell.top;
    } else {
      rows[rows.length - 1].push(i);
    }
  }
  return rows;
}

/**
 * Insertion slot for a pointer position against cached, visual-order cell rects.
 * Rows are found vertically (nearest row centre), the slot inside a row uses the
 * horizontal midpoint rule, and anything below the last row means "append".
 */
export function insertionIndex(cells: CellRect[], x: number, y: number): number {
  if (cells.length === 0) return 0;
  const rows = groupRows(cells);
  const lastRow = rows[rows.length - 1];
  const lastBottom = Math.max(...lastRow.map((i) => cells[i].bottom));
  if (y > lastBottom) return cells.length;

  const rowCenter = (i: number) => (cells[i].top + cells[i].bottom) / 2;
  let row = rows[0];
  let best = Number.POSITIVE_INFINITY;
  for (const candidate of rows) {
    const distance = Math.abs(y - rowCenter(candidate[0]));
    if (distance < best) {
      best = distance;
      row = candidate;
    }
  }

  for (const index of row) {
    const cell = cells[index];
    if (x < (cell.left + cell.right) / 2) return index;
  }
  return row[row.length - 1] + 1;
}

export type RootItemKind = 'dial' | 'folder';

/**
 * Keeps a drop preview in the range a same-kind reorder can actually reach.
 * Root dials always render before folders, so a dial can never pass the first
 * folder and a folder can never land among the dials. Without this clamp the
 * preview shows a slot the committed position can never reproduce (B17, U10).
 */
export function clampSlotForKind(
  cells: ReadonlyArray<{ kind: RootItemKind }>,
  slot: number,
  kind: RootItemKind,
): number {
  const firstFolder = cells.findIndex((cell) => cell.kind === 'folder');
  if (firstFolder === -1) return slot;
  return kind === 'dial' ? Math.min(slot, firstFolder) : Math.max(slot, firstFolder);
}

/**
 * Maps a drop on `page` to the same-kind insertion index the reorder operations
 * take, using the same clamping the preview uses so what is shown is what lands.
 */
export function dropTargetIndex(
  items: ReadonlyArray<{ kind: RootItemKind; id: string }>,
  kind: RootItemKind,
  id: string,
  slot: number,
  page: number,
  pageSize: number,
): number {
  const isDragged = (item: { kind: RootItemKind; id: string }) => item.kind === kind && item.id === id;
  const filtered = items.filter((item) => !isDragged(item));
  const before = items.slice(0, page * pageSize).filter((item) => !isDragged(item)).length;
  const globalSlot = clampSlotForKind(filtered, Math.max(0, Math.min(before + slot, filtered.length)), kind);
  return filtered.slice(0, globalSlot).filter((item) => item.kind === kind).length;
}
