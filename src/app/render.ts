import {
  addDays,
  diffDays,
  fmtRange,
  ISODate,
  maxISO,
  minISO,
  MONTHS_LONG,
  MONTHS_SHORT,
  startOfWeek,
  WEEKDAYS,
  ymd,
} from '../lib/dates';
import { fuzzy } from '../lib/fuzzy';
import {
  compareGroups,
  compareUrgency,
  dueLabel,
  effectiveEnd,
  groupColor,
  GROUP_ORDER,
  groupOf,
  INBOX,
  isLongTerm,
  isOpen,
  LONG_TERM,
  overdueDays,
  type RGB,
} from '../lib/tasks';
import type { Task } from '../lib/types';
import { isSessionTask, store } from './store';
import { syncStatus } from './sync';
import { activeFilter, PICKER_MODES, targetTasks, ui } from './ui';

const WEEKS = 4;

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function rgb(c: RGB, a = 1): string {
  return a === 1 ? `rgb(${c.join(',')})` : `rgba(${c.join(',')},${a})`;
}

export function colorVars(group: string): string {
  const c = groupColor(group);
  return `--c:${rgb(c)};--cb:${rgb(c, 0.15)};--cs:${rgb(c, 0.3)}`;
}

export function highlightText(text: string, ranges: Array<[number, number]>): string {
  if (!ranges.length) return esc(text);
  let out = '';
  let pos = 0;
  for (const [a, b] of ranges) {
    if (a < pos) continue;
    out += esc(text.slice(pos, a)) + `<mark>${esc(text.slice(a, b))}</mark>`;
    pos = b;
  }
  return out + esc(text.slice(pos));
}

export function matchesFilter(t: Task, f: string): boolean {
  if (!f) return true;
  const words = f.split(/\s+/).filter(Boolean);
  const tagWords = words.filter((w) => w.startsWith('#') && w.length > 1).map((w) => w.slice(1).toLowerCase());
  if (tagWords.length && !tagWords.every((tw) => t.tags.some((tag) => tag.startsWith(tw)))) return false;
  const text = words.filter((w) => !w.startsWith('#')).join(' ');
  if (!text) return true;
  return fuzzy(text, `${t.title} ${t.tags.join(' ')}`) !== null;
}

export function visibleOpenTasks(): Task[] {
  const f = activeFilter();
  return store.all().filter((t) => isOpen(t) && matchesFilter(t, f));
}

/** Every task Enter would act on, so the list and calendar can mark them all. */
function highlightedIds(): Set<string> {
  return new Set(targetTasks().map((t) => t.id));
}

/**
 * Inside a mode, every row on screen is labelled =1, =2, ... so it can be named by number
 * instead of by title. The numbers follow the order the rows are drawn in.
 */
export function showsTaskNumbers(): boolean {
  return PICKER_MODES.has(ui.mode);
}

/** Resolved tasks, newest first, as the archive view lists them. */
function archiveTasks(f: string): Task[] {
  return store
    .all()
    .filter((t) => !t.deleted && t.resolvedAt && matchesFilter(t, f))
    .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))
    .slice(0, 300);
}

/** The tasks on screen, in the order they are drawn: index 0 is =1. */
export function orderedTasks(today: ISODate): Task[] {
  if (ui.view === 'archive') return archiveTasks(activeFilter());
  return orderedGroups(today).flatMap(([, list]) => list);
}

/** The task an '=<n>' reference names, or null. */
export function taskByNumber(n: number, today: ISODate): Task | null {
  return orderedTasks(today)[n - 1] ?? null;
}

/** id -> displayed number, empty outside a mode so no row shows one. */
export function taskNumbers(today: ISODate): Map<string, number> {
  const out = new Map<string, number>();
  if (!showsTaskNumbers()) return out;
  orderedTasks(today).forEach((t, i) => out.set(t.id, i + 1));
  return out;
}

/**
 * The calendar only shows dated tasks; the long-term group has no days to draw. Mid-drag the
 * grabbed task is drawn at its provisional dates, so the bar follows the pointer without
 * anything being written to the store until the pointer comes up.
 */
