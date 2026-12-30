import { realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { paneClient } from '../webview/app/tools/pane-client.ts';
import { isToolName } from '../webview/app/tools/invoke-wire.ts';
import { isJsonValue } from '@earendil-works/chord/json';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import type { ToolName } from '../webview/app/tools/definitions.ts';
import { defineTool, obj, opt, str } from './extension/index.ts';
import type { HostFacts } from './koa-agents.ts';
import { which } from './koa-child.ts';

const result = (value: unknown) => ({ output: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const name = str({ description: 'The full tool name, for example calendar.list.' });

function checkToolName(value: string): asserts value is ToolName {
  if (!isToolName(value)) throw new Error('Invalid service tool name.');
}

export type DashboardAgentTools = { close(): Promise<void>; tools: ToolRegistration[] };

export function dashboardTools({ ko, env, cwd, pane, runtime, insideKo }: HostFacts): ((id: string) => DashboardAgentTools | undefined) | undefined {
  const { KO_SOCKET, KO_PANE_TOKEN, XDG_STATE_HOME, HOME, PATH } = env;
  if (!ko || !insideKo || runtime || !pane || pane !== env.KO_PANE || !KO_SOCKET || !KO_PANE_TOKEN || !PATH) return;
  const paths = PATH.split(delimiter).filter(path => isAbsolute(path));
  if (!paths.length || which('ko', paths.join(delimiter), cwd) !== ko) return;
  const stateHome = XDG_STATE_HOME || (HOME && isAbsolute(HOME) ? join(HOME, '.local/state') : '');
  if (!isAbsolute(stateHome) || resolve(stateHome) !== stateHome) return;
  let executable: string;
  try { executable = realpathSync(ko); } catch { return; }
  const facts = { ko: executable, KO_SOCKET, KO_PANE: pane, KO_PANE_TOKEN };
  return (id: string) => {
    const life = new AbortController();
    let client: ReturnType<typeof paneClient>;
    try {
      client = paneClient(facts, { stateHome, name: `koa:${id}`, title: 'Koa', description: 'Use dashboard tools from a Koa session.', signal: life.signal });
    } catch { return; }
    return {
      close() { life.abort(); return client.close(); },
      tools: [
        defineTool({
          name: 'kodb_search',
          description: 'Find service tools by name or description. An empty query lists all tools.',
          parameters: obj({ query: opt(str({ description: 'Text to find in the tool catalog.' })) }),
          replay: 'safe',
          async execute({ query }, _api, { abortSignal }) {
            return result(await (await client.get(abortSignal)).search(query ?? '', { signal: abortSignal }));
          },
        }),
        defineTool({
          name: 'kodb_describe',
          description: 'Get the description and input and output JSON Schemas for one tool. Check the input before calling the tool.',
          parameters: obj({ name }),
          replay: 'safe',
          async execute({ name }, _api, { abortSignal }) {
            checkToolName(name);
            return result(await (await client.get(abortSignal)).describe(name, { signal: abortSignal }));
          },
        }),
        defineTool({
          name: 'kodb_call',
          description: 'Call a service tool as this Koa session. The tool can change data. Do not retry a write if its outcome is unknown.',
          parameters: obj({ name, args: obj({}, { open: true, description: 'Arguments that match the input schema. Use {} for no arguments.' }) }),
          replay: 'unsafe',
          async execute({ name, args }, _api, { abortSignal }) {
            checkToolName(name);
            if (!isJsonValue(args) || args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid service tool arguments.');
            return result(await (await client.get(abortSignal)).call(name, args, { signal: abortSignal }));
          },
        }),
      ],
    };
  };
}
