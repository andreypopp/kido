import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineExtension, defineTool, hook, ToolTask, type Extension, type ToolHookCall, type ToolRegistration } from '@earendil-works/pi-durable';
import { CODEMODE_TOOL_NAME } from '@earendil-works/pi-durable/codemode';
import { createToolSearchTool, TOOL_SEARCH_TOOL_NAME } from '@earendil-works/pi-durable/tool-search';
import { createMcpToolName, isMcpInputSchemaDeclarable, mcpNamespace, mcpServerSummary, type Tool } from '@earendil-works/pi-mcp';
import type { Command, Dialogs, LoadMcp, Problem } from './koa-contract.ts';
import { loadSdk, programName, type McpLibrary, type McpToolDefinition } from './koa-sdk.ts';
import { errorText } from './text.ts';

type Connection = InstanceType<McpLibrary['McpServerConnection']>;
type Entry = Connection['entry'];
type Exposure = ReturnType<McpLibrary['getMcpToolExposure']>;
type Listing = { tools: Tool[]; hasResources: boolean; instructions?: string };
type StartServers = (tool: string, signal?: AbortSignal) => Promise<void>;
type McpServers = Parameters<LoadMcp>[0]['plugins']['mcpServers'] & { onCall?(start: StartServers): () => void };
type Server = {
  entry: Entry; namespace: string; file: string; connection: Connection; uses: number;
  listing?: Listing; attempt?: Promise<void>; failure?: { at: number; message: string }; idle?: NodeJS.Timeout; closing?: Promise<void>;
};

const USAGE = 'Usage: /mcp, /mcp login [server], /mcp logout [server], /mcp reconnect [server]';
const DESCRIPTION_CHARS = 250;
const comparable = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
const enabled = (server: Server) => server.entry.config.enabled !== false;
const exposureOf = (server: Server): Exposure => server.entry.config.exposure ?? 'codemode';
const exposures = (server: Server) => new Set([exposureOf(server), ...Object.values(server.entry.config.toolExposure ?? {})]);
const reach = { codemode: { callers: ['tools'] }, deferred: { deferred: true }, direct: {} } as const satisfies Record<Exclude<Exposure, 'hidden'>, Pick<ToolRegistration, 'callers' | 'deferred'>>;

async function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try { return await Promise.race([promise, aborted.promise]); } finally { signal.removeEventListener('abort', abort); }
}

function durableTool(definition: McpToolDefinition, exposure: Exclude<Exposure, 'hidden'>): ToolRegistration {
  return defineTool({
    name: definition.name, description: definition.description, parameters: definition.parameters,
    structuredOutputSchema: definition.outputSchema, ...reach[exposure],
    async execute(args: object, api, context) {
      const result = await definition.execute(api.callId, args, context.abortSignal, update => {
        for (const block of update.content) if (block.type === 'text') api.output(`${block.text}\n`);
      });
      return {
        output: result.content, details: result.details, ...(result.structuredContent === undefined ? {} : { structuredOutput: result.structuredContent }),
        ...(result.isError ? { isError: true } : {}),
      };
    },
  });
}

function readListing(file: string): Listing | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
}

