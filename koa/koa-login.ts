import type { Dialogs, Session } from './koa-contract.ts';
import { errorText } from './text.ts';

type ModelRuntime = import('@earendil-works/pi-coding-agent').ModelRuntime;
type Runtime = Pick<ModelRuntime, 'login' | 'logout' | 'refresh' | 'listCredentials' | 'getProviders' | 'getProviderAuthStatus' | 'getRegisteredProviderConfig' | 'getAvailableSnapshot'>;
type Provider = ReturnType<Runtime['getProviders']>[number];
type Method = Parameters<Runtime['login']>[1];
type Interaction = Parameters<Runtime['login']>[2];
type Prompt = Parameters<Interaction['prompt']>[0];
type Named = { id: string; name: string };
type Page = { url: string; message?: string; code?: string };
export type LoginDialogs = Pick<Dialogs, 'select' | 'input' | 'notify' | 'setStatus'> & {
  model(): Session['model'];   // of the session that asked; none when it cannot answer a prompt
  search(title: string, labels: string[], options: { signal: AbortSignal }): Promise<string | undefined>;
  secret(title: string, placeholder: string | undefined, options: { signal: AbortSignal }): Promise<string | undefined>;
  browser(title: string, page: Page, options: { signal: AbortSignal }): Promise<void>;   // ends when the dialog closes
  wait(title: string, message: string, options: { signal: AbortSignal }): Promise<void>;   // the same
  paste(title: string, page: { url: string; message: string; placeholder?: string }, options: { signal: AbortSignal }): Promise<string | undefined>;
};
export type LoginCommand = 'login' | 'logout';

const LOGOUT_MS = 15_000, REFRESH_MS = 15_000;
const CANCELLED = 'Login cancelled';
const SHORTEST_PART = 8;

// The providers with an open login or logout. One host serves several panes.
const open = new Set<string>();

const labelOf = ({ id, name }: Named): string => id === name ? id : `${name} · ${id}`;
const sorted = <T extends Named>(providers: readonly T[]): T[] => [...providers].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

function matching<T extends Named>(providers: readonly T[], text: string): T[] {
  const wanted = text.trim().toLowerCase(), ids = providers.filter(({ id }) => id.toLowerCase() === wanted);
  return ids.length ? ids : providers.filter(({ name }) => name.toLowerCase() === wanted);
}

async function choose<T>(ask: LoginDialogs['search'], title: string, rows: readonly { label: string; value: T }[], signal: AbortSignal): Promise<T | undefined> {
  const labels = rows.map(({ label }, index) => rows.findIndex(row => row.label === label) === index ? label : `${label} (${index + 1})`);
  const answer = await ask(title, labels, { signal });
  return answer === undefined ? undefined : rows[labels.indexOf(answer)]?.value;
}

