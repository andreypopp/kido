import type { Session } from './koa-contract.ts';
import type { Sdk } from './koa-sdk.ts';
import type { CompletionCommand, CommandAction, CommandResult } from './koa-records.ts';
import { slashCommand } from './prompt.ts';

const SUPPORTED = ['model', 'thinking', 'compact', 'session', 'copy', 'name', 'resume', 'new', 'quit', 'reload', 'restart', 'login', 'logout', 'trust', 'messages'] as const;
type Action = typeof SUPPORTED[number] | 'refuse';
type Builtin = CompletionCommand & { action: Action };
type Model = NonNullable<Session['model']>;
const OWN: Partial<Record<Action, string>> = { reload: 'Reload all agents, extensions, settings and pages in this koa process; work continues', restart: 'Restart all agents in this koa process now and continue their work', messages: 'Show the notices of this session' };
export function commandCatalog(slashCommands: Sdk['slashCommands']) {
  const entries = [...slashCommands, ...['debug', 'arminsayshi', 'dementedelves'].map(name => ({ name, description: 'Not available in koa' }))];
  const catalog: Builtin[] = [...SUPPORTED.flatMap(name => { const description = OWN[name]; return description ? [{ name, description }] : entries.filter(value => value.name === name); }), ...entries.filter(value => !SUPPORTED.some(name => name === value.name))].map(value => ({ name: value.name, description: value.description, source: 'builtin', action: SUPPORTED.find(name => name === value.name) ?? 'refuse' }));
  return { catalog, completion: catalog.filter(value => value.action !== 'refuse') };
}

export function parseCommand(text: string, catalog: readonly Builtin[]): { command: Builtin; args: string } | undefined {
  const match = slashCommand(text);
  const command = match && catalog.find(value => value.name === match[1]);
  return command ? { command, args: match?.[2]?.trim() ?? '' } : undefined;
}

export async function dispatchCommand(input: NonNullable<ReturnType<typeof parseCommand>>, host: {
  models(): readonly Model[];
  findModel: Sdk['findExactModelReferenceMatch'];
  name(): string;
  setName(name: string): Promise<void>;
  notify(text: string, level: 'info' | 'warning' | 'error'): void;
  stats(): Promise<Extract<CommandResult, { type: 'session' }>>;
  lastAssistantText(): Promise<string | undefined>;
  outcome(result: CommandResult): void;
  compact(instructions?: string): void;
  thinking(level: string): Promise<void>;
  setModel(model: Model): Promise<void>;
  login(command: 'login' | 'logout', args: string): void;
  trust(): void;
}): Promise<CommandAction | { type: 'reload' } | { type: 'restart' }> {
  const { command, args } = input;
  switch (command.action) {
    case 'refuse': host.notify(`/${command.name} is not available in koa`, 'warning'); break;
    case 'model': {
      const model = args ? host.findModel(args, [...host.models()]) : undefined;
      if (!model) return { type: 'picker', kind: 'model', search: args };
      await host.setModel(model); break;
    }
    case 'thinking':
      if (!args) return { type: 'picker', kind: 'thinking', search: '' };
      await host.thinking(args); break;
    case 'compact': host.compact(args || undefined); break;
    case 'session': host.outcome(await host.stats()); break;
    case 'copy': {
      const text = await host.lastAssistantText();
      if (text) return { type: 'copy', text };
      return { type: 'warning', text: 'No assistant response to copy.' };
    }
    case 'name': {
      if (args) { await host.setName(args); host.notify('Session name set: ' + args, 'info'); }
      else host.notify(host.name() ? 'Session name: ' + host.name() : 'Usage: /name <name>', host.name() ? 'info' : 'warning');
      break;
    }
    case 'resume': case 'new': return { type: 'session', kind: command.action };
    case 'quit': return { type: 'quit' };
    case 'reload': return { type: 'reload' };
    case 'restart': return { type: 'restart' };
    case 'login': case 'logout': host.login(command.action, args); break;
    case 'trust': host.trust(); break;
    case 'messages': return { type: 'messages' };
  }
  return { type: 'none' };
}
