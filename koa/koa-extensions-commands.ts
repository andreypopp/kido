import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { BuildSystemPromptOptions, ExtensionCommandContext, ExtensionRuntime, RegisteredCommand } from '@earendil-works/pi-coding-agent';
import { recordUsage } from '@earendil-works/pi-durable';
import type { Bound, Command, HostActions, PluginMessage, Session } from './koa-contract.ts';
import { json, LABEL, type AgentPlan, type CommandActions, type Contexts, type History, type Link, type Notices, type Plugin, type ReplacedSessionContext, type Source } from './koa-extensions-context.ts';
import type { Tools } from './koa-extensions-tools.ts';
import type { Sdk } from './koa-sdk.ts';
import { contentText, errorText, mintId } from './text.ts';

type Opened = Parameters<HostActions['newSession']>[0];
type Content = PluginMessage['content'];

const USAGE = 'usage';
// The context that withSession() of a plugin gets, by the agent that opened.
const replaced = new WeakMap<Bound, (path: string) => ReplacedSessionContext>();

const sendUserMessage = async (session: Session, content: Content, options: Parameters<ReplacedSessionContext['sendUserMessage']>[1]): Promise<void> => {
  const images = typeof content === 'string' ? [] : content.filter(block => block.type === 'image');
  await session.submit({ id: mintId(), type: 'user', mode: options?.deliverAs ?? 'prompt', text: contentText(content, '\n'), images, ...(options?.expandPromptTemplates ? {} : { literal: true as const }) });
};
const sendMessage = async (session: Session, { customType, content = '', display, details }: Parameters<ReplacedSessionContext['sendMessage']>[0], options: Parameters<ReplacedSessionContext['sendMessage']>[1]): Promise<void> => {
  const value = json(details), deliverAs = options?.deliverAs ?? 'steer';
  if (deliverAs === 'nextTurn' || (session.working ? options?.triggerTurn === false : !options?.triggerTurn)) await session.append(customType, value ?? null, content, display);
  else await session.submit({ id: mintId(), type: 'custom', mode: session.working ? deliverAs : 'prompt', customType, content, display, ...(value === undefined ? {} : { details: value }) });
};

type Commands = ReturnType<typeof createCommands>;
// The commands of the plugins, with the actions that only a command can ask of the host.
export function createCommands({ plugins, plan, link, notices: { once, noHost }, contextFor }: { plugins(): readonly Plugin[]; plan: Pick<AgentPlan, 'cwd' | 'host'>; link: Link; notices: Notices; contextFor: Contexts['contextFor'] }) {
  const { live, current, conversationOf } = link;
  const commandActions = (source: Source): CommandActions => {
    const refused = { cancelled: true }, hostFor = (name: string) => { current(source, name); return plan.host; };
    const opened = (use: ((ctx: ReplacedSessionContext) => Promise<void>) | undefined): Opened | undefined => use && (async bound => {
      const context = replaced.get(bound);
      if (!context) throw new Error('The new session has no plugins.');
      await use(context(source.path));
    });
    return {
      getSystemPromptOptions: () => live<BuildSystemPromptOptions>(source, 'ctx.getSystemPromptOptions', { cwd: plan.cwd }, session => session.systemPrompt().options),
      waitForIdle: () => live(source, 'ctx.waitForIdle', Promise.resolve(), async session => (await conversationOf(session)).waitForIdle(BACKGROUND_CONTEXT)),
      async newSession(options) {
        if (options?.setup) once(`${source.name} gives setup() to ctx.newSession. koa cannot call it: it needs pi's session manager, which a durable session does not have.`);
        if (options?.parentSession) once(`${source.name} gives parentSession to ctx.newSession. koa does not store it.`);
        const host = hostFor('ctx.newSession');
        if (host) return host.newSession(opened(options?.withSession));
        noHost(source, 'ctx.newSession');
        return refused;
      },
      async fork(id, options) {
        const entry = Number(id);
        if (!Number.isSafeInteger(entry)) throw new Error(`${id} is not the id of an entry.`);
        const host = hostFor('ctx.fork');
        if (host) return host.fork(entry, { position: options?.position ?? 'before' }, opened(options?.withSession));
        noHost(source, 'ctx.fork');
        return refused;
      },
      async switchSession(file, options) {
        const host = hostFor('ctx.switchSession');
        if (host) return host.switchSession(file, opened(options?.withSession));
        noHost(source, 'ctx.switchSession');
        return refused;
      },
      async navigateTree() {
        once(`${source.name} uses ctx.navigateTree. koa cannot do it: a session has no branches.`);
        return refused;
      },
      async reload() { const host = hostFor('ctx.reload'); if (host) await host.reload(); else noHost(source, 'ctx.reload'); },
    };
  };

  // As pi, commands of one name get a number.
  const named = () => {
    const all = plugins().flatMap(({ source, extension }) => [...extension.commands.values()].map(command => ({ source, command })));
    return all.map((item, index) => {
      const same = (list: typeof all) => list.filter(({ command }) => command.name === item.command.name).length;
      return { ...item, invocation: same(all) > 1 ? `${item.command.name}:${same(all.slice(0, index)) + 1}` : item.command.name };
    });
  };

  const commands = (): Command[] => {
    return named().map(({ source, invocation, command: { name, description = '' } }) => {
      const current = (): RegisteredCommand | undefined => plugins().find(plugin => plugin.source === source)?.extension.commands.get(name);
      return {
        name: invocation, description,
        async complete(prefix) {
          return (await current()?.getArgumentCompletions?.(prefix) ?? []).map(({ value, label, description }) => ({ value, label, ...(description ? { description } : {}) }));
        },
        async run(args, dialogs) {
          try { await current()?.handler(args, contextFor<ExtensionCommandContext>(source, undefined, dialogs, commandActions(source))); }
          catch (error) { dialogs.notify(`${source.name}: /${name}: ${errorText(error)}`, 'error'); }
        },
      };
    });
  };
  // From now on withSession() of another agent's plugin can get the context of this agent.
  const follow = (bound: Bound): void => {
    replaced.set(bound, path => {
      const source = plugins().find(({ source }) => source.path === path)?.source;
      if (!source) throw new Error('The new session does not have this plugin.');
      const closed = () => Promise.reject(new Error('The session is closed.'));
      return contextFor<ReplacedSessionContext>(source, undefined, undefined, {
        ...commandActions(source),
        sendMessage: (message, options) => live(source, 'ctx.sendMessage', closed, session => () => sendMessage(session, message, options))(),
        sendUserMessage: (content, options) => live(source, 'ctx.sendUserMessage', closed, session => () => sendUserMessage(session, content, options))(),
      });
    });
  };
  return { named, commands, follow };
}

