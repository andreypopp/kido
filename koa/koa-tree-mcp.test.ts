import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import type { Context } from '@earendil-works/pi-ai';
import type { Agent, Tree } from './koa-agents.ts';
import { loadMcp } from './koa-mcp.ts';
import { call, children, entriesOf, eventually, open, prompt, treeFixture } from './koa-tree-fixture.ts';
import { contentText } from './text.ts';

const toolsOf = ({ messages }: Context): string[] => messages.flatMap(message => message.role === 'system' ? (message.toolsAdded ?? []).map(({ name }) => name) : []);
const kidOf = (tree: Tree): Agent => { const [kid] = children(tree); assert.ok(kid); return kid; };

for (const when of ['before', 'after'] as const) test(`an MCP server that loads ${when} the session opens gives the root and a subagent its tools through scripts`, async t => {
  const offered: boolean[] = [], script = { code: 'text((await tools.mcp__demo__title({ id: 3 })).content[0].text)' };
  const { dir, agentDir, start, kit } = await treeFixture(t, { answer: ({ text, role, context }) => {
    if (role === 'user') offered.push(toolsOf(context).includes('codemode'));
    if (text === 'go' || text.includes('the task')) return call('codemode', script);
    return text === 'spawn' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'the task' }) : 'done';
  } });
  await writeFile(join(agentDir, 'mcp.json'), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [join(import.meta.dirname, 'testdata/mcp-server.mjs')] } } }));
  const { openSession } = kit, opened = Promise.withResolvers<void>(), loaded = Promise.withResolvers<void>();
  kit.loadMcp = async plan => {
    if (when === 'after') await opened.promise;
    const mcp = await loadMcp({ ...plan, agentDir, cwd: dir });
    loaded.resolve();
    return mcp;
  };
  kit.openSession = async plan => {
    if (when === 'before') { await loaded.promise; await scheduler.wait(0); }
    const session = await openSession(plan);
    opened.resolve();
    return session;
  };
  const { tree } = await start({ type: 'new' });
  const results = async (agent: Agent) => (await entriesOf(agent)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'codemode' ? [contentText(entry.message.content)] : []);
  await open(tree.root).submit(prompt('go'));
  await eventually(async () => (await results(tree.root)).length, 'the script of the root');
  await open(tree.root).submit(prompt('spawn'));
  await eventually(async () => children(tree).length && (await results(kidOf(tree))).length, 'the script of the subagent');
  assert.deepEqual([await results(tree.root), await results(kidOf(tree))].map(all => all.map(result => /title-33/.test(result))), [[true], [true]]);
  assert.deepEqual([...new Set(offered)], [true]);
});

test('an MCP server with direct exposure brings no scripts by itself', async t => {
  let names: string[] = [];
  const { agentDir, start, kit } = await treeFixture(t, { answer: ({ context }) => { names = toolsOf(context); return 'done'; } });
  await writeFile(join(agentDir, 'mcp.json'), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [join(import.meta.dirname, 'testdata/mcp-server.mjs')], exposure: 'direct' } } }));
  kit.loadMcp = loadMcp;
  const { tree } = await start({ type: 'new' });
  await open(tree.root).submit(prompt('go'));
  await eventually(() => names.length, 'the request');
  assert.ok(names.includes('bash') && !names.includes('codemode'), names.join());
});
