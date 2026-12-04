import type { Task } from '../lib/types';

export type Mode =
  | 'add'
  | 'res'
  | 'del'
  | 'mv'
  | 'ren'
  | 'ras'
  | 'bump'
  | 'reopen'
  | 'filter'
  /** pull a task in or out of the session board */
  | 'se'
  /** add a task that only lives on the session board */
  | 'sen';

export const PICKER_MODES: ReadonlySet<Mode> = new Set(['res', 'del', 'mv', 'ren', 'ras', 'bump', 'reopen', 'se']);

/** Modes that act on every task named, so 'res =3, =7' clears both at once. */
export const MULTI_MODES: ReadonlySet<Mode> = new Set(['res', 'del', 'ras', 'bump', 'reopen', 'se']);

export const MODE_LABEL: Record<Mode, string> = {
  add: '',
  res: 'resolve',
  del: 'delete',
  mv: 'move',
  ren: 'rename',
  ras: 'relabel',
  bump: 'bump',
  reopen: 'reopen',
  filter: 'filter',
  se: 'session',
  sen: 'session task',
};

export interface Suggestion {
  task: Task;
  ranges: Array<[number, number]>;
  score: number;
}

export const ui = {
  mode: 'add' as Mode,
  /** what was typed to enter the mode, restored if you backspace out of it */
  modeWord: '',
  value: '',
  suggestions: [] as Suggestion[],
  selected: 0,
  /** true once arrows/tab were used, so Enter on an empty query acts on the highlighted row */
  navigated: false,
  /** a query was typed or a row was picked, so Enter will act on the highlighted row */
  armed: false,
  /** the query named tasks explicitly (by id or comma list), so every suggestion is a target */
  multi: false,
  /** locked filter from "/text" + Enter */
  filter: '',
  view: 'main' as 'main' | 'archive',
  calOffset: 0,
  help: false,
  flash: null as { text: string; kind: 'ok' | 'err' | 'info'; until: number } | null,
  historyIndex: -1,
  quick: false,
  shell: '',
  demo: false,
  /** a task is being dragged, so the fixed groups show even when empty, as drop targets */
  dragging: false,
  /**
   * A calendar bar is being dragged: the dates the calendar draws it at until the pointer
   * comes up. Nothing is stored until then, so an abandoned drag changes nothing.
   */
  calDrag: null as { id: string; start: string; end: string } | null,
};

export function activeFilter(): string {
  return ui.mode === 'filter' ? ui.value.trim() : ui.filter;
}

/** The tasks Enter would act on: all of them when the query named them, else the highlighted row. */
export function targetTasks(): Task[] {
  if (!PICKER_MODES.has(ui.mode) || !ui.armed) return [];
  if (ui.multi && MULTI_MODES.has(ui.mode)) return ui.suggestions.map((s) => s.task);
  return ui.suggestions[ui.selected] ? [ui.suggestions[ui.selected].task] : [];
}
