import './styles.css';

import { addDays, diffDays, fmtRange, fmtRangeLong, maxISO, minISO, todayLocal, type ISODate } from './lib/dates';
import { fuzzy } from './lib/fuzzy';
import { parseInput, type DateSpan } from './lib/parse';
import {
  AUTO_TAGS,
  compareUrgency,
  dueLabel,
  groupOf,
  isLongTerm,
  isOpen,
  LONG_TERM,
  overdueDays,
  regroup,
  regroupTags,
  spanDays,
} from './lib/tasks';
import type { Task } from './lib/types';
import {
  colorVars,
  esc,
  HELP_HTML,
  highlightText,
  renderCalendar,
  renderFooter,
  renderBoard,
  renderList,
  sessionTasks,
  taskByNumber,
  visibleOpenTasks,
} from './app/render';
import { isSessionTask, newId, sessionTask, store } from './app/store';
import {
  createPairCode,
  initSync,
  logout,
  onSyncStatus,
  redeemPairCode,
  syncNow,
  syncStatus,
} from './app/sync';
import {
  MODE_LABEL,
  MULTI_MODES,
  PICKER_MODES,
  targetTasks,
  ui,
  type Mode,
  type Suggestion,
} from './app/ui';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const input = $<HTMLInputElement>('#cmd');
const field = $('#field');
const ghost = $('#ghost');
const modeEl = $('#mode');
const assist = $('#assist');
const picker = $('#picker');
const listEl = $('#list');
const calEl = $('#cal');
const footEl = $('#foot');
const helpEl = $('#help');

let today: ISODate = todayLocal();
let showErrors = false;
let viewBeforeReopen: 'main' | 'archive' = 'main';
let flashTimer: ReturnType<typeof setTimeout> | undefined;

const PREFIX: Record<string, Mode> = {
  res: 'res',
  del: 'del',
  mv: 'mv',
  ren: 'ren',
  ras: 'ras',
  bump: 'bump',
  reopen: 'reopen',
  se: 'se',
  sen: 'sen',
};

/** Modes that only exist while the session board is on screen. */
const SESSION_MODES: ReadonlySet<Mode> = new Set(['se', 'sen']);

const PLACEHOLDER: Record<Mode, string> = {
  add: 'Add a task: essay #school mon to fri',
  res: 'Which task did you finish?',
  del: 'Which task should go?',
  mv: 'Task name, then the new dates',
  ren: 'Task name > new name',
  ras: 'New label first, then the task: eca essay',
  bump: 'Which task should move to today?',
  reopen: 'Which task should come back?',
  filter: 'Filter by name or #group',
  se: 'Which task are you working on now?',
  sen: 'A task just for this session',
};

const COMMANDS: Record<string, string> = {
  u: 'Undo the last change',
  undo: 'Undo the last change',
  done: 'Show resolved tasks',
  login: 'Sign in with Google to sync and mirror to Google Calendar',
  logout: 'Sign out on this device',
  sync: 'Sync now',
  pair: 'Get a code to sign in on another device, like the desktop app',
  help: 'Show the keyboard reference',
  se: 'Turn session planning on or off',
  sec: 'Clear the session board',
};

/* ---------- state helpers ---------- */

function setInput(v: string): void {
  input.value = v;
  ui.value = v;
}

function clearInput(): void {
  setInput('');
  ui.selected = 0;
  ui.navigated = false;
  ui.historyIndex = -1;
  showErrors = false;
}

function setMode(m: Mode, word = ''): void {
  if (ui.mode === 'reopen' && m !== 'reopen') ui.view = viewBeforeReopen;
  if (m === 'reopen' && ui.mode !== 'reopen') {
    viewBeforeReopen = ui.view;
    ui.view = 'archive';
  }
  ui.mode = m;
  ui.modeWord = word;
  ui.selected = 0;
  ui.navigated = false;
  showErrors = false;
}

function flash(text: string, kind: 'ok' | 'err' | 'info' = 'ok', ms = 4500): void {
  ui.flash = { text, kind, until: Date.now() + ms };
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    ui.flash = null;
    renderInputArea();
  }, ms);
  renderInputArea();
}

function shake(): void {
  field.classList.remove('shake');
  void field.offsetWidth;
  field.classList.add('shake');
}

function tagFrequency(): string[] {
  const count = new Map<string, number>();
  for (const t of store.all()) {
    if (t.deleted) continue;
    for (const tag of t.tags) count.set(tag, (count.get(tag) ?? 0) + 1);
  }
  const used = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
  // the built-in tags complete even before any task uses them
  return [...used, ...[...AUTO_TAGS].filter((t) => !count.has(t))];
}

/** A bare tag word, the shape #tags and labels share. */
const LABEL_RE = /^[\p{L}\p{N}_-]+$/u;

/**
 * Session commands work only while the board is actually on screen: the quick window draws
 * neither pane, and the help card covers both.
 */
function sessionOpen(): boolean {
  return store.session.on && !ui.help && !ui.quick;
}

/* ---------- picker ---------- */

/** '=3': a row named by the number the list shows next to it inside a mode. */
const TASK_REF_RE = /^=(\d{1,3})$/;

/** The comma-separated pieces of a query, each one naming a task. */
function queryParts(text: string): string[] {
  return text.split(',').map((x) => x.trim()).filter(Boolean);
}

function pickerQuery(): { text: string; tags: string[] } {
  let q = ui.value;
  if (ui.mode === 'ras') {
    // the label comes first, and a trailing deadline belongs to the new dates, not the name
    q = rasParts().query;
  } else if (ui.mode === 'ren' || ui.mode === 'mv') {
    const gt = q.indexOf('>');
    if (gt >= 0) q = q.slice(0, gt);
    else if (ui.mode === 'mv') {
      const p = parseInput(q, today);
      q = [p.title, ...p.tags.map((t) => `#${t}`)].join(' ');
    }
  }
  const words = q.trim().split(/\s+/).filter(Boolean);
  return {
    tags: words.filter((w) => w.startsWith('#') && w.length > 1).map((w) => w.slice(1).toLowerCase()),
    text: words.filter((w) => !w.startsWith('#')).join(' '),
  };
}

function isArmed(): boolean {
  const q = pickerQuery();
  return !!q.text || q.tags.length > 0 || ui.navigated;
}

