import { isRecord, joinDrafts, parseDraftSave, parseDraftText, sameSave } from '../drafts.ts';
import type { Attachment, DraftEdits, Drafts, DraftSave, DraftText } from '../koa-records.ts';
import { isAttachmentFiles } from './attach.ts';

export type Draft = DraftText & { attachments: Attachment[] };
export type DraftPlace = { session: string; view: string };
// base: the save that the page last had from koa. sent: the page's last save, which koa can have without its answer here.
// sends: the prompts without an answer, by send id. restored: the files that only the outbox names.
type Entry = { base?: DraftSave; sent?: DraftSave; dirty: boolean; sends: Map<string, { base?: DraftSave; flying: boolean; prompt: Draft }>; restored?: Attachment[] };
type Shelf = DraftPlace & { entries: Map<string, Entry>; read: 'no' | 'reading' | 'yes'; reading?: Promise<void>; flight?: { names: string[]; done: Promise<void> }; timer?: ReturnType<typeof setTimeout>; since?: number };

const PREFIX = 'koa.drafts.', DELAY_MS = 300, LONGEST_MS = 1000, RETRY_MS = 2000, ANSWER_MS = 600;
const filled = (draft: Draft | undefined): draft is Draft => !!draft && (!!draft.text || !!draft.attachments.length || !!draft.editor);
const atEnd = (draft: Pick<Draft, 'text' | 'attachments'>): Draft => ({ ...draft, selection: { anchor: draft.text.length, head: draft.text.length } });
const same = (one: Pick<Draft, 'text' | 'attachments'>, other: Pick<Draft, 'text' | 'attachments'>) => one.text === other.text && one.attachments.map(({ id }) => id).join() === other.attachments.map(({ id }) => id).join();

