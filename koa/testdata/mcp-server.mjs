import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const { STARTS, TOOLS, HANG, LINGER } = process.env;
if (LINGER) process.on('SIGTERM', () => {});
if (STARTS) appendFileSync(STARTS, `${process.pid}\n`);
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const schema = { type: 'object', properties: { id: { type: 'number' } } };
const tools = () => (TOOLS ? readFileSync(TOOLS, 'utf8').split(' ') : ['title', 'fail', 'die', 'wait', 'pid', 'big']).map(name => ({ name, description: `Tool ${name}.`, inputSchema: name === 'undeclarable' ? { type: 'object', properties: { 'a b': {} } } : schema }));
const text = value => ({ content: [{ type: 'text', text: value }] });
const calls = {
  title: ({ id }) => ({ ...text(`title-${id * 11}`), structuredContent: { id } }),
  fail: () => ({ ...text('page is gone'), isError: true }),
  die: () => process.exit(3),
  wait: () => undefined,
  pid: () => text(String(process.pid)),
  big: () => text('x'.repeat(100_000)),
};
const answers = {
  initialize: params => ({ protocolVersion: params.protocolVersion, capabilities: { tools: { listChanged: true }, resources: {} }, serverInfo: { name: 'demo', version: '1' }, instructions: 'Pages of the demo.' }),
  'tools/list': () => ({ tools: tools() }),
  'tools/call': params => calls[params.name]?.(params.arguments),
  'resources/list': () => ({ resources: [{ uri: 'demo://one', name: 'one' }] }),
  'resources/templates/list': () => ({ resourceTemplates: [{ uriTemplate: 'demo://{id}', name: 'page' }] }),
  'resources/read': params => ({ contents: [{ uri: params.uri, text: `body of ${params.uri}` }] }),
};
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || HANG) return;
  const result = answers[method] ? answers[method](params) : {};
  if (result) send({ id, result });
}).on('close', () => setTimeout(() => {
  if (STARTS) appendFileSync(STARTS, `end ${process.pid}\n`);
  process.exit(0);
}, Number(LINGER ?? 0)));