// The calls of the `pi` object that need an open session.
export function createActions(sdk: Sdk, { plugins, plan, link, save, notices: { failed }, definitions, named, changed }: {
  plugins(): readonly Plugin[]; plan: Pick<AgentPlan, 'modelRegistry' | 'settings'>; link: Link; save: History['save']; notices: Notices; definitions: Tools['definitions']; named: Commands['named']; changed(): void;
}) {
  const { live, act, level } = link;
  return (source: Source): Partial<ExtensionRuntime> => {
    const tools = () => plugins().flatMap(({ extension }) => [...extension.tools.values()]);
    const hostTools = () => link.state.type !== 'live' ? [] : link.state.session.tools.filter(({ name }) => !definitions().has(name)).map(({ name, description, parameters, deferred }) => ({
      name, description, parameters, exposure: deferred ? 'deferred' as const : 'direct' as const, sourceInfo: sdk.pi.createSyntheticSourceInfo(`builtin:${name}`, { source: 'builtin' }),
    }));
    return {
      sendUserMessage: (content, options) => act(source, 'pi.sendUserMessage', session => sendUserMessage(session, content, options)),
      sendMessage: (message, options) => act(source, 'pi.sendMessage', session => sendMessage(session, message, options)),
      appendEntry(customType, data) {
        act(source, 'pi.appendEntry', () => save(customType, data));
      },
      // Session.usage() counts what is in the usage of durable.
      appendUsage(spent) {
        act(source, 'pi.appendUsage', async ({ harness }) => {
          const { provider, model, usage } = spent, conversation = link.conversationId;
          if (conversation === undefined) throw new Error('The session has no conversation.');
          await harness.commit(tx => recordUsage(tx, conversation, 'models', `${provider}/${model}`, usage), BACKGROUND_CONTEXT);
          await save(USAGE, spent);
        });
      },
      setLabel: (targetId, label) => act(source, 'pi.setLabel', () => save(LABEL, { targetId, label })),
      setModel: async next => {
        if (!plan.modelRegistry.hasConfiguredAuth(next)) return false;
        return live(source, 'pi.setModel', Promise.resolve(false), async session => { await session.setModel(next); return true; });
      },
      getThinkingLevel: () => level(source, 'pi.getThinkingLevel'),
      setThinkingLevel: level => act(source, 'pi.setThinkingLevel', session => session.setThinking(level)),
      setSessionName: name => act(source, 'pi.setSessionName', session => session.setName(name)),
      getSessionName: () => link.state.type === 'live' ? link.state.session.store.facts().name : undefined,
      getSettings: () => plan.settings.getSettings(),
      getAllTools: () => [...hostTools(), ...tools().map(({ definition: { name, description, parameters, outputSchema, promptGuidelines, reachesTools, namespace, annotations, exposure = 'direct' }, sourceInfo }) => ({ ...(namespace ? { namespace } : {}), ...(annotations ? { annotations } : {}), name, description, parameters, outputSchema, promptGuidelines, reachesTools, exposure, sourceInfo }))],
      getActiveTools: () => link.state.type === 'live' ? link.state.session.tools.flatMap(({ name, active }) => active ? [name] : []) : [],
      setActiveTools: names => act(source, 'pi.setActiveTools', session => session.setActiveTools(names)),
      getCommands() {
        const { prompts, skills }: Pick<Session, 'prompts' | 'skills'> = link.state.type === 'live' ? link.state.session : { prompts: [], skills: [] };
        return [
          ...named().map(({ invocation, command: { description, sourceInfo } }) => ({ name: invocation, description, source: 'extension' as const, sourceInfo })),
          ...prompts.map(({ name, description, sourceInfo }) => ({ name, description, source: 'prompt' as const, sourceInfo })),
          ...skills.map(({ name, description, sourceInfo }) => ({ name: `skill:${name}`, description, source: 'skill' as const, sourceInfo })),
        ];
      },
      refreshTools: changed,
      // pi names an event of the bus events:<channel>.
      reportError: ({ event, error }) => failed(source, event.replace(/^events:/, 'the event '), error),
    };
  };
}