/**
 * The match list is for typing a name, so it only opens once a name is being typed. It stays
 * shut while rows are named by number, since the rows it covers are the ones the numbers
 * point at. Arrowing down opens it anyway, for picking without typing.
 */
function showPicker(): boolean {
  if (!PICKER_MODES.has(ui.mode)) return false;
  // 'ren' past the '>': the task is already picked and what follows is its new name, not a query
  if (ui.mode === 'ren' && ui.value.includes('>')) return false;
  if (ui.navigated) return true;
  const { text, tags } = pickerQuery();
  if (tags.length) return true;
  const parts = queryParts(text);
  return parts.length > 0 && !parts.every((x) => TASK_REF_RE.test(x));
}

/** The tasks a mode can act on: open ones, or resolved ones for reopen. */
function pickerPool(tags: string[]): Task[] {
  const wantResolved = ui.mode === 'reopen';
  const open = store.all().filter((t) => !t.deleted && (wantResolved ? !!t.resolvedAt : !t.resolvedAt));
  // 'se' toggles board membership, so its board-only tasks have to be reachable by name too
  const pool = ui.mode === 'se' ? [...open, ...store.session.local] : open;
  return pool
    // bumping means changing dates, which a long-term task does not have
    .filter((t) => ui.mode !== 'bump' || !isLongTerm(t))
    .filter((t) => tags.every((tg) => t.tags.some((x) => x.startsWith(tg))));
}

/** One comma-separated piece of a query: an '=3' reference, or the best match by name. */
function matchOne(part: string, pool: Task[]): Task | null {
  const ref = part.match(TASK_REF_RE);
  if (ref) {
    const t = taskByNumber(Number(ref[1]), today);
    return t && pool.includes(t) ? t : null;
  }
  let best: Suggestion | null = null;
  for (const task of pool) {
    const r = fuzzy(part, task.title);
    if (!r) continue;
    if (!best || r.score > best.score || (r.score === best.score && compareUrgency(task, best.task, today) < 0)) {
      best = { task, ranges: r.ranges, score: r.score };
    }
  }
  return best?.task ?? null;
}

function computeSuggestions(): void {
  if (!PICKER_MODES.has(ui.mode)) {
    ui.suggestions = [];
    ui.armed = false;
    ui.multi = false;
    return;
  }
  const { text, tags } = pickerQuery();
  const wantResolved = ui.mode === 'reopen';
  const pool = pickerPool(tags);

  // '=3' or 'essay, milk' name their tasks outright, so the list is the targets, not a ranking
  const parts = queryParts(text);
  ui.multi = parts.length > 1 || (parts.length === 1 && TASK_REF_RE.test(parts[0]));
  if (ui.multi) {
    const seen = new Set<string>();
    const named: Suggestion[] = [];
    let allFound = true;
    for (const part of parts) {
      const task = matchOne(part, pool);
      if (!task) allFound = false;
      else if (!seen.has(task.id)) {
        seen.add(task.id);
        named.push({ task, ranges: [], score: 0 });
      }
    }
    ui.suggestions = named.slice(0, 20);
    ui.selected = 0;
    ui.navigated = false;
    ui.armed = allFound && named.length > 0;
    return;
  }

  let out: Suggestion[];
  if (!text) {
    out = pool.map((task) => ({ task, ranges: [], score: 0 }));
    out.sort(
      wantResolved
        ? (a, b) => (b.task.resolvedAt ?? 0) - (a.task.resolvedAt ?? 0)
        : (a, b) => compareUrgency(a.task, b.task, today),
    );
  } else {
    out = [];
    for (const task of pool) {
      const r = fuzzy(text, task.title);
      if (r) out.push({ task, ranges: r.ranges, score: r.score });
    }
    out.sort((a, b) => b.score - a.score || compareUrgency(a.task, b.task, today));
  }
  ui.suggestions = out.slice(0, 8);
  if (ui.selected >= ui.suggestions.length) ui.selected = Math.max(0, ui.suggestions.length - 1);
  ui.armed = isArmed() && ui.suggestions.length > 0;
}

function moveSelection(delta: number): void {
  const n = ui.suggestions.length;
  if (!n) return;
  if (!ui.navigated && !isArmed()) ui.selected = delta > 0 ? 0 : n - 1;
  else ui.selected = (ui.selected + delta + n) % n;
  ui.navigated = true;
  renderAll();
}

function mvTarget(): { span?: DateSpan; err?: string } {
  const gt = ui.value.indexOf('>');
  const p = parseInput(gt >= 0 ? ui.value.slice(gt + 1) : ui.value, today);
  if (p.span) return { span: p.span };
  if (p.error && p.dateText) return { err: p.error };
  return { err: 'Add the new dates, like thu to sat' };
}

/**
 * 'ras <label> <task>' relabels, and 'ras <label> <task> <dates>' also reschedules, which a
 * long-term task needs since it has no dates to keep. The label is the first word; whatever
 * date phrase trails the rest is the new deadline, and the words left over name the task.
 */
