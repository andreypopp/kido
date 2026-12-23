import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openStore } from '../koa-store.ts';
import { call, eventually, open, prompt, treeFixture } from '../koa-tree-fixture.ts';

const [dir = '', at = '', command = ''] = process.argv.slice(2);
const { start } = await treeFixture({ after() {} }, {
  dir, answer: () => call('bash', { command }),
  kit: { openStore: async (file, create) => {
    const store = await openStore(file, create);
    if ('type' in store) return store;
    const { storage } = store, commit = storage.commit.bind(storage);
    storage.commit = async (...args) => JSON.stringify(args).includes('"pi.tool-result"') ? process.exit(9) : commit(...args);
    return store;
  } },
});
const { tree } = await start();
await open(tree.root).submit(prompt('go'));
await eventually(() => readFile(join(dir, 'ran'), 'utf8').catch(() => ''), 'the command');
if (at !== 'unstored') process.exit(9);
await writeFile(join(dir, 'gate'), 'after\n');
await new Promise(() => { setInterval(() => {}, 1000); });
