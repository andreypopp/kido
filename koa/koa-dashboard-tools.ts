import { realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { isJsonValue } from '@earendil-works/chord/json';
import { DEFAULT_MAX_BYTES } from '@earendil-works/pi-coding-agent';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { nul, union } from '@earendil-works/pi-schema';
import type { SqlResult } from '../webview/app/tools/data-client.ts';
import type { ToolName } from '../webview/app/tools/definitions.ts';
import { isToolName } from '../webview/app/tools/invoke-wire.ts';
import { paneClient } from '../webview/app/tools/pane-client.ts';
import { NoBrokerError } from '../webview/app/tools/pane.ts';
import { arr, bool, defineTool, num, obj, opt, str } from './extension/index.ts';
import type { HostFacts } from './koa-agents.ts';
import { which } from './koa-child.ts';

export const SERVICE = 'service';
export const NO_DASHBOARD = 'No dashboard runs in this ko session. Start "koapp dashboard" in this session.';
export const MAX_QUERY_ROWS = 2000;

const output = (text: string) => ({ output: [{ type: 'text' as const, text }] });
const result = (value: unknown) => output(JSON.stringify(value));
const name = str({ description: 'The full tool name, for example calendar.list.' });

function checkToolName(value: string): asserts value is ToolName {
  if (!isToolName(value)) throw new Error('Invalid service tool name.');
}

// SqlResult has no column list: the names come from the first row.
const columnsOf = ({ rows }: SqlResult): string[] => Object.keys(rows[0] ?? {});

export function queryText(query: SqlResult): string {
  const { rows, rowCount } = query, columns = columnsOf(query), shown: string[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (shown.length === MAX_QUERY_ROWS) break;
    const text = JSON.stringify(columns.map(column => row[column]));
    bytes += Buffer.byteLength(text) + 1;
    if (bytes > DEFAULT_MAX_BYTES) break;
    shown.push(text);
  }
  const json = `{"columns":${JSON.stringify(columns)},"rows":[${shown.join(',')}],"rowCount":${rowCount}}`;
  const left = rows.length - shown.length;
  return left ? `${json}\n${shown.length} of ${rows.length} rows shown, ${left} left out. For a read, use LIMIT or select fewer columns. Do not run a write again to see them.` : json;
}

export type DashboardAgentTools = { close(): Promise<void>; tools: ToolRegistration[] };

export function dashboardTools({ ko, env, cwd, pane, runtime, insideKo }: HostFacts): ((id: string) => DashboardAgentTools | undefined) | undefined {
  const { KO_SOCKET, KO_PANE_TOKEN, XDG_STATE_HOME, HOME, PATH } = env;
  if (!ko || !insideKo || runtime || !pane || pane !== env.KO_PANE || !KO_SOCKET || !KO_PANE_TOKEN || !PATH) return;
  const paths = PATH.split(delimiter).filter(path => isAbsolute(path)), searched = paths.join(delimiter);
  if (!paths.length || which('ko', searched, cwd) !== ko) return;
  const stateHome = XDG_STATE_HOME || (HOME && isAbsolute(HOME) ? join(HOME, '.local/state') : '');
  if (!isAbsolute(stateHome) || resolve(stateHome) !== stateHome) return;
  let executable: string;
  try { executable = realpathSync(ko); } catch { return; }
  const facts = { ko: executable, KO_SOCKET, KO_PANE: pane, KO_PANE_TOKEN };
  return (id: string) => {
    if (!which('koapp', searched, cwd)) return;
    const life = new AbortController();
    let client: ReturnType<typeof paneClient>;
    try {
      client = paneClient(facts, { stateHome, name: `koa:${id}`, title: 'Koa', description: 'Use dashboard tools from a Koa session.', signal: life.signal });
    } catch { return; }
    const dashboard = async (signal: AbortSignal | undefined) => {
      try { return await client.get(signal); } catch (error) {
        if (error instanceof NoBrokerError) throw new Error(NO_DASHBOARD, { cause: error });
        throw error;
      }
    };
    return {
      close() { life.abort(); return client.close(); },
      tools: [
        defineTool({
          name: `${SERVICE}_search`,
          description: 'Find tools of the services in this project\'s koapp dashboard. An empty query lists all.',
          parameters: obj({ query: opt(str({ description: 'Text to find in the tool catalog.' })) }),
          replay: 'safe',
          async execute({ query }, _api, { abortSignal }) {
            return result(await (await dashboard(abortSignal)).search(query ?? '', { signal: abortSignal }));
          },
        }),
        defineTool({
          name: `${SERVICE}_describe`,
          description: `Get the input and output JSON Schema of a service tool. Do this before ${SERVICE}_call.`,
          parameters: obj({ name }),
          replay: 'safe',
          async execute({ name }, _api, { abortSignal }) {
            checkToolName(name);
            return result(await (await dashboard(abortSignal)).describe(name, { signal: abortSignal }));
          },
        }),
        defineTool({
          name: `${SERVICE}_call`,
          description: 'Call a service tool. It can change data. Do not repeat a call with an unknown outcome.',
          parameters: obj({ name, args: obj({}, { open: true, description: 'Arguments that match the input schema. Use {} for no arguments.' }) }),
          replay: 'unsafe',
          async execute({ name, args }, _api, { abortSignal }) {
            checkToolName(name);
            if (!isJsonValue(args) || args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid service tool arguments.');
            return result(await (await dashboard(abortSignal)).call(name, args, { signal: abortSignal }));
          },
        }),
        defineTool({
          name: 'data_query',
          description: 'Run one SQL statement on the dashboard\'s data; it can change data, but prefer a service tool for a change if there is one. Do not repeat a write with an unknown outcome.',
          parameters: obj({ sql: str(), params: opt(arr(union([nul(), bool(), num(), str()]))) }),
          replay: 'unsafe',
          async execute({ sql, params }, _api, { abortSignal }) {
            return output(queryText(await (await dashboard(abortSignal)).execute(sql, params, { signal: abortSignal })));
          },
        }),
      ],
    };
  };
}