function rasParts(): { label: string; query: string; span?: DateSpan; dateErr?: string } {
  const m = ui.value.match(/^\s*(\S+)([\s\S]*)$/);
  if (!m) return { label: '', query: '' };
  // a row number in first place means the label and the task were typed the wrong way round
  const label = TASK_REF_RE.test(m[1].toLowerCase()) ? '' : m[1].replace(/^#/, '').toLowerCase();
  if (!m[2].trim()) return { label, query: '' };
  const p = parseInput(m[2], today);
  return { label, query: p.title, span: p.span, dateErr: p.dateText ? p.error : undefined };
}

/** The patch that puts `t` in `label`, or null when it is long term and no deadline was given. */
function rasPatch(t: Task, label: string, span?: DateSpan): Partial<Task> | null {
  const tags = regroupTags(t, label);
  // the stored dates of a long-term task are never read, so entering lt leaves them alone
  if (label === LONG_TERM) return { tags };
  if (span) return { tags, start: span.start, end: span.end };
  return isLongTerm(t) ? null : { tags };
}

function renTarget(): { title: string; tags: string[] } | null {
  const gt = ui.value.indexOf('>');
  if (gt < 0) return null;
  const words = ui.value.slice(gt + 1).trim().split(/\s+/).filter(Boolean);
  const tags = words.filter((w) => /^#[\p{L}\p{N}_-]+$/u.test(w)).map((w) => w.slice(1).toLowerCase());
  const title = words.filter((w) => !/^#[\p{L}\p{N}_-]+$/u.test(w)).join(' ');
  if (!title && !tags.length) return null;
  return { title, tags };
}

/* ---------- rendering the input area ---------- */

function renderGhost(): void {
  const editable = ui.mode === 'add' || ui.mode === 'mv' || ui.mode === 'ren' || ui.mode === 'filter';
  let suffix = '';
  if (editable && input.selectionStart === input.value.length) {
    const m = input.value.match(/(?:^|\s)#([\p{L}\p{N}_-]+)$/u);
    if (m) {
      const partial = m[1].toLowerCase();
      const hit = tagFrequency().find((t) => t.startsWith(partial) && t !== partial);
      if (hit) suffix = hit.slice(partial.length);
    }
  }
  ghost.dataset.suffix = suffix;
  ghost.innerHTML =
    suffix && input.scrollWidth <= input.clientWidth
      ? `<span class="g-pre">${esc(input.value)}</span><span class="g-sfx">${esc(suffix)}</span>`
      : '';
}

function flashHtml(): string {
  if (!ui.flash || ui.flash.until < Date.now()) return '';
  return `<p class="flash f-${ui.flash.kind}">${esc(ui.flash.text)}</p>`;
}

function previewHtml(): string {
  const raw = ui.value.trim();
  const cmd = raw.toLowerCase();
  if (COMMANDS[cmd]) return `<p class="cmd-hint"><kbd>Enter</kbd> ${esc(COMMANDS[cmd])}</p>`;
  if (/^pair\s+\S+$/i.test(raw)) return `<p class="cmd-hint"><kbd>Enter</kbd> Sign in on this device with that code</p>`;
  const p = parseInput(ui.value, today);
  const tags = p.tags
    .map((t, i) => `<span class="pv-tag${i === 0 ? ' primary' : ''}" style="${colorVars(t)}">${esc(t)}</span>`)
    .join('');
  const title = p.title ? `<span class="pv-title">${esc(p.title)}</span>` : '';
  let when = '';
  if (p.untimed) {
    when = `<span class="pv-when">long term</span><span class="pv-len">no dates</span>`;
  } else if (p.span) {
    const n = spanDays(p.span.start, p.span.end);
    when = `<span class="pv-when">${esc(fmtRangeLong(p.span.start, p.span.end, today))}</span><span class="pv-len">${n} day${n === 1 ? '' : 's'}</span>`;
  } else if (p.error) {
    const hard = !!p.dateText || showErrors;
    when = `<span class="pv-err${hard ? ' hard' : ''}">${esc(p.error)}</span>`;
  }
  const note = p.extraDates.length
    ? `<p class="pv-note">${p.extraDates.map((d) => `“${esc(d)}”`).join(', ')} stays in the name. Only the last date counts.</p>`
    : '';
  return `<div class="preview">${title}${tags}${when}</div>${note}`;
}

/** What to do in a mode, shown while the match list is shut and nothing else needs saying. */
function modeHint(): string {
  if (!PICKER_MODES.has(ui.mode) || showPicker()) return '';
  const several = MULTI_MODES.has(ui.mode) ? ' Commas take several.' : '';
  const what = ui.mode === 'se' ? 'Pull a task in or out by name, or by row number like <kbd>=3</kbd>.' : 'Type part of a name, or a row number like <kbd>=3</kbd>.';
  return `<p class="cmd-hint">${what}${several}</p>`;
}

function renderAssist(): void {
  let html = '';
  if (ui.mode === 'add') {
    if (!ui.value.trim()) {
      html =
        flashHtml() ||
        `<p class="idle">Type a task with its days. <kbd>#tag</kbd> groups it, <kbd>res</kbd> resolves, <kbd>?</kbd> shows everything.</p>`;
    } else html = previewHtml();
  } else if (ui.mode === 'filter') {
    const n = visibleOpenTasks().length;
    html = ui.value.trim()
      ? `<p class="cmd-hint">${n} open task${n === 1 ? '' : 's'} match. <kbd>Enter</kbd> keeps the filter.</p>`
      : `<p class="cmd-hint">Type part of a name or <kbd>#group</kbd>.</p>`;
  } else if (ui.mode === 'mv') {
    const t = mvTarget();
    const sel = ui.suggestions[ui.selected]?.task;
    html = t.span
      ? `<p class="cmd-hint">${sel && ui.armed ? `Move “${esc(sel.title)}” to` : 'New dates:'} <span class="pv-when">${esc(fmtRangeLong(t.span.start, t.span.end, today))}</span></p>`
      : `<p class="cmd-hint"><span class="pv-err${showErrors || ui.value.includes('>') ? ' hard' : ''}">${esc(t.err ?? '')}</span></p>`;
  } else if (ui.mode === 'ren') {
    const r = renTarget();
    const sel = ui.suggestions[ui.selected]?.task;
    html = r
      ? `<p class="cmd-hint">Rename ${sel && ui.armed ? `“${esc(sel.title)}”` : ''} to <span class="pv-title">${esc(r.title || sel?.title || '')}</span>${r.tags.map((t) => ` <span class="pv-tag" style="${colorVars(t)}">${esc(t)}</span>`).join('')}</p>`
      : sel && ui.armed
        ? `<p class="cmd-hint">Rename “${esc(sel.title)}” to what? Type the new name after the <kbd>&gt;</kbd>.</p>`
        : `<p class="cmd-hint">Pick the task, then type <kbd>&gt;</kbd> and the new name.</p>`;
  } else if (ui.mode === 'ras') {
    const r = rasParts();
    const targets = targetTasks();
    const who = targets.length === 1 ? `“${esc(targets[0].title)}”` : targets.length ? `${targets.length} tasks` : 'the task';
    if (!LABEL_RE.test(r.label)) {
      html = `<p class="cmd-hint"><span class="pv-err${showErrors ? ' hard' : ''}">Start with the new label, like <kbd>eca</kbd></span></p>`;
    } else if (r.dateErr) {
      html = `<p class="cmd-hint"><span class="pv-err hard">${esc(r.dateErr)}</span></p>`;
    } else {
      const needsDates = targets.some((t) => isLongTerm(t)) && !r.span;
      const when = r.span
        ? ` and move it to <span class="pv-when">${esc(fmtRangeLong(r.span.start, r.span.end, today))}</span>`
        : needsDates
          ? ` <span class="pv-err hard">— long term, so add a deadline like dec5-dec12</span>`
          : '';
      html = `<p class="cmd-hint">Label ${who} <span class="pv-tag" style="${colorVars(r.label)}">${esc(r.label)}</span>${when}</p>`;
    }
  } else if (ui.mode === 'sen') {
    const title = ui.value.trim();
    html = title
      ? `<p class="cmd-hint"><kbd>Enter</kbd> adds <span class="pv-title">${esc(title)}</span> to this session only. No dates, no calendar.</p>`
      : `<p class="cmd-hint">A task just for this work session. It never joins your task list.</p>`;
  } else if (ui.mode === 'bump') {
    const targets = targetTasks();
    html = targets.length
      ? `<p class="cmd-hint">Move ${targets.length === 1 ? `“${esc(targets[0].title)}”` : `${targets.length} tasks`} to <span class="pv-when">today</span>, starting and ending today.</p>`
      : `<p class="cmd-hint">Pick an overdue task to pull onto today, by name or by row number like <kbd>=3</kbd>.</p>`;
  } else {
    html = flashHtml() || modeHint();
  }
  assist.innerHTML = html;
}

function renderPicker(): void {
  if (!showPicker()) {
    picker.hidden = true;
    picker.innerHTML = '';
    return;
  }
  picker.hidden = false;
  const verb: Record<string, string> = {
    res: 'resolves',
    del: 'deletes',
    mv: 'moves',
    ren: 'renames',
    ras: 'relabels',
    bump: 'bumps',
    reopen: 'reopens',
    se: 'pulls in or out',
  };
  if (!ui.suggestions.length) {
    const q = pickerQuery();
    const what = ui.mode === 'reopen' ? 'resolved' : ui.mode === 'bump' ? 'dated' : 'open';
    picker.innerHTML = `<p class="p-empty">${q.text || q.tags.length ? `No ${what} task matches.` : `No ${what} tasks.`}</p>`;
    return;
  }
  // a query that named its tasks has no highlighted row: every row is a target
  const multi = ui.multi && MULTI_MODES.has(ui.mode);
  const rows = ui.suggestions
    .map((s, i) => {
      const due = dueLabel(s.task, today);
      const sel = ui.armed && (multi || i === ui.selected);
      return `<li class="${sel ? 'sel' : ''}" data-i="${i}" style="${colorVars(groupOf(s.task))}">
        <span class="dot"></span>
        <span class="p-title">${highlightText(s.task.title, s.ranges)}</span>
        <span class="p-group">${esc(groupOf(s.task))}</span>
        <span class="p-due k-${due.kind}">${esc(due.text)}</span>
      </li>`;
    })
    .join('');
  let hint: string;
  if (multi) {
    hint = ui.armed
      ? `<kbd>Enter</kbd> ${verb[ui.mode]} all ${ui.suggestions.length === 1 ? 'of it' : `${ui.suggestions.length} of them`}.`
      : `Nothing matches part of that list.`;
  } else if (ui.armed) {
    hint = `<kbd>Enter</kbd> ${verb[ui.mode]} the highlighted task. <kbd>↑</kbd><kbd>↓</kbd> picks another.`;
  } else {
    hint = `Start typing any part of the name. <kbd>↓</kbd> picks from the list.`;
  }
  picker.innerHTML = `<ul>${rows}</ul><p class="p-hint">${hint} <kbd>Esc</kbd> leaves.</p>`;
}

function renderInputArea(): void {
  computeSuggestions();
  modeEl.hidden = ui.mode === 'add';
  modeEl.textContent = MODE_LABEL[ui.mode];
  input.placeholder = PLACEHOLDER[ui.mode];
  renderGhost();
  renderAssist();
  renderPicker();
}

/** The right-hand pane: the session board when planning is on, the calendar otherwise. */
function renderSide(): void {
  if (store.session.on) {
    calEl.setAttribute('aria-label', 'This session');
    renderBoard(calEl, today);
  } else {
    calEl.setAttribute('aria-label', 'Calendar');
    renderCalendar(calEl, today);
  }
}

function renderAll(): void {
  today = todayLocal();
  renderInputArea();
  if (ui.quick) return;
  if (ui.help) {
    listEl.hidden = true;
    calEl.hidden = true;
    helpEl.hidden = false;
  } else {
    helpEl.hidden = true;
    listEl.hidden = false;
    calEl.hidden = false;
    renderList(listEl, today);
    renderSide();
  }
  renderFooter(footEl, today);
}

/* ---------- actions ---------- */

function hideQuick(): void {
  if (ui.shell === 'tauri') location.href = 'daybound://hide';
}

function afterAction(): void {
  if (ui.quick) setTimeout(hideQuick, 450);
}

function doUndo(): void {
  const label = store.undo();
  flash(label ? `Undid: ${label}` : 'Nothing to undo', label ? 'ok' : 'info');
}

async function runCommand(raw: string): Promise<boolean> {
  const cmd = raw.toLowerCase();
  const syncOff = () => flash(ui.demo ? 'Sync is off in this demo.' : 'Sign-in happens in the main window.', 'info');
  if (cmd === 'u' || cmd === 'undo') {
    clearInput();
    doUndo();
    return true;
  }
  if (cmd === 'help' || cmd === '?') {
    clearInput();
    ui.help = true;
    renderAll();
    return true;
  }
  if (cmd === 'done') {
    clearInput();
    ui.view = 'archive';
    renderAll();
    return true;
  }
  if (cmd === 'login') {
    clearInput();
    if (ui.demo || ui.quick) syncOff();
    else location.href = '/api/login';
    return true;
  }
  if (cmd === 'logout') {
    clearInput();
    if (ui.demo) return syncOff(), true;
    await logout();
    flash('Signed out on this device. Your tasks stay here.', 'info');
    return true;
  }
  if (cmd === 'sync') {
    clearInput();
    if (ui.demo) return syncOff(), true;
    await syncNow();
    flash(syncStatus.state === 'synced' ? 'Synced' : syncStatus.message || 'Couldn’t sync', syncStatus.state === 'synced' ? 'ok' : 'err');
    return true;
  }
  if (cmd === 'se') {
    clearInput();
    if (ui.quick) {
      flash('Session planning lives in the main window.', 'info');
      return true;
    }
    // turning it on with the help card open would hide the very board it draws
    if (!store.session.on) ui.help = false;
    store.changeSession((x) => {
      x.on = !x.on;
    });
    flash(
      store.session.on
        ? 'Session planning on. The board took the calendar’s place: se name pulls a task in, sen name adds one, sec clears it.'
        : 'Session planning off. The calendar is back, and the board kept what was on it.',
      'info',
      7000,
    );
    return true;
  }
  if (cmd === 'sec' || /^(se|sen)\s+\S/i.test(raw)) {
    // 'se name' and 'sen name' only reach here when the board is not on screen to catch them
    if (!sessionOpen()) {
      clearInput();
      flash(
        store.session.on
          ? 'The session board isn’t on screen, so session commands are off.'
          : 'Session planning is off. Type se to turn it on.',
        'info',
      );
      return true;
    }
    if (cmd === 'sec') {
      clearInput();
      const n = sessionTasks().length;
      store.changeSession((x) => {
        x.ids = [];
        x.local = [];
      });
      flash(n ? `Cleared the session board.` : 'The session board was already empty.', n ? 'ok' : 'info');
      return true;
    }
  }
  const pm = raw.match(/^pair(?:\s+(\S+))?$/i);
  if (pm) {
    clearInput();
    if (ui.demo) return syncOff(), true;
    try {
      if (pm[1]) {
        await redeemPairCode(pm[1]);
        flash('Signed in on this device.', 'ok');
      } else if (!store.signedIn) {
        flash('Sign in first with login, then pair gives you a code for another device.', 'info', 7000);
      } else {
        const code = await createPairCode();
        flash(`Pairing code ${code}. On the other device, type pair ${code} within 10 minutes.`, 'info', 60_000);
      }
    } catch (e) {
      flash(e instanceof Error ? e.message : String(e), 'err', 7000);
    }
    return true;
  }
  return false;
}

async function submitAdd(): Promise<void> {
  const raw = ui.value.trim();
  if (!raw) return;
  if (await runCommand(raw)) return renderAll();
  const p = parseInput(raw, today);
  if (p.error || (!p.span && !p.untimed)) {
    showErrors = true;
    shake();
    renderInputArea();
    return;
  }
  const now = Date.now();
  // An untimed task still stores a day so the saved shape never varies; nothing reads it.
  const span = p.span ?? { start: today, end: today };
  const task: Task = {
    id: newId(),
    title: p.title,
    tags: p.tags,
    start: span.start,
    end: span.end,
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
    deleted: false,
  };
  store.pushHistory(raw);
  clearInput();
  store.commit(`added “${task.title}”`, [task]);
  flash(
    p.untimed
      ? `Added “${task.title}” to long term, with no dates. Type u to undo.`
      : `Added “${task.title}”, ${fmtRange(task.start, task.end, today)}. Type u to undo.`,
  );
  afterAction();
}

/** "“essay”" for one task, "3 tasks" for several. */
function names(ts: Task[]): string {
  return ts.length === 1 ? `“${ts[0].title}”` : `${ts.length} tasks`;
}

function submitPicker(): void {
  const targets = targetTasks();
  if (!ui.armed || !targets.length) {
    shake();
    return;
  }
  const t = targets[0];
  switch (ui.mode) {
    case 'res': {
      // resolve mode closes itself: a comma list already clears several in one go
      const at = Date.now();
      setMode('add');
      clearInput();
      store.commit(`resolved ${names(targets)}`, targets.map((x) => store.update(x, { resolvedAt: at })));
      flash(`Resolved ${names(targets)}. Type u to undo.`);
      break;
    }
    case 'del':
      clearInput();
      store.commit(`deleted ${names(targets)}`, targets.map((x) => store.update(x, { deleted: true })));
      flash(`Deleted ${names(targets)}. Type u to undo.`);
      break;
    case 'bump': {
      setMode('add');
      clearInput();
      store.commit(
        `bumped ${names(targets)}`,
        targets.map((x) => store.update(x, { start: today, end: today })),
      );
      flash(`Bumped ${names(targets)} to today. Type u to undo.`);
      break;
    }
    case 'ras': {
      const r = rasParts();
      if (!LABEL_RE.test(r.label) || r.dateErr) {
        showErrors = true;
        shake();
        renderInputArea();
        return;
      }
      const patches = targets.map((x) => ({ task: x, patch: rasPatch(x, r.label, r.span) }));
      const stuck = patches.find((x) => !x.patch);
      if (stuck) {
        shake();
        flash(
          `“${stuck.task.title}” is long term, so give it a deadline too: ras ${r.label} ${stuck.task.title} dec5-dec12`,
          'err',
          7000,
        );
        renderInputArea();
        return;
      }
      setMode('add');
      clearInput();
      store.commit(`relabelled ${names(targets)}`, patches.map((x) => store.update(x.task, x.patch!)));
      flash(
        `Labelled ${names(targets)} ${r.label}${r.span ? `, ${fmtRange(r.span.start, r.span.end, today)}` : ''}. Type u to undo.`,
      );
      break;
    }
    case 'se': {
      // a toggle: whatever is already on the board comes off, the rest goes on. The mode
      // stays open so a session can be filled a task at a time, watching the board grow.
      const pulled: Task[] = [];
      const dropped: Task[] = [];
      clearInput();
      store.changeSession((x) => {
        for (const task of targets) {
          if (isSessionTask(task.id)) {
            // a board-only task lives nowhere else, so taking it off the board removes it
            x.local = x.local.filter((l) => l.id !== task.id);
            dropped.push(task);
          } else if (x.ids.includes(task.id)) {
            x.ids = x.ids.filter((id) => id !== task.id);
            dropped.push(task);
          } else {
            x.ids.push(task.id);
            pulled.push(task);
          }
        }
      });
      const parts = [
        pulled.length ? `Pulled ${names(pulled)} into this session` : '',
        dropped.length ? `Took ${names(dropped)} out` : '',
      ].filter(Boolean);
      flash(`${parts.join(', ')}.`);
      break;
    }
    case 'reopen': {
      clearInput();
      const reopened = targets.map((x) => store.update(x, { resolvedAt: null }));
      store.commit(`reopened ${names(targets)}`, reopened);
      const over = reopened.length === 1 ? overdueDays(reopened[0], today) : 0;
      flash(`Reopened ${names(targets)}.${over ? ` Its days ended ${over}d ago, so it shows as overdue.` : ''}`);
      break;
    }
    case 'mv': {
      if (isLongTerm(t)) {
        shake();
        flash(`“${t.title}” is long term, so it has no dates to move. Use ras to give it a label and a deadline.`, 'err', 7000);
        renderInputArea();
        return;
      }
      const target = mvTarget();
      if (!target.span) {
        showErrors = true;
        shake();
        renderInputArea();
        return;
      }
      setMode('add');
      clearInput();
      store.commit(`moved “${t.title}”`, [store.update(t, { start: target.span.start, end: target.span.end })]);
      flash(`Moved “${t.title}” to ${fmtRange(target.span.start, target.span.end, today)}.`);
      break;
    }
    case 'ren': {
      const r = renTarget();
      if (!r) {
        showErrors = true;
        shake();
        renderInputArea();
        return;
      }
      setMode('add');
      clearInput();
      const patch: Partial<Task> = {};
      if (r.title) patch.title = r.title;
      if (r.tags.length) patch.tags = r.tags;
      store.commit(`renamed “${t.title}”`, [store.update(t, patch)]);
      flash(`Renamed to “${r.title || t.title}”.`);
      break;
    }
  }
  afterAction();
}

/** 'sen name': a task that only ever lives on the board, so it has no dates and no tags. */
function submitSessionTask(): void {
  const title = ui.value.trim();
  if (!title || !sessionOpen()) {
    shake();
    return;
  }
  const task = sessionTask(title, today);
  clearInput();
  store.changeSession((x) => {
    x.local.push(task);
  });
  flash(`Added “${task.title}” to this session only. It stays off your task list and your calendar.`, 'ok', 6000);
}

function submit(): void {
  if (ui.mode === 'add') {
    void submitAdd();
  } else if (ui.mode === 'sen') {
    submitSessionTask();
  } else if (ui.mode === 'filter') {
    ui.filter = ui.value.trim();
    setMode('add');
    clearInput();
    if (ui.filter) flash(`Filtering by “${ui.filter}”. Esc clears it.`, 'info');
    renderAll();
  } else submitPicker();
}

function leaveMode(restoreWord: boolean): void {
  const word = ui.modeWord;
  setMode('add');
  clearInput();
  if (restoreWord && word) setInput(word);
  renderAll();
}

function escape(): void {
  if (ui.help) ui.help = false;
  else if (ui.value) clearInput();
  else if (ui.mode !== 'add') return leaveMode(false);
  else if (ui.quick) return hideQuick();
  else if (ui.filter) {
    ui.filter = '';
    flash('Filter cleared', 'info');
  } else if (ui.view === 'archive') ui.view = 'main';
  else if (ui.calOffset !== 0) ui.calOffset = 0;
  else ui.flash = null;
  renderAll();
}

function moveCalendar(weeks: number): void {
  if (store.session.on) return;
  ui.calOffset = weeks === 0 ? 0 : ui.calOffset + weeks;
  renderAll();
}

/** Click a board row: it comes off the board. A board-only task has nowhere else to go. */
function dropFromSession(id: string): void {
  const own = isSessionTask(id);
  const title = own ? store.session.local.find((l) => l.id === id)?.title : store.tasks[id]?.title;
  if (!title) return;
  store.changeSession((x) => {
    if (own) x.local = x.local.filter((l) => l.id !== id);
    else x.ids = x.ids.filter((i) => i !== id);
  });
  flash(own ? `Removed “${title}”.` : `Took “${title}” out of this session. It is still in your list.`);
}

/**
 * Tap or click on a task: jump into a mode with it picked. A name in the list asks for a new
 * name, a calendar bar asks to resolve, and a resolved task always reopens.
 */
function pickTask(id: string, intent: 'res' | 'ren' = 'res'): void {
  const t = store.tasks[id];
  if (!t || t.deleted) return;
  const mode: Mode = t.resolvedAt ? 'reopen' : intent;
  if (ui.mode !== mode) setMode(mode, mode);
  // 'ren' reads the name up to the '>', so the task is already picked and the caret sits
  // where the new name goes
  setInput(mode === 'ren' ? `${t.title} > ` : t.title);
  computeSuggestions();
  const i = ui.suggestions.findIndex((s) => s.task.id === id);
  ui.selected = Math.max(0, i);
  ui.navigated = true;
  renderAll();
  input.focus();
}

/* ---------- resolve button ---------- */

const RESOLVE_MS = 260;
/** ids mid-animation, so a second click can't resolve twice */
const resolving = new Set<string>();

function reducedMotion(): boolean {
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function resolveTask(id: string, row: HTMLElement | null): void {
  const t = store.tasks[id];
  if (!t || !isOpen(t) || resolving.has(id)) return;
  const commit = () => {
    resolving.delete(id);
    const cur = store.tasks[id];
    if (!cur || !isOpen(cur)) return;
    store.commit(`resolved “${cur.title}”`, [store.update(cur, { resolvedAt: Date.now() })]);
    flash(`Resolved “${cur.title}”. Type u to undo.`);
  };
  if (!row || reducedMotion()) return commit();
  resolving.add(id);
  row.classList.add('resolving');
  setTimeout(commit, RESOLVE_MS);
}

/* ---------- dragging a task into another group ---------- */

let dragId: string | null = null;

function clearDropTargets(): void {
  for (const el of document.querySelectorAll('.group.drop')) el.classList.remove('drop');
}

/** Drop onto a group section: that group becomes the task's first tag. */
function moveToGroup(id: string, group: string): void {
  const t = store.tasks[id];
  if (!t || !isOpen(t)) return;
  const patch = regroup(t, group, today);
  if (!patch) return;
  const wasUntimed = isLongTerm(t);
  store.commit(`moved “${t.title}” to ${group}`, [store.update(t, patch)]);
  flash(
    group === LONG_TERM
      ? `“${t.title}” is now long term, with no dates.`
      : wasUntimed
        ? `“${t.title}” is now in ${group}, due today. Use mv to change that.`
        : `Moved “${t.title}” to ${group}. Type u to undo.`,
  );
}

listEl.addEventListener('dragstart', (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>('.task[data-id]');
  if (!row?.dataset.id || !store.tasks[row.dataset.id]) return;
  const id = (dragId = row.dataset.id);
  e.dataTransfer?.setData('text/plain', id);
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  ui.dragging = true;
  // Deferred: redrawing the list inside dragstart would replace the node the browser is
  // still snapshotting for the drag image, which cancels the drag in some browsers.
  setTimeout(() => {
    if (dragId !== id) return;
    renderList(listEl, today);
    listEl.querySelector(`.task[data-id="${CSS.escape(id)}"]`)?.classList.add('dragging');
  }, 0);
});

function endDrag(): void {
  dragId = null;
  clearDropTargets();
  if (!ui.dragging) return;
  ui.dragging = false;
  renderList(listEl, today);
}

listEl.addEventListener('dragend', endDrag);

listEl.addEventListener('dragover', (e) => {
  if (!dragId) return;
  const section = (e.target as HTMLElement).closest<HTMLElement>('.group[data-group]');
  const over = section?.dataset.group;
  const t = store.tasks[dragId];
  if (!over || !t || groupOf(t) === over) return clearDropTargets();
  e.preventDefault(); // allows the drop
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  if (!section!.classList.contains('drop')) {
    clearDropTargets();
    section!.classList.add('drop');
  }
});

listEl.addEventListener('dragleave', (e) => {
  const section = (e.target as HTMLElement).closest<HTMLElement>('.group[data-group]');
  if (section && !section.contains(e.relatedTarget as Node | null)) section.classList.remove('drop');
});

listEl.addEventListener('drop', (e) => {
  const section = (e.target as HTMLElement).closest<HTMLElement>('.group[data-group]');
  const id = dragId ?? e.dataTransfer?.getData('text/plain') ?? '';
  const group = section?.dataset.group;
  e.preventDefault();
  endDrag();
  if (group && id) moveToGroup(id, group);
});

/* ---------- dragging a bar across the calendar ---------- */

interface CalGrab {
  id: string;
  /** the day the pointer went down on, so the bar moves by whole days from there */
  anchor: ISODate;
  /** which handle was grabbed, or null for the body of the bar */
  edge: 'l' | 'r' | null;
  start: ISODate;
  end: ISODate;
  moved: boolean;
}

let calGrab: CalGrab | null = null;
/** a drag ends with a click the pointer never meant, so the next one is dropped */
let swallowClick = false;

/**
 * The day under the pointer. The nearest week gives the row; the column comes from the x
 * offset without clamping, so dragging off either side of a week continues into the next one.
 */
function dayUnder(x: number, y: number): ISODate | null {
  let best: HTMLElement | null = null;
  let bestDist = Infinity;
  for (const w of calEl.querySelectorAll<HTMLElement>('.week[data-ws]')) {
    const r = w.getBoundingClientRect();
    const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    if (d < bestDist) {
      bestDist = d;
      best = w;
    }
  }
  if (!best) return null;
  const r = best.getBoundingClientRect();
  return addDays(best.dataset.ws!, Math.floor(((x - r.left) / r.width) * 7));
}

/** Where the grabbed task sits after moving `delta` days: the body slides, an end stretches. */
function calDragDates(g: CalGrab, delta: number): { start: ISODate; end: ISODate } {
  if (g.edge === 'l') return { start: minISO(addDays(g.start, delta), g.end), end: g.end };
  if (g.edge === 'r') return { start: g.start, end: maxISO(addDays(g.end, delta), g.start) };
  return { start: addDays(g.start, delta), end: addDays(g.end, delta) };
}

function onCalMove(e: PointerEvent): void {
  const g = calGrab;
  if (!g) return;
  const day = dayUnder(e.clientX, e.clientY);
  if (!day) return;
  const delta = diffDays(day, g.anchor);
  // staying on the starting day is still a click, so nothing is redrawn until it moves
  if (!g.moved && delta === 0) return;
  g.moved = true;
  const next = calDragDates(g, delta);
  if (ui.calDrag && ui.calDrag.start === next.start && ui.calDrag.end === next.end) return;
  ui.calDrag = { id: g.id, ...next };
  renderSide();
}

function endCalDrag(commit: boolean): void {
  const g = calGrab;
  const preview = ui.calDrag;
  calGrab = null;
  ui.calDrag = null;
  window.removeEventListener('pointermove', onCalMove);
  window.removeEventListener('pointerup', onCalUp);
  window.removeEventListener('pointercancel', onCalCancel);
  document.body.classList.remove('cal-dragging');
  if (!g) return;
  if (g.moved) swallowClick = true;
  const t = store.tasks[g.id];
  if (!commit || !preview || !t || !isOpen(t) || (preview.start === t.start && preview.end === t.end)) {
    renderAll();
    return;
  }
  store.commit(`moved “${t.title}”`, [store.update(t, { start: preview.start, end: preview.end })]);
  flash(
    g.edge
      ? `“${t.title}” now runs ${fmtRange(preview.start, preview.end, today)}. Type u to undo.`
      : `Moved “${t.title}” to ${fmtRange(preview.start, preview.end, today)}. Type u to undo.`,
  );
}

function onCalUp(): void {
  endCalDrag(true);
}

function onCalCancel(): void {
  endCalDrag(false);
}

calEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || store.session.on) return;
  const bar = (e.target as HTMLElement).closest<HTMLElement>('.bar[data-id]');
  const id = bar?.dataset.id;
  const t = id ? store.tasks[id] : undefined;
  // long-term tasks have no bars, but a drag must never be the thing that gives them dates
  if (!t || !isOpen(t) || isLongTerm(t)) return;
  const anchor = dayUnder(e.clientX, e.clientY);
  if (!anchor) return;
  const grip = (e.target as HTMLElement).closest<HTMLElement>('.grip');
  calGrab = {
    id: t.id,
    anchor,
    edge: grip ? (grip.classList.contains('gl') ? 'l' : 'r') : null,
    start: t.start,
    end: t.end,
    moved: false,
  };
  e.preventDefault(); // no text selection, no native image drag
  document.body.classList.add('cal-dragging');
  window.addEventListener('pointermove', onCalMove);
  window.addEventListener('pointerup', onCalUp);
  window.addEventListener('pointercancel', onCalCancel);
});

/* ---------- events ---------- */

input.addEventListener('input', () => {
  let v = input.value;
  if (ui.mode === 'add') {
    const m = v.match(/^(\S+)\s/);
    const word = m?.[1].toLowerCase();
    const mode = word ? PREFIX[word] : undefined;
    if (m && mode && (!SESSION_MODES.has(mode) || sessionOpen())) {
      setMode(mode, m[1]);
      v = v.slice(m[0].length);
      input.value = v;
    } else if (v.startsWith('/')) {
      setMode('filter', '/');
      v = v.slice(1);
      input.value = v;
    }
  }
  ui.value = v;
  ui.selected = 0;
  ui.navigated = false;
  ui.historyIndex = -1;
  showErrors = false;
  if (ui.mode === 'filter') renderAll();
  else {
    renderInputArea();
    if (PICKER_MODES.has(ui.mode) && !ui.quick) {
      renderList(listEl, today);
      renderSide();
    }
  }
});

input.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key;
  const picking = PICKER_MODES.has(ui.mode);

  if (key === 'Enter') {
    e.preventDefault();
    submit();
    return;
  }
  if (key === 'Escape') {
    e.preventDefault();
    escape();
    return;
  }
  if (key === 'Tab') {
    e.preventDefault();
    if (picking) moveSelection(e.shiftKey ? -1 : 1);
    else if (ghost.dataset.suffix) {
      setInput(input.value + ghost.dataset.suffix + ' ');
      renderInputArea();
    }
    return;
  }
  if (picking && (key === 'ArrowDown' || key === 'ArrowUp')) {
    e.preventDefault();
    moveSelection(key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (picking && mod && /^[jknp]$/i.test(key)) {
    e.preventDefault();
    moveSelection(/^[jn]$/i.test(key) ? 1 : -1);
    return;
  }
  if (ui.mode === 'add' && (key === 'ArrowUp' || key === 'ArrowDown')) {
    const h = store.history;
    if (key === 'ArrowUp') {
      if (!h.length || (ui.value && ui.historyIndex === -1)) return;
      e.preventDefault();
      ui.historyIndex = Math.min(ui.historyIndex + 1, h.length - 1);
      setInput(h[h.length - 1 - ui.historyIndex]);
    } else {
      if (ui.historyIndex < 0) return;
      e.preventDefault();
      ui.historyIndex--;
      setInput(ui.historyIndex < 0 ? '' : h[h.length - 1 - ui.historyIndex]);
    }
    renderInputArea();
    return;
  }
  if (key === 'PageDown' || key === 'PageUp') {
    e.preventDefault();
    moveCalendar(key === 'PageDown' ? 4 : -4);
    return;
  }
  if (!ui.value && !mod && ui.mode === 'add') {
    if (key === '[' || key === ']') {
      e.preventDefault();
      moveCalendar(key === ']' ? 1 : -1);
      return;
    }
    if (key === '?') {
      e.preventDefault();
      ui.help = !ui.help;
      renderAll();
      return;
    }
  }
  if (mod && key.toLowerCase() === 'z' && !e.shiftKey && !ui.value) {
    e.preventDefault();
    doUndo();
    return;
  }
  if (key === 'Backspace' && !ui.value && ui.mode !== 'add') {
    e.preventDefault();
    leaveMode(true);
  }
});

// Any key typed while focus is elsewhere goes to the input.
document.addEventListener(
  'keydown',
  (e) => {
    if (document.activeElement !== input && !e.metaKey && !e.ctrlKey && !e.altKey) input.focus();
  },
  true,
);

// a fresh press means any click left over from an abandoned drag is stale
document.addEventListener('pointerdown', () => {
  swallowClick = false;
}, true);

document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (swallowClick) {
    swallowClick = false;
    input.focus({ preventScroll: true });
    return;
  }
  const cal = target.closest<HTMLElement>('[data-cal]');
  const check = target.closest<HTMLElement>('[data-resolve]');
  const board = target.closest<HTMLElement>('[data-ses]');
  if (board?.dataset.ses) {
    dropFromSession(board.dataset.ses);
  } else if (check?.dataset.resolve) {
    // the circle resolves directly; it must not also open resolve mode for the row
    e.stopPropagation();
    resolveTask(check.dataset.resolve, check.closest<HTMLElement>('.task'));
  } else if (cal) {
    moveCalendar(Number(cal.dataset.cal));
  } else if (target.closest('.help-hint')) {
    ui.help = !ui.help;
    renderAll();
  } else {
    const pick = target.closest<HTMLElement>('#picker li[data-i]');
    if (pick) {
      ui.selected = Number(pick.dataset.i);
      ui.navigated = true;
      submitPicker();
    } else {
      const row = target.closest<HTMLElement>('[data-id]');
      // a row in the list is asking to be renamed; a calendar bar still opens resolve mode
      if (row?.dataset.id) pickTask(row.dataset.id, listEl.contains(row) ? 'ren' : 'res');
    }
  }
  if (matchMedia('(pointer: fine)').matches && window.getSelection()?.isCollapsed !== false) {
    input.focus({ preventScroll: true });
  }
});