// A provider can put an answer into its error, also a part of a pasted address and in the form of a URL.
function createRedaction() {
  const secrets = new Set<string>();
  return {
    add(answer: string) {
      const parts = answer.split(/[\s?#&=]+/).filter(part => part.length >= SHORTEST_PART);
      for (const part of [answer.trim(), ...parts]) for (const form of [part, encodeURIComponent(part), new URLSearchParams(`v=${part}`).get('v')]) if (form) secrets.add(form);
    },
    clean: (text: string): string => [...secrets].sort((a, b) => b.length - a.length).reduce((text, secret) => text.replaceAll(secret, '…'), text),
  };
}

export function createLogins({ runtime, openUrl, deviceId, offline, loggedIn }: {
  runtime(): Promise<Runtime>; openUrl(url: string): Promise<void>; deviceId(): string; offline(): boolean; loggedIn(provider: string): Promise<void>;
}) {
  let life = new AbortController();

  const isFallback = (models: Runtime, { id }: Named): boolean => models.getProviderAuthStatus(id).source === 'fallback';
  const methodsOf = (models: Runtime, provider: Provider): Method[] => [
    ...(provider.auth.oauth ? ['oauth' as const] : []),
    // For the literal key of an extension pi makes an API key login that cannot help.
    ...(provider.auth.apiKey?.login && !isFallback(models, provider) ? ['api_key' as const] : []),
  ];
  const withLogin = (models: Runtime): Provider[] => sorted(models.getProviders().filter(provider => methodsOf(models, provider).length));
  const stored = async (models: Runtime, signal?: AbortSignal) => {
    const credentials = await models.listCredentials({ signal }), providers = models.getProviders();
    return sorted(credentials.map(({ providerId: id, type }) => ({ id, name: providers.find(provider => provider.id === id)?.name ?? id, type })));
  };

  // The argument can hold a key, so no text repeats a part of it.
  function named<T extends Named>(command: LoginCommand, providers: readonly T[], args: string, ui: LoginDialogs): T[] | undefined {
    const found = matching(providers, args);
    if (found.length) return found;
    const [first] = matching(providers, args.split(/\s+/)[0]);
    ui.notify(first ? `Give only the provider: /${command} ${first.id}.${command === 'login' ? ' koa asks for the key in its own field.' : ''}` : `No such provider. /${command} shows the list.`, 'warning');
    return undefined;
  }

  async function only(provider: Named, ui: LoginDialogs, run: () => Promise<void>): Promise<void> {
    if (open.has(provider.id)) return ui.notify(`A login to ${provider.name} is already open.`, 'warning');
    open.add(provider.id);
    try { await run(); } finally { open.delete(provider.id); }
  }

  async function attempt(models: Runtime, provider: Provider, ui: LoginDialogs, outer: AbortSignal): Promise<void> {
    const { id, name } = provider, title = `Log in to ${name}`;
    const own = new AbortController(), ended = new AbortController(), signal = AbortSignal.any([outer, own.signal]), step = AbortSignal.any([signal, ended.signal]);
    const redaction = createRedaction();
    let method: Method | undefined, asking = 0, idle: AbortController | undefined, page: Page | undefined, waiting = `Waiting for ${name}…`, url: string | undefined, failure: Error | undefined;

    const web = (address: string): string => {
      const parsed = URL.canParse(address) ? new URL(address) : undefined;
      if (parsed?.protocol === 'https:' || parsed?.protocol === 'http:') return parsed.href;
      failure = Error('The provider gave an address that is not a web page');
      own.abort();
      throw failure;
    };
    // What is open while the login asks nothing. It is the only way to cancel then.
    const rest = () => {
      idle?.abort();
      idle = undefined;
      if (asking || step.aborted || method !== 'oauth' && !page) return;
      const closed = idle = new AbortController(), options = { signal: AbortSignal.any([step, closed.signal]) };
      void (page ? ui.browser(title, page, options) : ui.wait(title, waiting, options)).then(() => { if (!closed.signal.aborted && !step.aborted) own.abort(); });
    };
    const answerOf = async (prompt: Prompt, signal: AbortSignal): Promise<string | undefined> => {
      const message = redaction.clean(prompt.message);
      switch (prompt.type) {
        case 'text': {
          const answer = await ui.input(message, prompt.placeholder, { signal });
          if (answer && answer.trim().length >= SHORTEST_PART) redaction.add(answer);   // a short one is a name or a domain
          return answer;
        }
        case 'select': return choose(ui.select, message, prompt.options.map(({ id, label, description }) => ({ label: description ? `${label} - ${description}` : label, value: id })), signal);
        case 'secret': {
          const answer = await ui.secret(message, prompt.placeholder, { signal });
          if (answer !== undefined) redaction.add(answer);
          if (answer?.trim() === '') throw Error('No key was given');
          return answer?.trim();
        }
        case 'manual_code': {
          const answer = await (url === undefined ? ui.input(message, prompt.placeholder, { signal }) : ui.paste(title, { url, message, placeholder: prompt.placeholder }, { signal }));
          if (answer !== undefined) redaction.add(answer);
          return answer;
        }
      }
    };
    const interaction: Interaction = {
      signal,
      async prompt(prompt) {
        asking++;
        page = undefined;
        rest();
        try {
          const answer = await answerOf(prompt, prompt.signal ? AbortSignal.any([step, prompt.signal]) : step);
          if (answer !== undefined) return answer;
          if (!prompt.signal?.aborted) own.abort();
          throw Error(CANCELLED);
        } finally { asking--; rest(); }
      },
      notify(event) {
        if (step.aborted) return;
        switch (event.type) {
          case 'auth_url':
            url = web(event.url);
            page = { url, message: event.instructions };
            rest();
            void openUrl(url).catch(() => {});
            break;
          case 'device_code':
            page = { url: web(event.verificationUri), message: 'Open the page and enter this code.', code: event.userCode };
            rest();
            break;
          case 'progress':
            waiting = redaction.clean(event.message);
            if (!page) rest();
            break;
          case 'info': ui.notify([redaction.clean(event.message), ...(event.links ?? []).map(({ url, label }) => label ? `${label}: ${web(url)}` : web(url))].join('\n'), 'info'); break;
        }
      },
    };

    try {
      const methods = methodsOf(models, provider);
      method = methods.length === 1 ? methods[0] : await choose(ui.select, `Select authentication method for ${name}:`, methods.map(value => ({ value, label: value === 'oauth' ? provider.auth.oauth?.loginLabel ?? 'Sign in with an account' : 'Sign in with an API key' })), step);
      if (!method) { if (!outer.aborted) ui.notify(`${CANCELLED}.`, 'info'); return; }
      const done = method === 'oauth' ? provider.auth.oauth?.signedInLabel ?? `Logged in to ${name}` : `Saved API key for ${name}`;
      const type = async () => (await models.listCredentials()).find(({ providerId }) => providerId === id)?.type, before = await type();
      rest();
      try { await models.login(id, method, interaction, { getDeviceId: deviceId }); }
      catch (error) {
        if (outer.aborted) return;
        // pi can write auth.json and then still report the cancel.
        const late = own.signal.aborted && await type() === method && before !== method;
        if (late || error instanceof Error && error.name === 'CredentialSynchronizationError') ui.notify(`${done}, but its models could not be updated: ${own.signal.aborted ? 'the cancel came after the save' : redaction.clean(errorText(error instanceof Error && error.cause || error))}\n/reload reads them again.`, 'warning');
        else if (!failure && (own.signal.aborted || errorText(error) === CANCELLED)) ui.notify(`${CANCELLED}.`, 'info');
        else ui.notify(`Login to ${name} failed: ${redaction.clean(errorText(failure ?? error))}`, 'error');
        return;
      }
      ended.abort();
      let problem: string | undefined;
      if (provider.refreshModels) {
        ui.setStatus('login', `Reading the models of ${name}…`);
        problem = await models.refresh({ providers: [id], allowNetwork: !offline(), signal: AbortSignal.any([outer, AbortSignal.timeout(REFRESH_MS)]) })
          .then(({ aborted, errors }) => aborted ? 'the provider did not answer in time' : errors.size ? errorText([...errors.values()][0]) : undefined, errorText);
      }
      await loggedIn(id);
      if (outer.aborted) return;
      const used = ui.model(), count = models.getAvailableSnapshot().filter(model => model.provider === id).length;
      ui.notify(`${done} · ${count} ${count === 1 ? 'model' : 'models'} in /model. ${used ? `This session uses ${used.provider}/${used.id}.` : 'This session has no model.'}`, 'info');
      if (problem !== undefined) ui.notify(`The model list of ${name} could not be refreshed: ${redaction.clean(problem)}`, 'warning');
    } finally {
      ended.abort();
      ui.setStatus('login', undefined);
    }
  }

  async function login(args: string, ui: LoginDialogs, signal: AbortSignal): Promise<void> {
    const models = await runtime(), able = withLogin(models);
    let choices = able;
    if (args) {
      const found = named('login', models.getProviders(), args, ui);
      if (!found) return;
      choices = able.filter(provider => found.includes(provider));
      const [first] = found;
      if (!choices.length) return ui.notify(isFallback(models, first) ? `${first.name} brings its own login. See the documentation of its extension.` : `${first.name} is configured outside koa (${first.auth.apiKey?.name ?? 'ambient credentials'}).`, 'info');
    } else if (!choices.length) return ui.notify('No login providers available.', 'info');
    const provider = args && choices.length === 1 ? choices[0]
      : await choose(ui.search, 'Log in to a provider', choices.map(value => ({ value, label: labelOf(value) + (models.getProviderAuthStatus(value.id).configured ? ' ✓' : '') })), signal);
    if (provider) await only(provider, ui, () => attempt(models, provider, ui, signal));
  }

  function remaining(models: Runtime, id: string): string {
    const { configured, source, label } = models.getProviderAuthStatus(id);
    if (!configured) return '';
    const byExtension = models.getRegisteredProviderConfig(id)?.apiKey !== undefined;
    switch (source) {
      case 'models_json_key': return ' The key in models.json still counts.';
      case 'models_json_command': return byExtension ? ' The key of its extension still counts.' : ' The key in models.json still counts.';
      case 'fallback': return ' The key of its extension still counts.';
      case 'environment': return label && /^[A-Z][A-Z0-9_]*$/.test(label) ? ` The environment variable ${label} still counts.` : ` The environment still configures it${label ? ` (${label})` : ''}.`;
      default: return ' It is still configured.';
    }
  }

  async function logout(args: string, ui: LoginDialogs, signal: AbortSignal): Promise<void> {
    const models = await runtime(), credentials = await stored(models, signal);
    let choices = credentials;
    if (args) {
      const found = named('logout', [...credentials, ...models.getProviders().filter(({ id }) => !credentials.some(credential => credential.id === id))], args, ui);
      if (!found) return;
      choices = credentials.filter(credential => found.includes(credential));
      if (!choices.length) return ui.notify(`No stored credential for ${found[0].name}.`, 'info');
    } else if (!choices.length) return ui.notify('No stored credentials to remove. /logout only removes credentials saved by /login; environment variables and models.json config are unchanged.', 'info');
    const chosen = args && choices.length === 1 ? choices[0] : await choose(ui.search, 'Log out of a provider', choices.map(value => ({ value, label: labelOf(value) })), signal);
    if (chosen) await only(chosen, ui, async () => {
      const { id, name, type } = chosen, done = type === 'oauth' ? `Logged out of ${name}.` : `Removed the stored API key for ${name}.`;
      try { await models.logout(id, { signal: AbortSignal.any([signal, AbortSignal.timeout(LOGOUT_MS)]) }); }
      catch (error) {
        if (signal.aborted) return;
        if (error instanceof Error && error.name === 'CredentialSynchronizationError') ui.notify(`${done} But its models could not be updated: ${errorText(error.cause ?? error)}\n/reload reads them again.`, 'warning');
        else ui.notify(`Logout of ${name} failed: ${errorText(error)}`, 'error');
        return;
      }
      if (!signal.aborted) ui.notify(done + remaining(models, id), 'info');
    });
  }

  return {
    async complete(command: LoginCommand, prefix: string): Promise<{ value: string; label: string; description?: string }[]> {
      if (command === 'logout' && !prefix) return [];   // Enter takes the first row, which would be a logout
      const models = await runtime(), wanted = prefix.toLowerCase();
      return (command === 'login' ? withLogin(models) : await stored(models)).filter(({ id, name }) => id.toLowerCase().startsWith(wanted) || name.toLowerCase().startsWith(wanted)).map(({ id, name }) => {
        const description = [...(name === id ? [] : [name]), ...(command === 'login' && models.getProviderAuthStatus(id).configured ? ['✓'] : [])].join(' ');
        return { value: id, label: id, ...(description && { description }) };
      });
    },
    async run(command: LoginCommand, args: string, ui: LoginDialogs, signal: AbortSignal): Promise<void> {
      const outer = AbortSignal.any([signal, life.signal]);
      try { await (command === 'login' ? login : logout)(args, ui, outer); }
      catch (error) { if (!outer.aborted) ui.notify(`/${command}: ${errorText(error)}`, 'error'); }
    },
    // The open logins end without a notice. A later one can start.
    end(): void {
      life.abort();
      life = new AbortController();
    },
  };
}
