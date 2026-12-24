// Integration tests for tag support over MCP. Each test starts the built server
// (dist/index.js) with HOME pointed at a fresh temp folder, so the real
// ~/.uptier/tasks.db is never opened. Run: pnpm --filter @foxintheloop/uptier-mcp test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

async function withServer(fn) {
  const home = mkdtempSync(join(tmpdir(), 'uptier-test-'));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [SERVER],
    env: { HOME: home, PATH: process.env.PATH ?? '' }, stderr: 'ignore',
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return JSON.parse(r.content[0].text);
  };
  try {
    await call('get_lists'); // the server opens its database on the first call
    assert.ok(existsSync(join(home, '.uptier', 'tasks.db')), 'server must use the temp HOME');
    await fn(call);
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const names = (task) => (task.tags ?? []).map((t) => t.name).sort();

test('create_task assigns tags, creating missing ones once (case-insensitive)', async () => {
  await withServer(async (call) => {
    const list = (await call('create_list', { name: 'L' })).list;
    const a = await call('create_task', { list_id: list.id, title: 'a', tags: ['Phase 0', 'code'] });
    assert.equal(a.success, true);
    assert.deepEqual(names(a.task), ['Phase 0', 'code']);
    const b = await call('create_task', { list_id: list.id, title: 'b', tags: ['phase 0', '  CODE  '] });
    assert.deepEqual(names(b.task), ['Phase 0', 'code'], 'reuses existing tags, keeps first spelling');
    const tags = (await call('get_tags')).tags;
    assert.deepEqual(tags.map((t) => [t.name, t.task_count]).sort(), [['Phase 0', 2], ['code', 2]]);
  });
});

test('bulk_create_tasks assigns per-task tags in order', async () => {
  await withServer(async (call) => {
    const list = (await call('create_list', { name: 'L' })).list;
    const r = await call('bulk_create_tasks', { list_id: list.id, tasks: [
      { title: 'one', tags: ['you'] }, { title: 'two' }, { title: 'three', tags: ['code', 'launch'] },
    ] });
    assert.equal(r.count, 3);
    assert.deepEqual(r.tasks.map((t) => [t.title, names(t)]),
      [['one', ['you']], ['two', []], ['three', ['code', 'launch']]]);
  });
});

test('get_tasks filters by tag name, case-insensitively', async () => {
  await withServer(async (call) => {
    const list = (await call('create_list', { name: 'L' })).list;
    await call('bulk_create_tasks', { list_id: list.id, tasks: [
      { title: 'x', tags: ['you'] }, { title: 'y', tags: ['code'] }, { title: 'z', tags: ['YOU', 'code'] },
    ] });
    const you = await call('get_tasks', { list_id: list.id, tag: 'You' });
    assert.deepEqual(you.tasks.map((t) => t.title).sort(), ['x', 'z']);
    const none = await call('get_tasks', { list_id: list.id, tag: 'nope' });
    assert.equal(none.count, 0);
  });
});

test('set_task_tags replaces a task\'s tags and leaves other tasks alone', async () => {
  await withServer(async (call) => {
    const list = (await call('create_list', { name: 'L' })).list;
    const a = (await call('create_task', { list_id: list.id, title: 'a', tags: ['one', 'two'] })).task;
    const b = (await call('create_task', { list_id: list.id, title: 'b', tags: ['one'] })).task;
    const r = await call('set_task_tags', { task_id: a.id, tags: ['three'] });
    assert.equal(r.success, true);
    assert.deepEqual(names(r.task), ['three']);
    const all = (await call('get_tasks', { list_id: list.id })).tasks;
    assert.deepEqual(names(all.find((t) => t.id === b.id)), ['one']);
    const cleared = await call('set_task_tags', { task_id: a.id, tags: [] });
    assert.deepEqual(names(cleared.task), []);
    assert.equal((await call('set_task_tags', { task_id: 'missing', tags: ['x'] })).success, false);
  });
});

test('tag names are validated', async () => {
  await withServer(async (call) => {
    const list = (await call('create_list', { name: 'L' })).list;
    for (const bad of [[''], ['   '], ['x'.repeat(51)], Array.from({ length: 21 }, (_, i) => `t${i}`)]) {
      const r = await call('create_task', { list_id: list.id, title: 't', tags: bad });
      assert.equal(r.success, false, JSON.stringify(bad).slice(0, 40));
    }
    assert.equal((await call('get_tasks', { list_id: list.id })).count, 0, 'a refused call creates nothing');
  });
});

test('non-ASCII names match case-insensitively too', async () => {
  await withServer(async (call) => {
    const list = (await call('create_list', { name: 'L' })).list;
    await call('create_task', { list_id: list.id, title: 'a', tags: ['Élan'] });
    const b = await call('create_task', { list_id: list.id, title: 'b', tags: ['élan'] });
    assert.deepEqual(names(b.task), ['Élan']);
    assert.equal((await call('get_tags')).count, 1);
    assert.equal((await call('get_tasks', { list_id: list.id, tag: 'ÉLAN' })).count, 2);
  });
});

test('a refused tag list creates no Inbox and an empty tag filter is refused', async () => {
  await withServer(async (call) => {
    const before = (await call('get_lists')).lists.length;
    assert.equal((await call('create_task', { title: 't', tags: [''] })).success, false);
    assert.equal((await call('bulk_create_tasks', { tasks: [{ title: 't', tags: ['x'.repeat(51)] }] })).success, false);
    assert.equal((await call('get_lists')).lists.length, before, 'no default list created');
    assert.equal((await call('get_tasks', { tag: '' })).success, false);
  });
});