window.addEventListener('resize', () => renderGhost());

/* ---------- boot ---------- */

function scheduleMidnight(): void {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
  setTimeout(() => {
    renderAll();
    scheduleMidnight();
  }, next.getTime() - now.getTime());
}

function boot(): void {
  const params = new URLSearchParams(location.search);
  ui.quick = params.get('quick') === '1';
  ui.shell = params.get('shell') ?? '';
  ui.demo = import.meta.env.VITE_DEMO === '1';
  if (ui.quick) document.body.classList.add('quick');

  helpEl.innerHTML = HELP_HTML;
  store.load();
  store.watchOtherWindows();
  store.subscribe(renderAll);
  onSyncStatus(() => renderFooter(footEl, today));

  const authError = params.get('auth_error');
  if (authError) flash(authError, 'err', 10_000);
  if (params.has('signed_in')) {
    store.signedIn = true;
    store.save();
    flash('Signed in. Syncing now.', 'ok');
  }
  if (authError || params.has('signed_in')) {
    params.delete('auth_error');
    params.delete('signed_in');
    const qs = params.toString();
    history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : ''));
  }

  if (ui.quick) {
    window.addEventListener('focus', () => {
      store.load();
      renderAll();
      input.focus();
    });
    window.addEventListener('blur', () => {
      setMode('add');
      clearInput();
      renderAll();
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') renderAll();
  });

  initSync({ demo: ui.demo });
  renderAll();
  scheduleMidnight();
  input.focus();

  if (
    'serviceWorker' in navigator &&
    import.meta.env.PROD &&
    !ui.demo &&
    (location.protocol === 'https:' || location.hostname === 'localhost')
  ) {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  }
}

boot();
