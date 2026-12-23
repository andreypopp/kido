import { access, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { loadSdk } from '../koa-sdk.ts';
import { openStore } from '../koa-store.ts';

const dir = process.argv[2];
const sdk = await loadSdk();
await sdk.modelRuntime();
if (typeof sdk.executeBashWithOperations !== 'function') throw Error('pi has no executeBashWithOperations');
await Promise.all([sdk.pi.getReadmePath(), sdk.pi.getDocsPath(), sdk.pi.getExamplesPath()].map(path => access(path)));
if (!(await readdir(sdk.pi.getExamplesPath(), { recursive: true })).some(name => name.endsWith('.ts'))) throw Error('pi has no example in TypeScript');
const file = join(dir, 'extension.ts');
await writeFile(file, `import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import '@earendil-works/pi-ai';
import '@earendil-works/pi-tui';
export default (pi: any) => { pi.registerTool(defineTool({ name: 'tool', label: 'tool', description: 'x', parameters: Type.Object({}), execute: async () => ({ content: [], details: {} }) })); };`);
const { extensions, errors } = await sdk.loader.loadExtensions([file], dir, sdk.pi.createEventBus(), sdk.loader.createExtensionRuntime());
if (errors.length) throw Error(JSON.stringify(errors));

const faux = fauxProvider(), models = createModels(), registry = createRegistry(), sandbox = new CodemodeSandbox();
models.setProvider(faux.provider);
registry.install(CodingTools);
registry.install(createCodemodeExtension({ sandbox }));
faux.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code: 'text(String(6 * 7) + (await tools.bash({ command: "printf !" })).output)' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
const store = await openStore(join(dir, 'session.sqlite'), { id: 'probe', cwd: dir });
if ('type' in store) throw Error('The session file is in use');
const harness = await Harness.open(store.storage, { models, registry, env: () => new NodeExecutionEnv({ cwd: dir }) }, BACKGROUND_CONTEXT);
const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
await (await root.submit({ type: 'input', content: 'go' }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
const { items } = await root.entries({ order: 'descending' }, 10, undefined, BACKGROUND_CONTEXT);
const ran = JSON.stringify(items.flatMap(entry => entry.model ?? []).find(message => message.role === 'toolResult')).includes('42!');
await harness.close(BACKGROUND_CONTEXT);
await sandbox.close();

function png(size: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), length = Buffer.alloc(4), sum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.from([0, 0, 0, size, 0, 0, 0, size, 8, 2, 0, 0, 0]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc(size * (1 + size * 3)))), chunk('IEND', Buffer.alloc(0))]);
}
const sizeOf = (image: { data: string; mimeType: string }) => {
  const bytes = Buffer.from(image.data, 'base64');
  return image.mimeType === 'image/png' ? `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}` : image.mimeType;
};
// Both processors work on the calling thread when their worker does not start, so a missing worker file shows only here.
let workers = 0;
process.on('worker', worker => { workers++; worker.on('error', error => { console.log(`worker failed: ${error}`); }); });
const limits = { maxWidth: 16, maxHeight: 16, maxBytes: 100_000 };
const pi = await sdk.processImage(png(64), 'image/png', { resizeOptions: limits });
const durable = await (await createNodePhotonImages()).prepare(png(64), 'image/png', limits);
console.log(`extension:${[...extensions[0].tools.keys()]} codemode:${ran ? 42 : 'failed'} mcp:${typeof (await sdk.mcp()).McpServerConnection} images:${pi.ok ? sizeOf(pi) : pi.message},${durable && sizeOf(durable)} workers:${workers}`);
