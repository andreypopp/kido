import { ATTACHMENT_LIMITS } from '../koa-records.ts';
import { fetchJSON } from './http.ts';
import { preview } from './preview.ts';
import { mountChips } from './chips.tsx';
import type { Attachment } from '../koa-records.ts';

type Chip = { key: number; owner: AttachmentState; controller: AbortController; state: { type: 'pending'; name: string; id?: string } | { type: 'ready'; file: Attachment } | { type: 'refused'; name: string; reason: string } };
const sizeLabel = (size: number) => size >= 1048576 ? (size / 1048576).toFixed(size >= 10 * 1048576 ? 0 : 1) + ' MB' : size >= 1024 ? Math.ceil(size / 1024) + ' KB' : size + ' B';

export type AttachmentState = { chips: Chip[] };
let nextKey = 0;
export function attachmentState(files: readonly Attachment[] = []): AttachmentState { const owner: AttachmentState = { chips: [] }; owner.chips = files.map(file => ({ key: nextKey++, owner, controller: new AbortController(), state: { type: 'ready', file } })); return owner; }
export const attachmentBusy = (state: AttachmentState): boolean => state.chips.some(chip => chip.state.type === 'pending');
export const attachmentFiles = (state: AttachmentState): Attachment[] => state.chips.flatMap(chip => chip.state.type === 'ready' ? [chip.state.file] : []);
export const isAttachmentFiles = (value: unknown): value is Attachment[] => Array.isArray(value) && value.every(file => typeof file === 'object' && file !== null && typeof file.id === 'string' && typeof file.name === 'string' && typeof file.path === 'string' && Number.isFinite(file.size) && (file.kind === 'file' || file.kind === 'image' && typeof file.mimeType === 'string' && (file.width === undefined || Number.isFinite(file.width)) && (file.height === undefined || Number.isFinite(file.height))));
const COMMAND_REFUSAL = 'a command takes no attachments';

