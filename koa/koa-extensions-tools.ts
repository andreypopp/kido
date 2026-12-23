import { isDeepStrictEqual } from 'node:util';
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Message } from '@earendil-works/pi-ai';
import type { ExtensionToolContext, ToolCallEventResult, ToolDefinition, ToolExposure, ToolResultEventResult } from '@earendil-works/pi-coding-agent';
import { hook, LiveDoc, ToolTask, type HookApi, type JsonObject, type TaskId, type ToolExecutionApi, type ToolExecutionResult, type ToolHookCall, type ToolRegistration } from '@earendil-works/pi-durable';
import type { Plugins } from './koa-contract.ts';
import { json, type Contexts, type Link, type Notices, type Plugin, type Source } from './koa-extensions-context.ts';
import { contentText, errorText } from './text.ts';

export type PromptedTool = ToolRegistration & { promptSnippet?: string; promptGuidelines?: string[]; defaultActive?: false };   // defaultActive: closed until setActiveTools() names it
export type StartServers = Parameters<Plugins['mcpServers']['onCall']>[0];
export type Tools = ReturnType<typeof createTools>;
type Decision = { block?: string; terminate?: true; arguments?: JsonObject };
type Outcome = Awaited<ReturnType<ExtensionToolContext['executeTool']>>;
type HookAgent = Awaited<ReturnType<HookApi['agent']>>;

const EXPOSURE: Record<Exclude<ToolExposure, 'hidden'>, Pick<ToolRegistration, 'callers' | 'deferred'>> = {
  direct: {}, 'model-only': { callers: ['model'] }, codemode: { callers: ['tools'] }, deferred: { deferred: true },
};

// durable gives afterTool also the calls that did not run.
const REFUSED = new Set(['blocked', 'tool_unavailable', 'invalid_arguments']);
const GUARDED = 'koa.tool_call';

const jsonObject = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value));