// koa has the drafts. localStorage has only what koa did not confirm yet.
export function createDraftStore(host: {
  get(place: DraftPlace, name: string): Draft | undefined;
  put(place: DraftPlace, name: string, draft: Draft | undefined): void;
  move(place: DraftPlace, name: string): void;   // the topic of the draft can have another name now
  ready(place: DraftPlace): boolean;
  read(place: DraftPlace): Promise<{ drafts: Drafts; missing: string[] }>;
  save(place: DraftPlace, save: DraftSave & { drafts: DraftEdits }): Promise<{ others: Drafts }>;
  loaded(place: DraftPlace, missing: string[]): void;
  composed(): Promise<void>;   // the end of a composition
}) {
  const page = crypto.randomUUID(), shelves = new Map<string, Shelf>();
  let revision = 0, answered = () => {};
  // An older koa kept its drafts here in another form.
  try { for (const key of Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))) if (key?.startsWith(PREFIX) && !localStorage.getItem(key)?.startsWith('[')) localStorage.removeItem(key); } catch {}
  const content = (shelf: Shelf, name: string): Draft | undefined => {
    const draft = host.get(shelf, name), prompts = [...shelf.entries.get(name)?.sends.values() ?? []].map(({ prompt }) => prompt);
    const [first, ...others] = [...prompts, ...(filled(draft) && !prompts.some(prompt => same(prompt, draft)) ? [draft] : [])];
    return others.reduce<Draft | undefined>((all, next) => {
      const joined = all && joinDrafts(all, next);
      return !joined || same(joined, all) ? all : atEnd(joined);
    }, first);
  };
  const stored = (session: string): Map<string, unknown> => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(PREFIX + session) ?? 'null');
      if (Array.isArray(value)) return new Map(value.filter(entry => Array.isArray(entry) && typeof entry[0] === 'string'));
    } catch {}
    return new Map();
  };
  const unsaved = (shelf: Shelf, name: string) => !!shelf.entries.get(name)?.dirty || !!shelf.flight?.names.includes(name);
  const outbox = (shelf: Shelf) => {
    const entries = stored(shelf.session);
    for (const [name, { base, sent }] of shelf.entries) if (unsaved(shelf, name)) entries.set(name, { base, sent, draft: content(shelf, name) ?? null }); else entries.delete(name);
    try { if (entries.size) localStorage.setItem(PREFIX + shelf.session, JSON.stringify([...entries])); else localStorage.removeItem(PREFIX + shelf.session); } catch {}
  };
  const entryOf = (shelf: Shelf, name: string): Entry => {
    let entry = shelf.entries.get(name);
    if (!entry) shelf.entries.set(name, entry = { dirty: false, sends: new Map() });
    return entry;
  };
  const shelfOf = (place: DraftPlace): Shelf => {
    let shelf = shelves.get(place.session);
    if (shelf) return shelf;
    shelves.set(place.session, shelf = { ...place, entries: new Map(), read: 'no' });
    for (const [name, value] of stored(place.session)) {
      if (!isRecord(value)) continue;
      const text = parseDraftText(value.draft), { base, sent } = { base: parseDraftSave(value.base), sent: parseDraftSave(value.sent) };
      if (!text && value.draft !== null) continue;
      const restored = isRecord(value.draft) && isAttachmentFiles(value.draft.attachments) ? value.draft.attachments : [];
      shelf.entries.set(name, { ...(base && { base }), ...(sent && { sent }), dirty: true, sends: new Map(), restored });
      if (text && !filled(host.get(shelf, name))) host.put(shelf, name, { ...text, attachments: restored });
    }
    return shelf;
  };
  // What koa has under this name now.
  const take = (shelf: Shelf, name: string, theirs: Drafts[string] | undefined) => {
    const entry = entryOf(shelf, name), known = theirs && { page: theirs.page, revision: theirs.revision };
    const own = !known || known.page === page || sameSave(known, entry.base) || sameSave(known, entry.sent);
    entry.base = known;
    if (entry.sends.size || unsaved(shelf, name) && own) return;
    const mine = host.get(shelf, name);
    if (unsaved(shelf, name) && theirs && filled(mine)) {
      const next = atEnd(joinDrafts(theirs, mine));
      entry.dirty = !same(next, theirs);
      const whole = same(next, mine) ? mine : entry.dirty ? next : theirs;
      if (whole !== mine) host.put(shelf, name, whole);
    } else { entry.dirty = false; if (filled(mine) || theirs) host.put(shelf, name, theirs); }
  };
  const read = (shelf: Shelf): Promise<void> => shelf.read === 'reading' && shelf.reading ? shelf.reading : shelf.reading = readNow(shelf);
  const readNow = async (shelf: Shelf) => {
    if (shelf.read !== 'no') return;
    shelf.read = 'reading';
    try {
      const { drafts, missing } = await host.read(shelf);
      await host.composed();
      if (shelf.read !== 'reading') return;
      shelf.read = 'yes';
      const names = new Set([...Object.keys(drafts), ...shelf.entries.keys()]);
      for (const name of names) take(shelf, name, drafts[name]);
      for (const name of names) if (!shelf.entries.get(name)?.sends.size) host.move(shelf, name);
      outbox(shelf);
      host.loaded(shelf, missing);
      plan(shelf, 0);
    } catch { if (shelf.read === 'reading') { shelf.read = 'no'; plan(shelf, RETRY_MS); } }
  };
  // koa stores a draft without the files that it does not have. Only an outbox names such files.
  const checkFiles = async (shelf: Shelf, names: string[]) => {
    const restored = names.flatMap(name => { const entry = entryOf(shelf, name), files = entry.restored ?? []; delete entry.restored; return files.length ? [{ name, files }] : []; });
    if (!restored.length) return;
    const { drafts } = await host.read(shelf), missing: string[] = [];
    for (const { name, files } of restored) {
      const theirs = drafts[name], mine = host.get(shelf, name);
      if (!mine || theirs?.page !== page) continue;
      const gone = files.filter(({ id }) => mine.attachments.some(file => file.id === id) && !theirs.attachments.some(file => file.id === id));
      if (!gone.length) continue;
      host.put(shelf, name, { ...mine, attachments: mine.attachments.filter(file => !gone.some(({ id }) => id === file.id)) });
      missing.push(...gone.map(({ name }) => name));
    }
    if (missing.length) host.loaded(shelf, missing);
  };
  const save = (shelf: Shelf, all = false): Promise<void> => {
    if (shelf.flight) return shelf.flight.done.then(() => save(shelf, all));
    clearTimeout(shelf.timer); shelf.timer = undefined; shelf.since = undefined;
    const names = [...shelf.entries].flatMap(([name, entry]) => entry.dirty && (all || !entry.sends.size) ? [name] : []);
    if (shelf.read !== 'yes' || !names.length) return Promise.resolve();
    const made = { page, revision: ++revision }, drafts: DraftEdits = {}, full = new Set<string>();
    for (const name of names) {
      const entry = entryOf(shelf, name), draft = content(shelf, name);
      drafts[name] = { draft: draft ? { ...draft, attachments: draft.attachments.map(({ id }) => id) } : null, ...(entry.base && { base: entry.base }) };
      if (draft) full.add(name);
      entry.sent = made;
    }
    outbox(shelf);
    for (const name of names) entryOf(shelf, name).dirty = false;
    const done = host.save(shelf, { ...made, drafts }).then(async ({ others }) => {
      if (Object.keys(others).length) await host.composed();
      shelf.flight = undefined;
      for (const name of names) {
        const entry = entryOf(shelf, name), other = others[name];
        if (other) { entry.dirty = true; take(shelf, name, other); }
        else { entry.base = full.has(name) ? made : undefined; if (entry.sends.size) entry.dirty = true; }
      }
      void checkFiles(shelf, names.filter(name => !others[name])).catch(() => {});
    }, () => {
      shelf.flight = undefined;
      for (const name of names) entryOf(shelf, name).dirty = true;
      return 'failed' as const;
    }).then(failed => { outbox(shelf); plan(shelf, failed ? RETRY_MS : DELAY_MS); });
    shelf.flight = { names, done };
    return done;
  };
  const plan = (shelf: Shelf, delay = DELAY_MS) => {
    if (![...shelf.entries.values()].some(entry => entry.dirty && !entry.sends.size) && shelf.read === 'yes') return;
    clearTimeout(shelf.timer);
    shelf.since ??= Date.now();
    shelf.timer = setTimeout(() => {
      shelf.timer = shelf.since = undefined;
      // The next 'ready' reads again.
      if (!host.ready(shelf)) return;
      if (shelf.read === 'yes') void save(shelf); else void read(shelf);
    }, delay === DELAY_MS ? Math.min(delay, Math.max(0, shelf.since + LONGEST_MS - Date.now())) : delay);
  };
  return {
    shelve(place: DraftPlace) { shelfOf(place); },
    open(place: DraftPlace) { const shelf = shelfOf(place); if (shelf.read === 'no') void read(shelf); else plan(shelf); },
    // A new feed, of one view or of all: another page can have changed the drafts.
    reconnected(view?: string) { for (const shelf of shelves.values()) if (view === undefined || shelf.view === view) shelf.read = 'no'; },
    changed(place: DraftPlace, name: string, delay?: number) {
      const shelf = shelfOf(place);
      entryOf(shelf, name).dirty = true;
      outbox(shelf); plan(shelf, delay);
    },
    // Until the answer the draft keeps the prompt with its id, and koa removes the save that the prompt names.
    send(place: DraftPlace, name: string, prompt?: Draft & { resend: { sendId: string } }): DraftSave | undefined {
      const shelf = shelfOf(place), entry = entryOf(shelf, name), { base } = entry;
      if (prompt) { entry.sends.set(prompt.resend.sendId, { base, prompt, flying: !!shelf.flight?.names.includes(name) }); entry.dirty = true; outbox(shelf); }
      return base;
    },
    sent(place: DraftPlace, name: string, sendId: string, accepted: boolean) {
      const shelf = shelfOf(place), entry = entryOf(shelf, name), send = entry.sends.get(sendId);
      if (!send) return;
      entry.sends.delete(sendId);
      const gone = accepted && !send.flying && !shelf.flight?.names.includes(name) && sameSave(entry.base, send.base);
      if (gone) entry.base = undefined;
      entry.dirty = !gone || !!content(shelf, name);
      outbox(shelf); plan(shelf, 0); answered();
    },
    async flush() {
      await Promise.all([...shelves.values()].map(async shelf => {
        // A feed that opens during the read ends it.
        for (let tries = 0; tries < 2 && shelf.read !== 'yes' && [...shelf.entries.values()].some(({ dirty }) => dirty) && host.ready(shelf); tries++) await read(shelf);
        await save(shelf, true);
      }));
    },
    // Before the end of koa: an answer that comes in time tells which text stays.
    async stop() {
      const open = () => [...shelves.values()].some(({ entries }) => [...entries.values()].some(({ sends }) => sends.size));
      const end = new Promise<void>(resolve => { setTimeout(resolve, ANSWER_MS); answered = () => { if (!open()) resolve(); }; });
      if (open()) await end;
      await this.flush();
    },
    drop(session: string) {
      const shelf = shelves.get(session);
      if (!shelf) return;
      clearTimeout(shelf.timer); shelves.delete(session);
      try { localStorage.removeItem(PREFIX + session); } catch {}
    },
  };
}