export function attach(host: HTMLElement, changed: () => void, refusal: () => 'command' | 'editing' | undefined, resolve: (key?: string) => AttachmentState) {
  let current = resolve(), chips = current.chips;
  const renderChips = mountChips(host);
  let rendered = '';
  let timer: ReturnType<typeof setTimeout> | undefined, hover = false, depth = 0, transient = '';
  const layout = () => {
    const command = refusal() === 'command';
    if (!command && transient === COMMAND_REFUSAL) transient = '';
    const text = command && chips.length ? COMMAND_REFUSAL : transient;
    const signature = JSON.stringify([command, text, chips.map(chip => [chip.key, chip.state.type === 'pending' ? ['pending', chip.state.name] : chip.state])]);
    if (signature === rendered) return;
    rendered = signature;
    renderChips(chips.map(chip => {
      const state = chip.state, file = state.type === 'ready' ? state.file : undefined;
      return {
        key: chip.key, icon: file?.kind === 'image' ? { image: '/attachments/' + file.id } : 'file' as const,
        name: file?.name ?? (state.type === 'ready' ? '' : state.name),
        detail: state.type === 'refused' ? state.reason : file ? sizeLabel(file.size) : '',
        pending: state.type === 'pending', tone: command || state.type === 'refused' ? 'error' as const : 'rest' as const,
        open: file ? (target: HTMLElement) => preview('/attachments/' + file.id, target, file.kind, changed, file.name, file.size) : undefined,
        remove: () => remove(chip),
      };
    }), text);
    host.hidden = chips.length === 0 && !text;
  };
  const refresh = () => { layout(); changed(); };
  const hovering = (value: boolean) => { if (hover !== value) { hover = value; changed(); } };
  const beginDrop = () => { clearTimeout(timer); transient = ''; depth = 0; hovering(false); refresh(); };
  const refuse = (message: string) => { transient = message; clearTimeout(timer); timer = setTimeout(() => { transient = ''; refresh(); }, 4000); refresh(); };
  const notify = () => { if (refusal() === 'command') refuse(COMMAND_REFUSAL); };
  const deleteFile = (id: string) => { void fetchJSON(`/attachments/${id}/delete`).catch(() => {}); };
  const remove = (chip: Chip, erase = true) => {
    const index = chips.indexOf(chip); if (index < 0) return;
    chips.splice(index, 1); chip.controller.abort();
    const id = chip.state.type === 'ready' ? chip.state.file.id : chip.state.type === 'pending' ? chip.state.id : undefined;
    if (erase && id) deleteFile(id);
    refresh();
  };
  const create = (state: Chip['state']) => {
    const chip: Chip = { key: nextKey++, owner: current, controller: new AbortController(), state };
    chips.push(chip); refresh();
    return chip;
  };
  const add = async (source: File) => {
    const name = source.name;
    if (chips.filter(chip => chip.state.type !== 'refused').length >= ATTACHMENT_LIMITS.files) { create({ type: 'refused', name, reason: 'too many' }); return; }
    if (source.size > ATTACHMENT_LIMITS.fileBytes) { create({ type: 'refused', name, reason: 'over ' + ATTACHMENT_LIMITS.fileBytes / 1048576 + ' MB' }); return; }
    const chip = create({ type: 'pending', name });
    try {
      const created = await fetchJSON('/attachments', { name, type: source.type, size: source.size });
      if (!chip.owner.chips.includes(chip)) { deleteFile(created.id); return; }
      chip.state = { type: 'pending', name, id: created.id };
      let offset = 0;
      do {
        const bytes = new Uint8Array(await source.slice(offset, offset + ATTACHMENT_LIMITS.chunkBytes).arrayBuffer());
        const result = await fetchJSON(`/attachments/${created.id}/${offset}`, bytes, 'POST', chip.controller.signal);
        if (!chip.owner.chips.includes(chip)) return;
        if (result.received !== offset + bytes.length) throw Error('Upload offset does not match');
        offset = result.received;
        if (result.attachment) chip.state = { type: 'ready', file: result.attachment }; else chip.state = { type: 'pending', name, id: created.id };
        if (result.attachment) refresh();
      } while (offset < source.size);
      if (chip.state.type !== 'ready') throw Error('Upload did not finish');
    } catch (error) {
      if (!chip.owner.chips.includes(chip)) return;
      const id = chip.state.type === 'pending' ? chip.state.id : undefined;
      if (id) deleteFile(id);
      chip.state = { type: 'refused', name, reason: error instanceof Error ? error.name === 'TimeoutError' ? 'upload timed out' : error.message : 'not readable' }; refresh();
    }
  };
  const drop = (event: DragEvent) => {
    if (event.defaultPrevented || !event.dataTransfer) return false;
    const transfer = event.dataTransfer;
    if (!transfer.files.length && !Array.from(transfer.items).some(item => item.webkitGetAsEntry?.()?.isDirectory)) return false;
    event.preventDefault();
    if (refusal()) { beginDrop(); notify(); return true; }
    beginDrop();
    const files: File[] = []; let refused = false;
    const items = Array.from(transfer.items).filter(item => item.kind === 'file');
    if (items.length) for (const item of items) { if (item.webkitGetAsEntry?.()?.isDirectory) refused = true; else { const file = item.getAsFile(); if (file) files.push(file); } }
    else files.push(...Array.from(transfer.files));
    if (refused) refuse('Folders are not attached');
    for (const file of files.slice(0, ATTACHMENT_LIMITS.files + 1)) void add(file);
    return true;
  };
  const paste = (event: ClipboardEvent) => {
    if (event.defaultPrevented || !event.clipboardData?.files.length) return false;
    event.preventDefault();
    if (refusal()) { notify(); return true; }
    for (const file of Array.from(event.clipboardData.files).slice(0, ATTACHMENT_LIMITS.files + 1)) void add(file);
    return true;
  };
  document.addEventListener('drop', drop);
  document.addEventListener('paste', paste);
  document.addEventListener('dragenter', event => { if (event.dataTransfer?.types.includes('Files')) { depth++; hovering(true); } });
  document.addEventListener('dragover', event => { if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); hovering(true); } });
  document.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) hovering(false); });
  return {
    drop, paste, refresh: layout,
    move(from: string, to: string) {
      if (from === to) return;
      const source = resolve(from), target = resolve(to);
      if (source === target) return;
      for (const chip of source.chips) chip.owner = target;
      target.chips.push(...source.chips.splice(0));
      if (current === source) { current = target; chips = target.chips; }
      refresh();
    },
    view(id: string) {
      const target = resolve(id);
      if (target === current) return;
      for (const chip of [...chips]) if (chip.state.type !== 'ready') remove(chip);
      current = target; chips = target.chips; beginDrop();
    },
    get hover() { return hover; },
    get busy() { return attachmentBusy(current); },
    get count() { return chips.filter(chip => chip.state.type === 'ready').length; },
    get files() { return attachmentFiles(current); },
    sent(files: readonly Attachment[], state = current) {
      const ids = new Set(files.map(file => file.id));
      for (let index = state.chips.length - 1; index >= 0; index--) { const chip = state.chips[index]; if (chip.state.type === 'ready' && ids.has(chip.state.file.id)) state.chips.splice(index, 1); }
      if (state === current) refresh();
    },
    restore(files: readonly Attachment[], scope?: string) {
      const owner = scope === undefined ? current : resolve(scope), target = owner.chips;
      for (const file of files) if (!target.some(chip => chip.state.type === 'ready' && chip.state.file.id === file.id)) target.push({ key: nextKey++, owner, controller: new AbortController(), state: { type: 'ready', file } });
      refresh();
    },
  };
}