export async function loadMcp({ agentDir, cwd, trusted, plugins }: Parameters<LoadMcp>[0],
  { openUrl, idleMs = 600_000, connectMs = 60_000, startMs = 10_000 }: { openUrl?(url: string): void; idleMs?: number; connectMs?: number; startMs?: number } = {}): ReturnType<LoadMcp> {
  const library = await (await loadSdk()).mcp();
  const config = library.loadMcpConfig({ agentDir, cwd, projectTrusted: trusted });
  const storeDir = join(agentDir, programName, 'mcp');
  const problems: Problem[] = config.errors.map(error => {
    const path = [join(agentDir, 'mcp.json'), config.projectConfig].find(path => path && error.startsWith(`${path}: `));
    return path ? { path, message: error.slice(path.length + 2) } : { path: storeDir, message: error };
  });
  const credentials = new library.McpOAuthCredentialStore(new library.FileAuthStorageBackend(join(agentDir, 'mcp-auth.json')), agentDir);
  const log = new library.McpServerLog(join(agentDir, 'mcp.log'));
  const listeners = new Set<(extension: Extension) => void>();
  const lifetime = new AbortController();
  const closes: Promise<unknown>[] = [];
  let overridden: string[] = [];

  function connectionOf(entry: Entry): Connection {
    return new library.McpServerConnection({
      entry, cwd, credentials, log, createTransport: library.createDefaultTransport,
      providerToken: async provider => (await plugins.models.getAuth(provider).catch(() => undefined))?.auth.apiKey,
      onTools: connection => {
        const server = servers.find(server => server.connection === connection);
        if (!server) return;
        const listing: Listing = { tools: connection.tools, hasResources: connection.hasResources, ...(connection.instructions ? { instructions: connection.instructions } : {}) };
        const text = JSON.stringify(listing);
        if (text === JSON.stringify(server.listing)) return;
        server.listing = listing;
        publish(server);
        try {
          mkdirSync(storeDir, { recursive: true, mode: 0o700 });
          const temporary = `${server.file}.${randomUUID()}`;
          writeFileSync(temporary, text, { mode: 0o600 });
          renameSync(temporary, server.file);
        } catch (error) { problems.push({ path: server.file, message: errorText(error) }); }
      },
    });
  }

  function serverOf(entry: Entry): Server {
    const { enabled: _enabled, exposure: _exposure, toolExposure: _toolExposure, description: _description, timeout: _timeout, ...identity } = entry.config;
    const file = join(storeDir, `${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}.json`);
    return { entry, namespace: mcpNamespace(entry.name), file, connection: connectionOf(entry), uses: 0, listing: readListing(file) };
  }

  let servers: Server[] = config.servers.map(serverOf);

  async function hold<T>(server: Server, signal: AbortSignal | undefined, run: (connection: Connection) => Promise<T>): Promise<T> {
    server.uses++;
    clearTimeout(server.idle);
    try {
      if (server.closing) await abortable(server.closing, signal);
      if (!servers.includes(server)) throw Error(`MCP server "${server.entry.name}" is closed`);
      return await run(server.connection);
    } finally {
      server.uses--;
      if (!server.uses && servers.includes(server)) server.idle = setTimeout(() => {
        server.closing = server.connection.close();
        server.connection = connectionOf(server.entry);
      }, idleMs).unref();
    }
  }

  const use = <T>(server: Server, signal: AbortSignal | undefined, run: (connection: Connection) => Promise<T>) => hold(server, signal, async connection => {
    await abortable(connection.getClient(), signal);
    return run(connection);
  });

  function list(server: Server): Promise<void> {
    return server.attempt ??= use(server, lifetime.signal, async () => {}).catch(error => {
      if (lifetime.signal.aborted) return;
      server.failure = { at: Date.now(), message: errorText(error) };
      publish(server);
    }).finally(() => { server.attempt = undefined; });
  }

  const withResources = () => servers.filter(server => enabled(server) && server.listing?.hasResources && exposureOf(server) !== 'hidden');

  function toolExposure(server: Server, tool: Tool): Exposure {
    const exposure = library.getMcpToolExposure(server.entry.config, tool.name);
    return exposure === 'hidden' || isMcpInputSchemaDeclarable(tool.inputSchema) ? exposure : 'codemode';
  }

  function serverExtension(server: Server) {
    const { entry, listing } = server;
    const summary = mcpServerSummary(entry.config.description, listing?.instructions);
    const namespace = {
      name: server.namespace, aliases: [entry.name], description: summary.length > DESCRIPTION_CHARS ? `${summary.slice(0, DESCRIPTION_CHARS - 1).trimEnd()}…` : summary,
      ...(listing?.instructions ? { instructions: listing.instructions } : {}), ...(listing || server.failure ? {} : { pending: true }),
    };
    const plain = (listing?.tools ?? []).map(tool => createMcpToolName(entry.name, tool.name));
    return defineExtension({ name: server.namespace, namespace, tools: (listing?.tools ?? []).flatMap(tool => {
      const exposure = toolExposure(server, tool);
      if (exposure === 'hidden') return [];
      return [durableTool(library.createMcpToolDefinition({
        server: entry.name, tool, namespace, exposure: 'direct', timeoutMs: server.connection.timeoutMs,
        name: createMcpToolName(entry.name, tool.name, name => plain.indexOf(name) !== plain.lastIndexOf(name)),
        getClient: async () => ({ callTool: (name, args, options) => use(server, options.signal, connection => connection.callTool(name, args, options)) }),
        readableResources: () => withResources().includes(server),
      }), exposure)];
    }) });
  }

  function unlisted(call: ToolHookCall, listed: ReadonlySet<Server>): Server[] {
    const waiting = servers.filter(server => enabled(server) && !listed.has(server));
    if (call.name === TOOL_SEARCH_TOOL_NAME) return waiting.filter(server => exposures(server).has('deferred'));
    if (resourceTools().some(tool => tool.name === call.name)) return waiting.filter(server => exposureOf(server) !== 'hidden');
    if (call.name !== CODEMODE_TOOL_NAME) return [];
    const script = comparable(String(call.arguments.code));
    const names = (server: Server) => script.includes(comparable(server.namespace));
    // A script can compute the name of a tool.
    return servers.some(names) || !script.includes('mcp') ? waiting.filter(names) : waiting;
  }

  const unlistedOf = (tool: string) => servers.filter(server => enabled(server) && !server.listing && tool.startsWith(`${server.namespace}__`));

  const startServers: StartServers = async (tool, signal) => {
    const waiting = unlistedOf(tool);
    if (!waiting.length) return;
    const late = AbortSignal.timeout(connectMs);
    await abortable(Promise.all(waiting.map(list)), signal ? AbortSignal.any([signal, late]) : late).catch(error => { if (!late.aborted || signal?.aborted) throw error; });
  };

  function resourceTools(): ToolRegistration[] {
    const reached = new Set(withResources().map(exposureOf));
    const exposure = (['direct', 'codemode', 'deferred'] as const).find(exposure => reached.has(exposure));
    if (!exposure) return [];
    return library.createMcpResourceToolDefinitions({ exposure, servers: () => withResources().map(server => ({
      name: server.entry.name, timeoutMs: server.connection.timeoutMs,
      resourcesPage: (cursor, options) => use(server, options.signal, connection => connection.resourcesPage(cursor, options)),
      resourceTemplatesPage: (cursor, options) => use(server, options.signal, connection => connection.resourceTemplatesPage(cursor, options)),
      allResources: options => use(server, options.signal, connection => connection.allResources(options)),
      allResourceTemplates: options => use(server, options.signal, connection => connection.allResourceTemplates(options)),
      readResource: (uri, options) => use(server, options.signal, connection => connection.readResource(uri, options)),
    })) }).map(definition => durableTool(definition, exposure));
  }

  const sharedExtension = () => {
    // A call keeps the extensions of its start, so its hooks must know the servers of that time.
    const listed = new Set(servers.filter(server => server.listing));
    return defineExtension({
      name: 'mcp',
      tools: [...(servers.some(server => enabled(server) && exposures(server).has('deferred')) ? [createToolSearchTool()] : []), ...resourceTools()],
      hooks: [hook(ToolTask, {
        // The phase of a call keeps the tools of its start. A sleep runs the phase again when an extension is installed.
        async beforeTool(call, api, context) {
          const servers = unlisted(call, listed);
          if (!servers.length) return undefined;
          const asked = await api.memo('koa.mcp', Date.now(), context);
          const waiting = servers.filter(({ failure }) => !failure || failure.at < asked);
          for (const server of waiting) if (!server.listing) void list(server);
          const installing = servers.some(server => server.listing), until = asked + connectMs + (installing ? 1_000 : 0);
          return (installing || waiting.length) && Date.now() < until ? { sleep: { until } } : undefined;
        },
        afterTool(call, result) {
          // Durable refuses a call of a missing tool before beforeTool.
          const missing = result.diagnostics?.some(({ code }) => code === 'tool_unavailable');
          const servers = missing ? unlistedOf(call.name) : unlisted(call, listed);
          return servers.length ? { ...result, diagnostics: [...(result.diagnostics ?? []), ...servers.map(({ entry, failure }) => ({
            severity: 'error' as const, message: failure?.message ?? `MCP server "${entry.name}" is still connecting`,
          }))] } : undefined;
        },
      })],
    });
  };

  function emit(...extensions: Extension[]): void {
    for (const listener of listeners) for (const extension of extensions) listener(extension);
  }

  const publish = (server: Server) => emit(serverExtension(server), sharedExtension());

  async function start(started: readonly Server[]): Promise<void> {
    const direct = started.filter(server => enabled(server) && !server.listing && exposures(server).has('direct'));
    if (!direct.length) return;
    const listed = Promise.all(direct.map(async server => {
      await list(server);
      if (server.failure) problems.push({ path: server.entry.source, message: server.failure.message });
    }));
    const late = AbortSignal.timeout(startMs);
    await abortable(listed, late).catch(error => { if (!late.aborted) throw error; });
  }

  function end(server: Server): void {
    clearTimeout(server.idle);
    closes.push(Promise.all([server.closing, server.connection.close()]));
  }

  function register(): Server[] {
    const registered = plugins.mcpServers.list();
    const configured = (name: string) => config.servers.find(entry => mcpNamespace(entry.name) === mcpNamespace(name));
    overridden = registered.flatMap(({ name, extensionPath }) => {
      const entry = configured(name);
      return entry ? [`"${name}" registered by ${extensionPath} is overridden by "${entry.name}" in ${entry.source}`] : [];
    });
    const entries = registered.filter(({ name }) => !configured(name)).map(({ name, config, extensionPath }): Entry => ({ name, config, source: extensionPath, scope: 'extension' }));
    const same = (a: Entry, b: Entry) => a.name === b.name && JSON.stringify(a.config) === JSON.stringify(b.config);
    const removed = servers.filter(server => server.entry.scope === 'extension' && !entries.some(entry => same(entry, server.entry)));
    const added = entries.filter(entry => !servers.some(server => same(entry, server.entry))).map(serverOf);
    servers = [...servers.filter(server => !removed.includes(server)), ...added];
    for (const server of removed) {
      end(server);
      emit(defineExtension({ name: server.namespace }));
    }
    emit(...added.filter(enabled).map(serverExtension), sharedExtension());
    return added;
  }

  register();
  const unsubscribe = plugins.mcpServers.onChange(() => { void start(register()); });
  const mcpServers: McpServers = plugins.mcpServers, offCall = mcpServers.onCall?.(startServers);
  await start(servers);

  function stateOf(server: Server): string {
    const { state, tools } = server.connection;
    if (!enabled(server)) return 'disabled';
    if (state === 'needs-auth') return `needs sign-in, run /mcp login ${server.entry.name}`;
    if (state === 'connected') return `connected, ${tools.length} tools`;
    if (state === 'connecting' && !server.uses) return `starts at the first use${server.listing ? `, ${server.listing.tools.length} tools` : ''}`;
    return state === 'disconnected' ? 'disconnected, reconnects on next call' : state;
  }

  function status(): string {
    const lines = servers.map(server => {
      const { error, state } = server.connection;
      return `${server.entry.name}: ${stateOf(server)} (${exposureOf(server)})${error && state !== 'connected' ? `\n    ${error.replaceAll('\n', '\n    ')}` : ''}`;
    });
    lines.push(...config.errors.map(error => `config error: ${error}`), ...overridden.map(line => `overridden: ${line}`));
    return lines.join('\n') || `No MCP servers configured. Add them to ${join(agentDir, 'mcp.json')} or .pi/mcp.json.`;
  }

  const oauth = (server: Server) => enabled(server) && server.connection.oauthUrl !== undefined;

  async function pick(name: string | undefined, ui: Dialogs, eligible: (server: Server) => boolean, preferred: (server: Server) => boolean, none: string): Promise<Server | undefined> {
    if (name) {
      const server = servers.find(server => server.entry.name === name);
      if (server && eligible(server)) return server;
      ui.notify(server ? none : `No MCP server named "${name}".`, 'error');
      return undefined;
    }
    const candidates = servers.filter(eligible), first = candidates.filter(preferred);
    if (!candidates.length) ui.notify(none, 'info');
    if (candidates.length < 2) return candidates[0];
    if (first.length === 1) return first[0];
    const choice = await ui.select('MCP server', candidates.map(server => server.entry.name));
    return candidates.find(server => server.entry.name === choice);
  }

  const login = (server: Server, ui: Dialogs) => hold(server, lifetime.signal, async connection => {
    const { name } = server.entry, serverUrl = connection.oauthUrl;
    if (!serverUrl) return;
    // The refused connection gives the challenge, which names the scope and the authorization server.
    if (connection.state !== 'needs-auth') await connection.getClient().catch(() => {});
    try {
      await library.signInMcpServer({
        serverUrl, store: credentials.forServer(name, serverUrl), settings: connection.oauthSettings(), challenge: connection.challenge, signal: lifetime.signal,
        prompt: {
          showAuthorizationUrl(url) {
            ui.notify(`Sign in to MCP server "${name}" in your browser:\n${url.href}`, 'info');
            (openUrl ?? library.openBrowser)(url.href);
          },
          promptForRedirectUrl: signal => ui.input(`Waiting for sign-in to "${name}". If the browser cannot reach this machine, paste the URL it was redirected to.`, 'http://127.0.0.1:.../callback?code=...', { signal }),
        },
      });
    } catch (error) {
      if (lifetime.signal.aborted) return;
      if (error instanceof library.McpSignInCancelledError) ui.notify('Sign-in cancelled.', 'info');
      else ui.notify(`Sign-in failed: ${errorText(error)}`, 'error');
      return;
    }
    connection.challenge = undefined;
    await connection.reconnect().then(
      () => ui.notify(`Signed in to MCP server "${name}" (${connection.tools.length} tools).`, 'info'),
      error => ui.notify(`Signed in, but ${errorText(error)}`, 'error'),
    );
  });

  const command: Command = {
    name: 'mcp',
    description: 'Show MCP servers, sign in, sign out and reconnect',
    async complete(prefix) {
      const [action = '', name, ...rest] = prefix.trimStart().split(/\s+/);
      const actions = ['login', 'logout', 'reconnect'];
      if (name === undefined) return actions.filter(item => item.startsWith(action)).map(item => ({ value: `${item} `, label: item }));
      if (rest.length || !actions.includes(action)) return [];
      return servers.filter(action === 'reconnect' ? enabled : oauth).filter(server => server.entry.name.startsWith(name))
        .map(server => ({ value: `${action} ${server.entry.name}`, label: server.entry.name, description: stateOf(server) }));
    },
    async run(args, ui) {
      const [action, name, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      if (rest.length) return ui.notify(USAGE, 'warning');
      const noOauth = 'No enabled MCP server uses OAuth. Only HTTP servers without an Authorization header do.';
      switch (action) {
        case undefined: return ui.notify(status(), 'info');
        case 'login': {
          const server = await pick(name, ui, oauth, server => server.connection.state === 'needs-auth', noOauth);
          return server && login(server, ui);
        }
        case 'logout': {
          const server = await pick(name, ui, oauth, server => server.connection.state === 'connected', noOauth);
          const url = server?.connection.oauthUrl;
          if (!server || !url) return;
          const removed = credentials.remove(server.entry.name, url);
          await hold(server, lifetime.signal, connection => connection.signOut());
          return ui.notify(removed ? `Signed out of MCP server "${server.entry.name}".` : `No stored credentials for MCP server "${server.entry.name}".`, 'info');
        }
        case 'reconnect': {
          const server = await pick(name, ui, enabled, server => server.connection.state === 'failed' || server.connection.state === 'disconnected', 'No enabled MCP server to reconnect.');
          if (!server) return;
          return hold(server, lifetime.signal, connection => connection.reconnect()).then(
            () => ui.notify(`Reconnected to MCP server "${server.entry.name}" (${stateOf(server)}).`, 'info'),
            error => ui.notify(errorText(error), 'error'),
          );
        }
        default: return ui.notify(USAGE, 'warning');
      }
    },
  };

  return {
    command, problems,
    get codemode() {
      return config.autoEnableCodemode !== false && servers.some(server => enabled(server)
        && (exposures(server).has('codemode') || server.listing?.tools.some(tool => toolExposure(server, tool) === 'codemode')));
    },
    get extensions() { return [sharedExtension(), ...servers.filter(enabled).map(serverExtension)]; },
    onExtension(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async close() {
      const open = servers;
      servers = [];
      unsubscribe();
      offCall?.();
      lifetime.abort();
      open.forEach(end);
      await Promise.all(closes);
    },
  };
}