function calendarTasks(): Task[] {
  const drag = ui.calDrag;
  return visibleOpenTasks()
    .filter((t) => !isLongTerm(t))
    .map((t) => (drag && drag.id === t.id ? { ...t, start: drag.start, end: drag.end } : t));
}

/* ---------- list ---------- */

function numTag(n: number | null | undefined): string {
  return n == null ? '' : `<span class="t-num">=${n}</span>`;
}

function taskRow(t: Task, today: ISODate, hl: Set<string>, num: number | null): string {
  const due = dueLabel(t, today);
  const extra = t.tags
    .slice(1)
    .map((x) => `<span class="tag">#${esc(x)}</span>`)
    .join('');
  // long-term tasks have no dates, so the range and due cells are left out entirely
  const dates = isLongTerm(t)
    ? ''
    : `<span class="t-range">${esc(fmtRange(t.start, t.end, today))}</span>
       <span class="t-due">${esc(due.text)}</span>`;
  return `<li class="task k-${due.kind}${hl.has(t.id) ? ' hl' : ''}" data-id="${esc(t.id)}" draggable="true">
    <button type="button" class="t-check" tabindex="-1" data-resolve="${esc(t.id)}" aria-label="Resolve ${esc(t.title)}" title="Resolve"></button>
    <span class="t-title">${numTag(num)}${esc(t.title)}${extra}</span>
    ${dates}
  </li>`;
}

/** The list's sections, in the order they are drawn. Numbering and rendering share it. */
function orderedGroups(today: ISODate): Array<[string, Task[]]> {
  const groups = new Map<string, Task[]>();
  for (const t of visibleOpenTasks()) {
    const g = groupOf(t);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(t);
  }
  // mid-drag, the built-in groups all appear so an empty one can still be dropped into
  if (ui.dragging) for (const g of [...GROUP_ORDER, LONG_TERM]) if (!groups.has(g)) groups.set(g, []);
  // untimed tasks can't be ranked by urgency, so they keep the order they were added in
  for (const [g, list] of groups)
    list.sort(g === LONG_TERM ? (a, b) => a.createdAt - b.createdAt : (a, b) => compareUrgency(a, b, today));
  return [...groups.entries()].sort((a, b) => {
    const byGroup = compareGroups(a[0], b[0]);
    if (byGroup) return byGroup;
    // only two unrecognized groups reach here, and an empty one only exists mid-drag
    if (!a[1].length || !b[1].length) return a[1].length ? -1 : b[1].length ? 1 : 0;
    return compareUrgency(a[1][0], b[1][0], today) || a[0].localeCompare(b[0]);
  });
}

export function renderList(el: HTMLElement, today: ISODate): void {
  if (ui.view === 'archive') return renderArchive(el, today);
  const hl = highlightedIds();
  const f = activeFilter();
  const ordered = orderedGroups(today);
  if (!ordered.some(([, list]) => list.length)) {
    el.innerHTML = f
      ? `<p class="empty">Nothing matches “${esc(f)}”. Esc clears the filter.</p>`
      : `<p class="empty">Nothing planned. Type a task with its days, like <kbd>read ch. 4 #school mon to wed</kbd>, and press Enter.</p>`;
    return;
  }
  const nums = taskNumbers(today);
  el.innerHTML =
    (f ? `<p class="filter-note">Filtered by “${esc(f)}”</p>` : '') +
    ordered
      .map(
        ([g, list]) => `<section class="group${list.length ? '' : ' empty-group'}" style="${colorVars(g)}" data-group="${esc(g)}">
          <h2 class="group-head"><span class="dot"></span>${esc(g)}<span class="count">${list.length || ''}</span></h2>
          <ul>${list.map((t) => taskRow(t, today, hl, nums.get(t.id) ?? null)).join('')}</ul>
        </section>`,
      )
      .join('');
}

