import { beforeEach, describe, expect, it } from 'vitest';

// store.save()/load() go through localStorage; the session board is saved with everything else.
const mem = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};

const { isSessionTask, sessionTask, store, SESSION_PREFIX } = await import('../src/app/store');
const { sessionTasks } = await import('../src/app/render');
import type { Task } from '../src/lib/types';

const DAY = '2026-11-04';

function task(id: string, title: string, over: Partial<Task> = {}): Task {
  return {
    id, title, tags: ['aca'], start: DAY, end: DAY,
    createdAt: 1, updatedAt: 1, resolvedAt: null, deleted: false, ...over,
  };
}

beforeEach(() => {
  mem.clear();
  store.tasks = {};
  store.dirty = new Set();
  store.session = { on: false, ids: [], local: [] };
});

describe('the session board', () => {
  it('shows the tasks pulled in, then the board-only ones', () => {
    store.tasks.a = task('a', 'essay');
    store.tasks.b = task('b', 'lab');
    store.session.ids = ['b', 'a'];
    store.session.local = [sessionTask('stretch', DAY)];
    expect(sessionTasks().map((t) => t.title)).toEqual(['lab', 'essay', 'stretch']);
  });

  it('drops a pulled-in task once it is resolved or deleted, without forgetting it', () => {
    store.tasks.a = task('a', 'essay', { resolvedAt: 5 });
    store.tasks.b = task('b', 'lab', { deleted: true });
    store.session.ids = ['a', 'b'];
    expect(sessionTasks()).toEqual([]);
    store.tasks.a = task('a', 'essay');
    expect(sessionTasks().map((t) => t.title)).toEqual(['essay']);
  });

  it('ignores an id that no longer names a task', () => {
    store.session.ids = ['gone'];
    expect(sessionTasks()).toEqual([]);
  });

  it('a board-only task is marked by its id and never enters the task list', () => {
    const t = sessionTask('stretch', DAY);
    expect(isSessionTask(t.id)).toBe(true);
    expect(t.id.startsWith(SESSION_PREFIX)).toBe(true);
    store.changeSession((s) => void s.local.push(t));
    expect(store.tasks[t.id]).toBeUndefined();
    expect(store.all()).toEqual([]);
    // the sync payload is built from store.dirty, which a session change never touches
    expect([...store.dirty]).toEqual([]);
  });

  it('survives a reload, and a change marks nothing for the server', () => {
    store.tasks.a = task('a', 'essay');
    store.changeSession((s) => {
      s.on = true;
      s.ids = ['a'];
      s.local = [sessionTask('stretch', DAY)];
    });
    expect([...store.dirty]).toEqual([]);

    store.session = { on: false, ids: [], local: [] };
    store.load();
    expect(store.session.on).toBe(true);
    expect(store.session.ids).toEqual(['a']);
    expect(store.session.local.map((t) => t.title)).toEqual(['stretch']);
  });

  it('throws away stored junk, including a local task without the session prefix', () => {
    mem.set(
      'daybound:v1',
      JSON.stringify({
        tasks: {},
        session: { on: 'yes', ids: ['a', 7, null], local: [task('plain', 'not mine'), { id: 'ses-x' }] },
      }),
    );
    store.load();
    expect(store.session.on).toBe(false);
    expect(store.session.ids).toEqual(['a']);
    expect(store.session.local).toEqual([]);
  });
});