// The tools of the plugins as tools of durable, with the events and the guards of each call.
export function createTools({ plugins, link, notices: { once, failed }, contextFor, emit, startServers }: {
  plugins(): readonly Plugin[]; link: Link; notices: Notices; contextFor: Contexts['contextFor']; emit: Contexts['emit']; startServers: StartServers;
}) {
  // By the task of the tool that calls, then by the task of the nested call: durable does not give the output for the model to the caller.
  const nested = new Map<TaskId, Map<TaskId, ToolExecutionResult>>();
  const definitions = () => {
    const byName = new Map<string, { source: Source; definition: ToolDefinition }>();
    for (const { source, extension } of plugins()) for (const [name, { definition }] of extension.tools) if (!byName.has(name)) byName.set(name, { source, definition });
    return byName;
  };
  const toolCalls = async (api: ToolExecutionApi, context: Context): Promise<Pick<ExtensionToolContext, 'tools' | 'executeTool'>> => {
    const results = new Map<TaskId, ToolExecutionResult>();
    nested.set(api.taskId, results);
    let made = 0;
    const executeTool: ExtensionToolContext['executeTool'] = async (name, args, { signal, onUpdate } = {}) => {
      let id = api.callId, input: JsonObject = {};
      const failure = (error: string): Outcome => ({ toolCall: { type: 'toolCall', id, name, arguments: input }, result: { content: [{ type: 'text', text: error }], details: {} }, isError: true });
      let stop = () => {};
      try {
        input = jsonObject(args ?? {});
        if (signal?.aborted) return failure('Operation aborted');
        // The key that durable gives: the position of the call.
        id = `${api.callId}/${++made}`;
        // durable refuses a tool that is not there before a hook can wait for its server.
        await startServers(name, AbortSignal.any([context.abortSignal, signal].filter(signal => signal !== undefined)));
        if (signal?.aborted) return failure('Operation aborted');
        const { taskId, result } = await api.executeTool(name, input, context, { wait: false });
        const abort = () => { if (link.state.type === 'live') link.state.session.harness.abortTask(taskId, BACKGROUND_CONTEXT).catch(() => {}); };
        const detached = new AbortController();
        stop = () => { signal?.removeEventListener('abort', abort); detached.abort(); };
        if (signal?.aborted) abort();
        signal?.addEventListener('abort', abort, { once: true });
        if (onUpdate) {
          let shown: unknown;
          const watch = await api.watchDoc(LiveDoc, api.conversationId, withAbortSignal(detached.signal, context));
          watch?.start(async call => {
            const slot = call.kind === 'value' ? call.value.nestedTools?.find(slot => slot.taskId === taskId) : undefined, { output, details } = slot ?? {};
            if (detached.signal.aborted || (output === undefined && details === undefined) || isDeepStrictEqual(shown, { output, details })) return;
            shown = { output, details };
            onUpdate({ content: [{ type: 'text', text: output ?? '' }], details });
          });
        }
        const { structuredOutput, structured, isError, details, diagnostics, usage, durationMs } = await result(context);
        const { output, control } = results.get(taskId) ?? {}, content = typeof output === 'string' ? [{ type: 'text' as const, text: output }] : [...output ?? []];
        if (isError && !content.length) content.push({ type: 'text', text: diagnostics.filter(({ severity }) => severity === 'error').map(({ message }) => message).join('\n') });
        return {
          toolCall: { type: 'toolCall', id, name, arguments: input }, isError, ...(durationMs === undefined ? {} : { durationMs }),
          result: { content, details, ...(structured ? { structuredContent: structuredOutput } : {}), ...(usage ? { usage } : {}), ...(control?.terminate ? { terminate: true } : {}) },
        };
      } catch (error) { return failure(context.abortSignal?.aborted || signal?.aborted ? 'Operation aborted' : errorText(error)); }
      finally { stop(); }
    };
    const tools = (await api.agent(context)).callable.map(({ name, description, parameters, structuredOutputSchema }) => ({
      name, label: definitions().get(name)?.definition.label ?? name, description, parameters, ...(structuredOutputSchema ? { outputSchema: structuredOutputSchema } : {}),
      async execute(_id: string, args: unknown, signal?: AbortSignal, onUpdate?: Parameters<ToolDefinition['execute']>[3]) {
        const { result, isError } = await executeTool(name, args, { ...(signal ? { signal } : {}), ...(onUpdate ? { onUpdate } : {}) });
        return { ...result, isError };
      },
    }));
    return { tools, executeTool };
  };
  const loadoutOf = ({ tools, callable }: HookAgent): Parameters<NonNullable<ToolDefinition['prepareLoadout']>>[0] => {
    const own = definitions(), host = link.state.type === 'live' ? link.state.session.tools : [];
    const shown = ({ name, description, parameters }: Pick<ToolRegistration, 'name' | 'description' | 'parameters'>) => ({
      name, label: own.get(name)?.definition.label ?? name, description, parameters, execute: () => Promise.reject(new Error('Only ctx.executeTool() of a running tool can run a tool.')),
    });
    const offered = new Set(tools.map(({ name }) => name)), reached = new Set(callable.map(({ name }) => name));
    return {
      declared: tools.map(shown), callable: callable.map(shown), registered: [...new Map([...host, ...callable, ...tools].map(tool => [tool.name, shown(tool)])).values()],
      getExposure: name => own.get(name)?.definition.exposure ?? (host.find(tool => tool.name === name)?.deferred ? 'deferred' : !offered.has(name) ? 'codemode' : reached.has(name) ? 'direct' : 'model-only'),
      getNamespace: name => own.get(name)?.definition.namespace, getPromptGuidelines: name => own.get(name)?.definition.promptGuidelines ?? [],
    };
  };
  // The hook runs again only for other tools, so equal requests stay equal for the prompt cache.
  let prepared: { key: unknown; descriptions: Map<string, string>; hidden: Set<string> } | undefined;
  const presented = (messages: readonly Message[], agent: HookAgent): readonly Message[] => {
    const hooks = agent.tools.flatMap(({ name }) => { const found = definitions().get(name); return found?.definition.prepareLoadout ? [found] : []; });
    if (!hooks.length) return messages;
    const key = json([agent.tools, agent.callable].map(tools => tools.map(({ name, description, parameters }) => [name, description, parameters])));
    if (!prepared || !isDeepStrictEqual(prepared.key, key)) {
      const next = prepared = { key, descriptions: new Map<string, string>(), hidden: new Set<string>() }, loadout = loadoutOf(agent);
      for (const { source, definition } of hooks) try {
        const { descriptions = {}, hiddenDeclarations = [] } = definition.prepareLoadout?.(loadout) ?? {};
        for (const [name, text] of Object.entries(descriptions)) next.descriptions.set(name, text);
        for (const name of hiddenDeclarations) next.hidden.add(name);
      } catch (error) { failed(source, 'prepareLoadout', error); }
    }
    const { descriptions, hidden } = prepared;
    return messages.map(message => message.role !== 'system' ? message : {
      ...message,
      ...(message.toolsAdded ? { toolsAdded: message.toolsAdded.filter(({ name }) => !hidden.has(name)).map(tool => ({ ...tool, description: descriptions.get(tool.name) ?? tool.description })) } : {}),
      ...(message.toolsRemoved ? { toolsRemoved: message.toolsRemoved.filter(({ name }) => !hidden.has(name)) } : {}),
    });
  };
  const directCallError = (name: string, agent: HookAgent): string | undefined => {
    for (const tool of agent.tools) {
      const found = definitions().get(tool.name);
      try {
        const text = found?.definition.directCallError?.(name, loadoutOf(agent));
        if (text !== undefined) return text;
      } catch (error) { if (found) failed(found.source, 'directCallError', error); }
    }
  };
  const durableTool = ({ name, description, parameters, prepareArguments, outputSchema, executionMode, constrainedSampling, namespace, defaultActive, promptSnippet, promptGuidelines }: ToolDefinition, exposure: Exclude<ToolExposure, 'hidden'>): PromptedTool => ({
    name, description, parameters: jsonObject(parameters),
    // As in pi, the other exposures are never active, and scripts and tool_search reach them.
    ...EXPOSURE[exposure], ...(defaultActive === false && (exposure === 'direct' || exposure === 'model-only') ? { defaultActive } : {}),
    ...(promptSnippet ? { promptSnippet } : {}), ...(promptGuidelines ? { promptGuidelines } : {}),
    ...(executionMode ? { executionMode } : {}), ...(constrainedSampling ? { constrainedSampling } : {}),
    ...(outputSchema ? { structuredOutputSchema: jsonObject(outputSchema) } : {}),
    ...(namespace ? { namespace: { name: namespace.name, description: namespace.description ?? '', ...(namespace.instructions ? { instructions: namespace.instructions } : {}) } } : {}),
    ...(prepareArguments ? { prepareArguments: (args: unknown): JsonValue => json((definitions().get(name)?.definition.prepareArguments ?? prepareArguments)(structuredClone(args))) ?? null } : {}),
    async execute(args, api, context) {
      const found = definitions().get(name);
      if (!found) throw new Error(`The tool ${name} is not registered any more.`);
      let active = true, shown = '';
      try {
        const result = await found.definition.execute(api.callId, args, context.abortSignal, partial => {
          if (!active) return;
          const text = contentText(partial.content);
          if (!text.startsWith(shown) || partial.content.some(({ type }) => type === 'image')) once(`${found.source.name}: ${name} replaces its partial output or sends an image in it. koa shows only text that grows: durable can only add to the output of a call that runs.`);
          if (text.startsWith(shown) && text !== shown) { api.output(text.slice(shown.length)); shown = text; }
          const details = json(partial.details);
          if (details !== undefined) api.details(details, context).catch(() => {});
        }, contextFor<ExtensionToolContext>(found.source, context.abortSignal, undefined, await toolCalls(api, context)));
        const details = json(result.details);
        if (result.structuredContent !== undefined && !outputSchema) once(`${found.source.name}: ${name} returns structuredContent without an outputSchema. koa cannot use it: durable takes structured output only with its schema.`);
        return {
          output: result.content, ...(details === undefined ? {} : { details }), ...(result.isError ? { isError: true } : {}), ...(result.usage ? { usage: result.usage } : {}),
          ...(outputSchema && result.structuredContent !== undefined ? { structuredOutput: json(result.structuredContent) } : {}), ...(result.terminate ? { control: { terminate: true } } : {}),
        };
      } finally { active = false; nested.delete(api.taskId); }
    },
  });

  const guard = async (call: ToolHookCall, signal: AbortSignal | undefined): Promise<Decision> => {
    const input = structuredClone(call.arguments);
    let refusal: Decision | undefined;
    await emit<ToolCallEventResult>({ type: 'tool_call', toolCallId: call.id, toolName: call.name, input, ...(call.parent ? { parentToolCallId: call.parent.callId } : {}) }, signal, ({ block, reason, terminate }, source) => {
      if (block) refusal = { block: reason || `${source.name} refused the call`, ...(terminate ? { terminate } : {}) };
      return block;
    }, (source, error) => {
      failed(source, 'tool_call', error);
      refusal = { block: errorText(error) };
      return true;
    });
    return refusal ?? (isDeepStrictEqual(input, call.arguments) ? {} : { arguments: jsonObject(input) });
  };

  const calls = hook(ToolTask, {
    // durable calls this again after each wait of the call, for example for an MCP server that connects.
    async beforeTool(call, api, context) {
      const { block, arguments: changed } = await api.memo<Decision>(GUARDED, context) ?? await api.memo<Decision>(GUARDED, await guard(call, context.abortSignal), context);
      return block !== undefined ? { block } : changed && { arguments: changed };
    },
    async afterTool(call, result, api, context) {
      if (result.isError && result.diagnostics?.some(({ code }) => code !== undefined && REFUSED.has(code))) {
        const missing = !call.parent && result.diagnostics.some(({ code }) => code === 'tool_unavailable') ? directCallError(call.name, await api.agent(context)) : undefined;
        if (missing !== undefined) return { ...result, diagnostics: result.diagnostics.map(diagnostic => diagnostic.code === 'tool_unavailable' ? { ...diagnostic, message: missing } : diagnostic) };
        if (!(await api.memo<Decision>(GUARDED, context))?.terminate) return undefined;
        const ending = { ...result, control: { terminate: true } };
        if (call.parent) nested.get(call.parent.taskId)?.set(api.taskId, ending);
        return ending;
      }
      const content = typeof result.output === 'string' ? [{ type: 'text' as const, text: result.output }] : [...result.output ?? []];
      const event = {
        type: 'tool_result' as const, toolCallId: call.id, toolName: call.name, input: structuredClone(call.arguments), content, details: result.details, isError: result.isError === true,
        ...(result.usage ? { usage: result.usage } : {}), ...(result.structuredOutput === undefined ? {} : { structuredContent: result.structuredOutput }), ...(call.parent ? { parentToolCallId: call.parent.callId } : {}),
      };
      let next: ToolExecutionResult | undefined;
      await emit<ToolResultEventResult>(event, context.abortSignal, ({ content, details, structuredContent, isError, usage }) => {
        // As in pi, new content without new structured content drops the old one.
        if (content !== undefined && structuredContent === undefined) { delete event.structuredContent; }
        Object.assign(event, Object.fromEntries(Object.entries({ content, details, structuredContent, isError, usage }).filter(([, value]) => value !== undefined)));
        const { structuredOutput: _, ...others } = next ?? result;
        next = {
          ...others, output: event.content, isError: event.isError, ...(event.usage ? { usage: event.usage } : {}),
          ...(event.details === undefined ? {} : { details: json(event.details) }), ...(event.structuredContent === undefined ? {} : { structuredOutput: event.structuredContent }),
        };
      });
      if (call.parent) nested.get(call.parent.taskId)?.set(api.taskId, next ?? result);
      return next;
    },
  });
  const registrations = () => [...definitions().values()].flatMap(({ definition }) => {
    const exposure = definition.exposure ?? 'direct';
    return exposure === 'hidden' ? [] : [durableTool(definition, exposure)];
  });

  return { definitions, registrations, presented, calls };
}