function renderArchive(el: HTMLElement, today: ISODate): void {
  const hl = highlightedIds();
  const f = activeFilter();
  const done = archiveTasks(f);
  const nums = taskNumbers(today);
  const head = `<h2 class="archive-head">Resolved</h2><p class="hint">Type <kbd>reopen</kbd> to bring one back. Esc returns to your plan.</p>`;
  if (!done.length) {
    el.innerHTML = head + `<p class="empty">No resolved tasks yet.</p>`;
    return;
  }
  el.innerHTML =
    head +
    `<ul class="archive">${done
      .map(
        (t) => `<li class="task k-done${hl.has(t.id) ? ' hl' : ''}" data-id="${esc(t.id)}" style="${colorVars(groupOf(t))}">
          <span class="t-title"><span class="dot"></span>${numTag(nums.get(t.id) ?? null)}${esc(t.title)}</span>
          <span class="t-range">${isLongTerm(t) ? '' : esc(fmtRange(t.start, t.end, today))}</span>
          <span class="t-due">${esc(dueLabel(t, today).text)}</span>
        </li>`,
      )
      .join('')}</ul>`;
}

/* ---------- the session board ---------- */

/**
 * The board's rows: the tasks pulled in from the list, then the board-only ones. A pulled-in
 * task that has since been resolved or deleted simply stops showing; its id stays, so
 * reopening it brings it back.
 */
export function sessionTasks(): Task[] {
  const pulled = store.session.ids.map((id) => store.tasks[id]).filter((t): t is Task => !!t && isOpen(t));
  return [...pulled, ...store.session.local];
}

export function renderBoard(el: HTMLElement, today: ISODate): void {
  const rows = sessionTasks();
  const nums = taskNumbers(today);
  const hl = highlightedIds();
  const body = rows.length
    ? `<ul class="board">${rows
        .map((t) => {
          const own = isSessionTask(t.id);
          const due = dueLabel(t, today);
          return `<li class="task b-row k-${own ? 'lt' : due.kind}${hl.has(t.id) ? ' hl' : ''}" data-ses="${esc(t.id)}" title="Remove from this session" style="${colorVars(own ? INBOX : groupOf(t))}">
            <span class="t-title"><span class="dot"></span>${numTag(nums.get(t.id))}${esc(t.title)}${own ? '<span class="tag">session</span>' : ''}</span>
            <span class="t-due">${own || isLongTerm(t) ? '' : esc(due.text)}</span>
          </li>`;
        })
        .join('')}</ul>`
    : `<p class="empty">Nothing in this session yet. <kbd>se</kbd> name pulls a task in, <kbd>sen</kbd> name adds one that only lives here.</p>`;
  el.innerHTML = `
    <div class="cal-head">
      <h2>Session<span class="count">${rows.length || ''}</span></h2>
      <p class="board-note">Never synced, never on your calendar</p>
    </div>
    ${body}`;
}

/* ---------- calendar ---------- */

interface Seg {
  t: Task;
  lane: number;
  from: number; // column 0-6
  to: number; // inclusive
  over: boolean;
  label: boolean;
  contL: boolean;
  contR: boolean;
}

function weekSegments(tasks: Task[], ws: ISODate, today: ISODate): { segs: Seg[]; lanes: number } {
  const we = addDays(ws, 6);
  const items = tasks
    .map((t) => ({ t, s: t.start, e: effectiveEnd(t, today) }))
    .filter((x) => x.s <= we && x.e >= ws)
    .sort((a, b) => {
      const as = maxISO(a.s, ws);
      const bs = maxISO(b.s, ws);
      if (as !== bs) return as < bs ? -1 : 1;
      return diffDays(b.e, b.s) - diffDays(a.e, a.s) || compareUrgency(a.t, b.t, today);
    });
  const laneEnds: number[] = [];
  const segs: Seg[] = [];
  for (const { t, s, e } of items) {
    const from = diffDays(maxISO(s, ws), ws);
    const to = diffDays(minISO(e, we), ws);
    let lane = laneEnds.findIndex((end) => end < from);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(to);
    } else laneEnds[lane] = to;

    const parts: Array<{ from: number; to: number; over: boolean }> = [];
    // planned part
    if (t.end >= ws && t.start <= we) {
      parts.push({ from, to: diffDays(minISO(t.end, we), ws), over: false });
    }
    // overdue tail
    if (overdueDays(t, today) > 0) {
      const os = addDays(t.end, 1);
      if (os <= we && today >= ws) {
        parts.push({ from: diffDays(maxISO(os, ws), ws), to: diffDays(minISO(today, we), ws), over: true });
      }
    }
    parts.forEach((p, i) => {
      segs.push({
        t,
        lane,
        from: p.from,
        to: p.to,
        over: p.over,
        label: i === 0,
        contL: i > 0 || (p.from === 0 && s < ws),
        contR: i < parts.length - 1 || (p.to === 6 && e > we),
      });
    });
  }
  return { segs, lanes: laneEnds.length };
}

function calLabel(first: ISODate, last: ISODate): string {
  const [y1, m1] = ymd(first);
  const [y2, m2] = ymd(last);
  if (y1 === y2 && m1 === m2) return `${MONTHS_LONG[m1 - 1]} ${y1}`;
  if (y1 === y2) return `${MONTHS_SHORT[m1 - 1]} to ${MONTHS_SHORT[m2 - 1]} ${y1}`;
  return `${MONTHS_SHORT[m1 - 1]} ${y1} to ${MONTHS_SHORT[m2 - 1]} ${y2}`;
}

export function renderCalendar(el: HTMLElement, today: ISODate): void {
  const first = addDays(startOfWeek(today), ui.calOffset * 7);
  const last = addDays(first, WEEKS * 7 - 1);
  const tasks = calendarTasks();
  const hl = highlightedIds();

  let weeks = '';
  for (let w = 0; w < WEEKS; w++) {
    const ws = addDays(first, w * 7);
    const { segs, lanes } = weekSegments(tasks, ws, today);
    const rows = Math.max(lanes, 2);
    let days = '';
    for (let d = 0; d < 7; d++) {
      const date = addDays(ws, d);
      const [, m, dd] = ymd(date);
      const cls = ['day', date < today ? 'past' : '', date === today ? 'today' : '', d >= 5 ? 'wkend' : '']
        .filter(Boolean)
        .join(' ');
      const label = dd === 1 || (w === 0 && d === 0) ? `${MONTHS_SHORT[m - 1]} ${dd}` : String(dd);
      days += `<div class="${cls}" style="grid-column:${d + 1}"><span class="dnum">${label}</span></div>`;
    }
    const bars = segs
      .map((s) => {
        const cls = [
          'bar',
          s.over ? 'over' : '',
          s.contL ? 'cl' : '',
          s.contR ? 'cr' : '',
          s.t.start > today ? 'future' : '',
          hl.has(s.t.id) ? 'hl' : '',
          ui.calDrag?.id === s.t.id ? 'moving' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const title = `${s.t.title}, ${fmtRange(s.t.start, s.t.end, today)}${s.over ? ` (${overdueDays(s.t, today)}d over)` : ''}`;
        // only the edges that are the task's real first and last day resize it; an overdue
        // tail ends at today, not at a date the task owns, so it carries no handles
        const grips = s.over
          ? ''
          : (addDays(ws, s.from) === s.t.start ? '<i class="grip gl"></i>' : '') +
            (addDays(ws, s.to) === s.t.end ? '<i class="grip gr"></i>' : '');
        return `<div class="${cls}" data-id="${esc(s.t.id)}" title="${esc(title)}" style="grid-column:${s.from + 1}/${s.to + 2};grid-row:${s.lane + 2};${colorVars(groupOf(s.t))}">${s.label ? `<span>${esc(s.t.title)}</span>` : ''}${grips}</div>`;
      })
      .join('');
    weeks += `<div class="week" data-ws="${ws}" style="grid-template-rows:1.6rem repeat(${rows},1.45rem) .5rem">${days}${bars}</div>`;
  }

  el.innerHTML = `
    <div class="cal-head">
      <h2>${calLabel(first, last)}</h2>
      <div class="cal-nav">
        <button type="button" tabindex="-1" data-cal="-1" aria-label="Previous week">‹</button>
        <button type="button" tabindex="-1" data-cal="0"${ui.calOffset === 0 ? ' disabled' : ''}>This week</button>
        <button type="button" tabindex="-1" data-cal="1" aria-label="Next week">›</button>
      </div>
    </div>
    <div class="weekdays">${WEEKDAYS.map((d, i) => `<span${i >= 5 ? ' class="wkend"' : ''}>${d}</span>`).join('')}</div>
    ${weeks}`;
}

/* ---------- footer ---------- */

function signedOutText(): string {
  // Google can refuse to sign in inside an app window, so the desktop app points at pairing too.
  return ui.shell === 'tauri'
    ? 'Not syncing. Type <kbd>login</kbd>, or <kbd>pair</kbd> on a signed-in device and enter the code here.'
    : 'Not syncing. Type <kbd>login</kbd> to sync across devices.';
}

export function renderFooter(el: HTMLElement, today: ISODate): void {
  const overdue = store.all().filter((t) => overdueDays(t, today) > 0).length;
  const pending = [...store.dirty].filter((id) => store.tasks[id]).length;
  let status = '';
  let cls = '';
  switch (syncStatus.state) {
    case 'demo':
      status = 'Demo: tasks stay in this browser';
      break;
    case 'signedout':
      status = signedOutText();
      break;
    case 'syncing':
      status = 'Syncing';
      break;
    case 'offline':
      status = pending ? `Offline. ${pending} change${pending === 1 ? '' : 's'} waiting.` : 'Offline';
      break;
    case 'error':
      status = esc(syncStatus.message || 'Sync failed');
      cls = 'err';
      break;
    case 'synced':
      if (syncStatus.gcal.error) {
        status = `Synced. Calendar: ${esc(syncStatus.gcal.error)}`;
        cls = 'err';
      } else status = syncStatus.gcal.connected ? 'Synced with Google Calendar' : 'Synced';
      break;
    default:
      status = store.signedIn === false ? signedOutText() : '';
  }
  el.innerHTML = `
    <span class="status ${cls}">${status}</span>
    <span class="overdue-count">${overdue ? `${overdue} overdue` : ''}</span>
    <span class="help-hint"><kbd>?</kbd> help</span>`;
}

/* ---------- help ---------- */

export const HELP_HTML = `
<div class="help-card" role="dialog" aria-label="Keyboard reference">
  <h2>Adding tasks</h2>
  <dl>
    <dt><kbd>essay #school fri</kbd></dt><dd>Today through Friday. The first #tag is the group.</dd>
    <dt><kbd>aca</kbd> <kbd>eca</kbd> <kbd>msc</kbd> <kbd>prs</kbd></dt><dd>Groups you can type without the #. They head the list in this order.</dd>
    <dt><kbd>read more lt</kbd></dt><dd>Long term: no dates, no calendar. Always at the bottom of the list.</dd>
    <dt><kbd>call mom on fri</kbd></dt><dd>Friday only</dd>
    <dt><kbd>mon to fri</kbd> <kbd>mon-fri</kbd></dt><dd>A range. If this week’s already ended, it means next week.</dd>
    <dt><kbd>tod</kbd> <kbd>tom</kbd> <kbd>next mon</kbd></dt><dd>Single days. <kbd>tod</kbd> and <kbd>today</kbd> are the same.</dd>
    <dt><kbd>nov 12</kbd> <kbd>nov12</kbd> <kbd>11/12</kbd> <kbd>12th</kbd></dt><dd>Dates, month first. The space is optional.</dd>
    <dt><kbd>2dec5</kbd> <kbd>3fri</kbd></dt><dd>That many days, ending there. <kbd>2dec5</kbd> is Dec 4 to Dec 5.</dd>
    <dt><kbd>in 3d</kbd> <kbd>in 2 weeks</kbd></dt><dd>Relative</dd>
    <dt><kbd>this week</kbd> <kbd>next week</kbd> <kbd>weekend</kbd></dt><dd>Whole periods</dd>
    <dt><kbd>\\sat</kbd> <kbd>"SAT prep"</kbd></dt><dd>Keep a word as text. ALL CAPS words are never dates.</dd>
  </dl>
  <h2>Commands</h2>
  <dl>
    <dt><kbd>res</kbd> name</dt><dd>Resolve, then leave the mode. <kbd>res =3, =7</kbd> clears both at once.</dd>
    <dt><kbd>del</kbd> name</dt><dd>Delete without resolving</dd>
    <dt><kbd>bump</kbd> name</dt><dd>Pull an overdue task onto today, starting and ending today</dd>
    <dt><kbd>mv</kbd> name thu to sat</dt><dd>Reschedule</dd>
    <dt><kbd>ras</kbd> eca name</dt><dd>Relabel: the new label comes first. A long-term task also needs a deadline, as in <kbd>ras eca name dec5-dec12</kbd>.</dd>
    <dt><kbd>ren</kbd> name &gt; new name</dt><dd>Rename. Add #tags to regroup.</dd>
    <dt><kbd>/</kbd>text</dt><dd>Filter the list and calendar. <kbd>/#school</kbd> filters by group.</dd>
    <dt><kbd>done</kbd>, <kbd>reopen</kbd> name</dt><dd>See resolved tasks, bring one back</dd>
    <dt><kbd>u</kbd></dt><dd>Undo the last change</dd>
    <dt><kbd>login</kbd> <kbd>logout</kbd> <kbd>sync</kbd> <kbd>pair</kbd></dt><dd>Sync across devices. <kbd>pair</kbd> gives a code for the desktop app.</dd>
  </dl>
  <h2>Mouse</h2>
  <dl>
    <dt>The circle on a task</dt><dd>Resolve it, without typing anything</dd>
    <dt>Click a task’s name</dt><dd>Opens rename mode with that task picked, ready for the new name</dd>
    <dt>Drag a task onto a group</dt><dd>Moves it there. Dragging onto <kbd>lt</kbd> drops its dates; dragging out makes it due today.</dd>
    <dt>Drag a calendar bar</dt><dd>Moves those days, keeping the same length. Drag either end to stretch or shrink it.</dd>
    <dt>Click a calendar bar</dt><dd>Opens resolve mode with that task picked</dd>
  </dl>
  <h2>Session planning</h2>
  <dl>
    <dt><kbd>se</kbd></dt><dd>Turn it on or off. While it is on, a session board takes the calendar’s place.</dd>
    <dt><kbd>se</kbd> name</dt><dd>Pull a task in, or out again if it is already there. <kbd>se =3, =7</kbd> takes two.</dd>
    <dt><kbd>sen</kbd> name</dt><dd>A task just for this session. It never joins your task list.</dd>
    <dt><kbd>sec</kbd></dt><dd>Clear the board, leaving session planning on</dd>
    <dt>Click a board row</dt><dd>Takes it off the board</dd>
  </dl>
  <p class="help-note">Nothing about a session is ever sent anywhere: the board stays on this device, and its own tasks never reach your task list or your calendar. The other session commands only work while the board is on screen.</p>

  <h2>Naming tasks inside a mode</h2>
  <dl>
    <dt><kbd>=1</kbd> <kbd>=2</kbd> ...</dt><dd>Every row shows a number while a mode is open. Type it instead of the name, and no match list appears.</dd>
    <dt><kbd>res =3, =18, =4</kbd></dt><dd>Commas name several. Works for <kbd>res</kbd>, <kbd>del</kbd>, <kbd>bump</kbd>, <kbd>ras</kbd> and <kbd>reopen</kbd>.</dd>
  </dl>
  <h2>Keys</h2>
  <dl>
    <dt><kbd>↑</kbd> <kbd>↓</kbd> <kbd>Tab</kbd></dt><dd>Pick a match. In add mode, ↑ recalls earlier input and Tab completes a #tag.</dd>
    <dt><kbd>Esc</kbd></dt><dd>Clear, leave the mode, drop the filter, return to this week</dd>
    <dt><kbd>[</kbd> <kbd>]</kbd> <kbd>PgUp</kbd> <kbd>PgDn</kbd></dt><dd>Move the calendar a week or four</dd>
    <dt><kbd>Ctrl Z</kbd></dt><dd>Undo, when the input is empty</dd>
  </dl>
</div>`;
