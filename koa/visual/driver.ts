import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Browser, Locator, Page } from "playwright";
import { Context, require, equal, koaIdle, koaWorking, paneFocus, hideLatest } from "./context.ts";
import { js, ready, type Insets } from "./capture.ts";
import { image } from "./images.ts";
import { decode, encode, type Pixels } from "./pixels.ts";
import { oldReleaseRecord } from '../testdata/scenarios/topics-widget.ts';
import { visualApp } from '../testdata/app-bridge.ts';
import { fixtures } from "./cases.ts";
import { shellParts } from "./shell-parts.ts";
import { catalogue } from "./catalogue.ts";
import { bandComposer } from "./band-composer.ts";
import { workChips } from "./work-chips.ts";
import { deadline } from "./deadline.ts";
import { A, B, now, session } from '../testdata/scenarios/topics.ts';
import { fixtureTopic, singleTopicTypedFixture } from '../testdata/single-topic.ts';
import { trailingRows, trailingTopic } from '../testdata/trailing.ts';
import { isRecord } from '../text.ts';

const fixtureTopicJSON = JSON.stringify(fixtureTopic);
import { followMonitor } from '../testdata/follow-monitor.ts';
type CompletionGeometry = { token: {left:number;top:number;bottom:number}; popup: {left:number;top:number;bottom:number;right:number;width:number}; label:number; gap:number; above:boolean };
type Scenario = "transcript" | "dialogs" | "controls" | "exit" | "failed" | "completion" | "markdown" | "media" | "attachments" | "userMarkdown" | "thinkingMarkdown" | "reveal" | "lightbox" | "agents" | "composer" | "questions" | "bang" | "commands" | "notices" | "latest" | "sessions" | "views" | "jobs" | "paths";
const completionFits = `(()=>{const node=document.querySelector('.koa-complete');if(!node||node.style.top==='-10000px')return false;const popup=node.getBoundingClientRect(),space=getComputedStyle(document.querySelector('.completion-layer'));return popup.top>=0&&popup.bottom<=innerHeight&&popup.left>=parseFloat(space.paddingLeft)-.5&&popup.right<=innerWidth-parseFloat(space.scrollPaddingRight)+.5})()`;
const completionAtToken = `(()=>{const popup=document.querySelector('.koa-complete'),text=window.composer.text(),from=window.lastComplete?.result.from??text.lastIndexOf(' ')+1,parts=text.slice(0,from).split('\\n'),line=document.querySelectorAll('#prompt .cm-line')[parts.length-1];if(!popup||!line)return {error:'missing popup or token line'};let offset=parts.at(-1).length;const walker=document.createTreeWalker(line,NodeFilter.SHOW_TEXT);let node;while(node=walker.nextNode()){if(offset<=node.textContent.length)break;offset-=node.textContent.length}if(!node)return {error:'missing token text'};const range=document.createRange();range.setStart(node,offset);range.setEnd(node,Math.min(node.textContent.length,offset+1));const token=range.getBoundingClientRect(),box=popup.getBoundingClientRect(),label=popup.querySelector('.cm-completionLabel')?.getBoundingClientRect(),gap=Math.round(parseFloat(getComputedStyle(document.documentElement).fontSize) * 4 / 13);return {token:{left:token.left,top:token.top,bottom:token.bottom},popup:{left:box.left,top:box.top,bottom:box.bottom,right:box.right,width:box.width},label:label?.left,gap,above:popup.classList.contains('cm-tooltip-above')}})()`;
function writeAsset(path: string, bytes: string | Buffer): void { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); }
function requireValue<T>(value: T | null | undefined): T { require(value !== undefined && value !== null); return value; }
function near(actual: number, expected: number, accuracy: number, message = ""): void { require(Math.abs(actual - expected) <= accuracy, `${message}: ${actual} != ${expected} ±${accuracy}`); }
async function glyphInk(web: Page, glyph: string) {
  const target = web.locator(glyph), box = requireValue(await target.boundingBox());
  const image = decode(await web.screenshot());
  const hidden = await web.addStyleTag({ content: glyph + '{visibility:hidden!important}' });
  const paper = decode(await web.screenshot());
  await hidden.evaluate(node => node.parentNode?.removeChild(node));
  const scale = image.width / await js<number>(web, 'innerWidth');
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (let y = Math.max(0, Math.floor((box.y - 8) * scale)); y < Math.min(image.height, Math.ceil((box.y + box.height + 8) * scale)); y++) {
    for (let x = Math.max(0, Math.floor((box.x - 8) * scale)); x < Math.min(image.width, Math.ceil((box.x + box.width + 8) * scale)); x++) {
      const i = (y * image.width + x) * 4;
      if ([0, 1, 2].some(channel => Math.abs((image.rgba[i + channel] ?? 0) - (paper.rgba[i + channel] ?? 0)) >= 3)) {
        left = Math.min(left, x); right = Math.max(right, x + 1);
        top = Math.min(top, y); bottom = Math.max(bottom, y + 1);
      }
    }
  }
  require(Number.isFinite(left), 'Missing painted chevron ink: ' + glyph);
  return { left: left / scale, right: right / scale, centreX: (left + right) / (2 * scale), centreY: (top + bottom) / (2 * scale) };
}
function requireLess(a: number, b: number, message = ""): void { require(a < b, message); }
function requireLessEqual(a: number, b: number, message = ""): void { require(a <= b, message); }
function requireGreaterEqual(a: number, b: number, message = ""): void { require(a >= b, message); }
const topicPopupButton = '#topics > button.ko-topics-line,#inbox-title .ko-inbox-chevron button,#topics .ko-topic-title-main > .ko-topics-line-open';
const interceptTopicState = `const Source = EventSource;
  window.EventSource = class extends Source { constructor(...args) { super(...args); window.topicsSource = this; this.addEventListener('message', event => { const record = JSON.parse(event.data); if (record.type === 'state') window.topicsState = record; }); } };`;
async function captureThemes(context: Context, name: string) {
  for (const theme of ['light', 'dark'] as const) {
    const capture = `${name}-${theme}`;
    if (context.selection && !context.selection.has(capture)) continue;
    await context.setTheme(theme);
    await context.pageSnapshot(capture, context.fixture);
  }
}
export async function run(context: Context, browser: Browser): Promise<void> {
if (context.fixture === 'LazyRunsShort' || context.fixture === 'LazyRunsScrolled') {
  const short = context.fixture === 'LazyRunsShort', seq = short ? 1 : 73;
  const epoch = `window.lazyEpoch='';const Source=EventSource;window.EventSource=class extends Source{constructor(...args){super(...args);this.addEventListener('message',event=>{const row=JSON.parse(event.data);if(row.type==='reset')window.lazyEpoch=row.epoch})}}`;
  const web = await context.start(browser, 'lazy-runs', short ? 'Short' : 'Scrolled', context.replayRoot(), { width: 900, height: 900 }, [epoch]);
  const row = (n: number) => `#items>[data-seq="${n}"]`;
  const parent = row(seq) + '.row', prior = `#items>[data-key="u${seq - 1}"]`;
  const run = parent + ' .transcript-run>.ko-run-line', post = row(seq + 5) + ' .transcript-run>.ko-run-line';
  await context.until(web, `!!document.querySelector(${JSON.stringify(run)})`);
  await ready(web);
  if (!short) await js(web, `(()=>{const s=document.querySelector('#scroll');s.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,bubbles:true}));s.scrollTop-=100;s.dispatchEvent(new Event('scroll'));return true})()`);
  const frames = () => js(web, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  await frames();
  const checkFailure = async (selector: string) => {
    if (!short) return;
    for (const theme of ['light', 'dark'] as const) {
      await context.setTheme(theme);
      await web.locator(selector).evaluate(line => {
        const summary = line.querySelector('.ko-run-summary'), words = summary?.querySelector('.ko-load-error');
        if (!summary || !words || getComputedStyle(words).color === getComputedStyle(summary).color
          || !words.parentElement || getComputedStyle(words.parentElement).color !== getComputedStyle(summary).color) throw Error('The run separator uses the line ink');
      });
    }
    await context.setTheme('light');
  };
  const click = (selector: string) => js(web, `(()=>{document.querySelector(${JSON.stringify(selector)}).click();return true})()`);
  const sample = async (selector: string, above = prior, body = "run?.querySelectorAll('.step').length??0") => {
    await js(web, `(()=>{const samples=window.runFrames=[];window.samplingRun=true;const sample=()=>{if(!samplingRun||window.runFrames!==samples)return;const line=document.querySelector(${JSON.stringify(selector)}),prior=document.querySelector(${JSON.stringify(above)}),run=line?.closest('.ko-run');samples.push([prior?.getBoundingClientRect().top??null,line?.getBoundingClientRect().top??null,line?.getAttribute('aria-expanded'),${body},lazyEpoch]);requestAnimationFrame(sample)};sample();return true})()`);
  };
  const stop = async (steps: number, allowFirstOpen = false, allowReset = false) => {
    await frames();
    const values = await web.evaluate<Array<[number | null, number | null, string | null, number, string]>>('samplingRun=false;runFrames');
    require(values.length >= 2, 'The interval includes painted frames');
    let first = values[0], committed = false, previous = allowFirstOpen;
    for (const frame of values) {
      if (allowReset && frame[4] !== values[0][4]) {
        require(frame[3] === 0 && frame[2] !== 'true', 'A replacement epoch never shows the old details'); continue;
      }
      if (frame[4] !== first[4]) { first = frame; previous = false; }
      require(frame[0] !== null && first[0] !== null && frame[1] !== null && first[1] !== null,
        'Both rows remain mounted in every applicable frame: ' + JSON.stringify(frame));
      near(frame[0], first[0], 1, 'The preceding row holds: ' + JSON.stringify([first, frame]));
      near(frame[1], first[1], 1, 'The disclosure line holds: ' + JSON.stringify([first, frame]));
      if (frame[2] === 'true') { equal(frame[3], previous ? first[3] : steps, 'Every expanded frame has the whole body'); committed ||= !previous; }
      else { previous = false; equal(frame[3], 0, 'No details are mounted in a folded frame'); require(!committed, 'Expansion commits once'); }
    }
    equal(values.at(-1)?.[3], steps, 'The last frame has the requested state');
  };
  const waiting = async (name: string) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const response = await web.request.get(new URL('/replay/status', web.url()).href, { timeout: 5000 });
      require(response.ok(), 'Read replay status');
      const state = await response.json();
      if (state.pending.includes(name)) return;
      require(Date.now() < deadline, 'Missing held reply ' + name + ': ' + JSON.stringify(state));
      await frames();
    }
  };
  const release = async (name: string) => { const result = await web.request.post(new URL('/replay/release', web.url()).href, { data: { name } });
    require(result.ok(), 'Release ' + name + ': ' + await result.text()); };
  const breathe = (selector: string) => context.until(web, `!!document.querySelector(${JSON.stringify(selector)})?.closest('.row')?.querySelector('.ko-load-breathe')`);
  await sample(run); await click(run); await waiting('run-failed'); await breathe(run);
  await release('run-failed');
  await context.until(web, "document.querySelector('#items').textContent.includes('did not load')"); await stop(0); await checkFailure(run);
  await sample(run); await click(run); await waiting('run-retry'); await breathe(run); await release('run-retry');
  await context.until(web, `document.querySelector(${JSON.stringify(run)})?.getAttribute('aria-expanded')==='true'`); await stop(2);
  await sample(run); await advanceReplay(web); await waiting('run-obsolete'); await breathe(run);
  await advanceReplay(web); await waiting('run-kept'); await release('run-obsolete'); await frames(); await release('run-kept');
  await context.until(web, `document.querySelector(${JSON.stringify(run)})?.getAttribute('aria-expanded')==='true'`); await stop(2, true);
  await sample(post, `#items>[data-key="u${seq + 4}"]`); await click(post); await waiting('post-failed'); await breathe(post); await release('post-failed');
  await context.until(web, `document.querySelector(${JSON.stringify(post)})?.textContent.includes('did not load')`); await stop(0); await checkFailure(post);
  await sample(post, `#items>[data-key="u${seq + 4}"]`);
  await click(post); await waiting('post-retry'); await breathe(post); await release('post-retry');
  await context.until(web, `document.querySelector(${JSON.stringify(post)})?.getAttribute('aria-expanded')==='true'`); await stop(2);
  await click(post); await frames();
  await click(run); await frames(); await advanceReplay(web); await frames();
  await sample(run); await click(run); await waiting('run-stale'); await advanceReplay(web);
  await context.until(web, `lazyEpoch==='other'&&document.querySelector(${JSON.stringify(run)})?.getAttribute('aria-expanded')==='false'`);
  await stop(0, false, true);
  await sample(run); await release('run-stale'); await stop(0);
  return;
}
if (['Inbox', 'TopicActivity', 'InboxPreviewCuts', 'InboxSendSlide', 'InboxStuckNames', 'InboxScrollShadow', 'NarrowChatWidth', 'Spoken', 'InboxArchive', 'InboxMarkRead', 'KoaDateLabels', 'WideHeaderEdge', 'InboxTopicOrder', 'InboxOrderHolds', 'InboxPopupToggle', 'InboxHeaderUnderline', 'InboxHeaderPopup', 'InboxHeaderGlyphs', 'InboxTopicPopupToggle', 'ArchiveTitleBaselines'].includes(context.fixture)) {
  const now = context.fixture === 'KoaDateLabels' ? Date.UTC(2026, 11, 18, 22, 32) : 1700000012000;
  const initial = `
    const NativeDate = Date;
    let wallTime = ${now};
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [wallTime])); }
      static now() { return wallTime; }
    };
    window.advanceDay = () => {
      const next = new Date();
      next.setDate(next.getDate() + 1);
      return wallTime = next.setHours(0, 0, 1, 0);
    };
    window.koaFocused = true;
    window.inboxRequests = [];
    const realFetch = window.fetch;
    window.fetch = async (input, options) => {
      const name = /^\\/@rpc\\/koa-api\\/([^/]+)$/.exec(new URL(input, location.href).pathname)?.[1];
      if (name === 'drafts') return Response.json({ drafts: {}, missing: [] });
      if (['prompt','seen','topicsArchive'].includes(name)) {
        const body = JSON.parse(options.body)[0]; inboxRequests.push([name, body]);
        if (name === 'seen' && ${context.fixture === 'InboxMarkRead'}) await new Promise(resolve => { window.finishRead = resolve; });
        return Response.json(name === 'prompt' ? { disposition: 'queued' } : {});
      }
      return realFetch(input, options);
    };
  ` + interceptTopicState;
  const web = await context.start(browser, 'topics', 'inbox', context.replayRoot(), { width: 1080, height: 850 }, [initial]);
  const push = (body: string) => js(web, `(()=>{const push=record=>topicsSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(record)}));${body};return true})()`);
  if (context.fixture === 'ArchiveTitleBaselines') {
    const sample = async (label: string, row: Locator) => {
      const geometry = await row.evaluate(node => {
        const name = node.querySelector('.ko-thread-name,.ko-topics-line-name'), action = node.querySelector('.ko-title-act');
        if (!name || !action) throw Error('Missing title and action');
        const baseline = (el: Element) => {
          const pin = document.createElement('span'); pin.style.display = 'inline-block';
          el.prepend(pin); const y = pin.getBoundingClientRect().top; pin.remove(); return y;
        };
        return { delta: baseline(action) - baseline(name), title: name.getBoundingClientRect().top - node.getBoundingClientRect().top,
          row: node.getBoundingClientRect().height };
      });
      return { label, ...geometry };
    };
    const noUnderline = async (row: Locator) => {
      const name = row.locator(':scope>button:not(.ko-title-act)'), decoration = () => name.evaluate(node => getComputedStyle(node).textDecorationLine);
      equal(await decoration(), 'none', 'Inbox titles are not underlined at rest');
      await name.hover();
      equal(await decoration(), 'none', 'Inbox titles are not underlined on hover');
    };
    const probes = [];
    for (const width of [1080, 420]) {
      await web.setViewportSize({ width, height: 360 });
      await context.until(web, `document.querySelector('#topics').dataset.form==='${width === 420 ? 'narrow' : 'wide'}'`);
      const first = web.locator('#items>.ko-topic-title-row .ko-topic-group').first();
      await first.waitFor();
      probes.push(await sample(width + ': in flow', first));
      await noUnderline(first);
      if (width === 1080) await captureThemes(context, 'flow');
      await web.locator('#scroll').evaluate(node => {
        const row = node.querySelector('#items>.ko-topic-title-row');
        if (!row) throw Error('Missing first thread');
        node.scrollTop = row.getBoundingClientRect().top + node.scrollTop + 1; node.dispatchEvent(new Event('scroll'));
      });
      const stuck = web.locator('#items>.ko-topic-stuck .ko-topic-group');
      await stuck.waitFor({ timeout: 5000 });
      probes.push(await sample(width + ': stuck', stuck));
      await noUnderline(stuck);
      if (width === 1080) await captureThemes(context, 'stuck');
      await web.locator('#scroll').evaluate(node => {
        const carrier = node.querySelector('#items>.ko-topic-stuck .ko-topic-carrier');
        if (!carrier) throw Error('Missing sticky carrier');
        node.scrollTop += carrier.getBoundingClientRect().bottom - 26;
        node.dispatchEvent(new Event('scroll'));
      });
      await ready(web);
      probes.push(await sample(width + ': pushed', stuck));
      await web.locator('#scroll').evaluate(node => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
      await first.locator('.ko-thread-name').click();
      await context.until(web, "document.querySelector('#dock').dataset.selection==='topic'&&!document.querySelector('#presentation')");
      const title = web.locator('#topics>.ko-topic-title');
      probes.push(await sample(width + ': topic', title));
      if (width === 1080) { await title.locator('.ko-topics-line-name').hover(); await captureThemes(context, 'wide-topic'); }
      const archive = (archived: boolean) => push(`const topic=new URLSearchParams(location.search).get('topic');
        push({...topicsState,topics:topicsState.topics.map(row=>row.id===topic?{...row,archived:${archived}}:row)})`);
      await archive(true);
      await context.until(web, "document.querySelector('#topics>.ko-topic-title .ko-title-act')?.textContent==='restore'");
      probes.push(await sample(width + ': restore', title));
      await archive(false);
      await context.until(web, "document.querySelector('#topics>.ko-topic-title .ko-title-act')?.textContent==='archive'");
      await web.getByRole('link', { name: 'Inbox', exact: true }).click();
      await context.until(web, "document.querySelector('#dock').dataset.selection==='all'&&!document.querySelector('#presentation')");
    }
    const off = probes.filter(row => Math.abs(row.delta) >= .5);
    equal(off, [], 'Every title action aligns with the name baseline');
    for (const probe of probes) equal([probe.title, probe.row], [9, 40], probe.label + ': the name and row stay in place');
    context.captured.add('geometry');
    return;
  }
  if (['InboxPopupToggle', 'InboxHeaderUnderline', 'InboxHeaderPopup', 'InboxHeaderGlyphs', 'InboxTopicPopupToggle'].includes(context.fixture)) {
    const narrow = context.fixture !== 'InboxHeaderUnderline', chevron = '#inbox-title .ko-inbox-chevron button';
    await web.setViewportSize({ width: narrow ? 420 : 1080, height: 360 });
    await context.until(web, `document.querySelector('#topics').dataset.form==='${narrow ? 'narrow' : 'wide'}'&&!!document.querySelector('#items .ko-topic-title-row')`);
    const popup = web.locator('#topics>.ko-popup');
    const hangingInk = async (glyph: string, name: string, where: string) => {
      const ink = await glyphInk(web, glyph);
      const text = requireValue(await web.locator(name).boundingBox());
      near(text.x - ink.centreX, 8.25, .5, where + ': the ink centre stays left of the text');
      require(ink.left >= 6, where + ': ink begins at least 6px from the pane edge');
      return ink;
    };
    const toggle = async (opener: Locator) => {
      const inInbox = context.fixture !== 'InboxTopicPopupToggle', icon = opener.locator('.ko-topic-chevron');
      const rotation = () => icon.evaluate(node => getComputedStyle(node, '::before').rotate);
      equal(await opener.count(), 1, 'The header has one popup button');
      equal(await opener.getAttribute('aria-expanded'), 'false');
      if (inInbox) {
        equal(await rotation(), '180deg', 'The closed chevron points right');
      }
      const closed = context.fixture === 'InboxPopupToggle'
        ? await hangingInk(chevron + ' .ko-topic-chevron', '#inbox-title .ko-header-agent', 'Closed Inbox chevron') : undefined;
      if (closed) await captureThemes(context, 'closed');
      await opener.click();
      await popup.waitFor({ timeout: 5000 });
      equal(await opener.getAttribute('aria-expanded'), 'true');
      if (inInbox) equal(await rotation(), '-90deg', 'The open chevron points down');
      if (closed) {
        const open = await hangingInk(chevron + ' .ko-topic-chevron', '#inbox-title .ko-header-agent', 'Open Inbox chevron');
        near(open.centreX, closed.centreX, .5, 'The toggle keeps the same horizontal ink centre');
        near(open.centreY, closed.centreY, .5, 'The toggle keeps the same vertical ink centre');
      }
      if (context.fixture === 'InboxPopupToggle' || context.fixture === 'InboxTopicPopupToggle') await captureThemes(context, 'open');
      await opener.click();
      await ready(web);
      equal(await popup.count(), 0, 'A second click on the same header closes its popup');
      equal(await opener.getAttribute('aria-expanded'), 'false');
      if (inInbox) equal(await rotation(), '180deg', 'Closing restores the right chevron');
    };
    if (context.fixture === 'InboxPopupToggle') await toggle(web.locator(chevron));
    else if (['InboxHeaderGlyphs', 'InboxTopicPopupToggle'].includes(context.fixture)) {
      const glyphs = context.fixture === 'InboxHeaderGlyphs';
      if (glyphs) {
        equal(await web.locator(chevron).count(), 1, 'The narrow Inbox has a chevron');
        equal(await web.locator('#inbox-title .ko-header-agent .ko-topic-chevron').count(), 0, 'The Inbox agent name has no trailing chevron');
        equal(await web.locator('#inbox-title .ko-header-agent').evaluate(node => node.closest('button') !== null), false, 'The agent name is plain text');
      }
      if (glyphs) await hangingInk(chevron + ' .ko-topic-chevron', '#inbox-title .ko-header-agent', 'Closed Inbox chevron');
      await web.locator('#items .ko-topic-title-row .ko-topic-group>button:not(.ko-title-act)').first().click();
      await context.until(web, "document.querySelector('#dock').dataset.selection==='topic'&&!document.querySelector('#presentation')");
      equal(await web.locator('.ko-inbox-chevron button:visible').count(), 0, 'Topic chat has no chevron');
      if (glyphs) {
        await hangingInk('#topics .ko-topic-back', '#topics .ko-header-agent', 'Narrow topic back chevron');
        await web.setViewportSize({ width: 1080, height: 360 });
        await context.until(web, "document.querySelector('#topics').dataset.form==='wide'");
        await hangingInk('#topics .ko-topic-back', '#topics .ko-header-agent', 'Wide topic back chevron');
      }
      else await toggle(web.locator('#topics .ko-topics-line-open'));
    } else {
      await web.locator('#scroll').evaluate(node => {
        const first = document.querySelector('#items .ko-topic-title-row');
        if (!first) throw Error('Missing first thread title');
        node.scrollTop += first.getBoundingClientRect().top + 35; node.dispatchEvent(new Event('scroll'));
      });
      const name = web.locator('#items>.ko-topic-stuck .ko-topic-group>button:not(.ko-title-act)');
      await name.waitFor({ timeout: 5000 });
      if (context.fixture === 'InboxHeaderUnderline') {
        const decoration = () => name.evaluate(node => getComputedStyle(node).textDecorationLine);
        equal(await decoration(), 'none');
        await name.hover();
        equal(await decoration(), 'none', 'A stuck Inbox name is not underlined on hover');
        equal(await web.locator('.ko-inbox-chevron button:visible').count(), 0, 'Wide Inbox has no chevron');
      } else {
        const topic = await name.evaluate(node => node.closest('.row')?.getAttribute('data-key')?.slice(6));
        const scroll = () => web.locator('#scroll').evaluate(node => node.scrollTop);
        const before = await scroll();
        equal(await name.locator('.ko-topic-chevron').count(), 0, 'The stuck Inbox name has no chevron');
        await toggle(web.locator('#items>.ko-topic-stuck .ko-inbox-chevron button'));
        equal(await scroll(), before, 'The chevron does not move the Inbox');
        await name.click();
        await context.until(web, "document.querySelector('#dock').dataset.selection==='topic'&&!document.querySelector('#presentation')");
        equal(await js(web, "document.querySelector('#dock').dataset.selection"), 'topic', 'The stuck thread name opens its topic instead of Topics');
        equal(await popup.count(), 0);
        equal(await js(web, "new URLSearchParams(location.search).get('topic')"), topic);
      }
    }
    context.captured.add('geometry');
    return;
  }
  if (context.fixture === 'TopicActivity') {
    await context.until(web, "document.querySelectorAll('#items .ko-topic-title-row').length>=3");
    await web.mouse.move(400, 50);
    const now = 1700000012000, yesterday = now - 86400000 + 4 * 3600000;
    const state = `push({...topicsState,
      topics:[...topicsState.topics.map(row=>row.id==='aaaaaaaa'?{...row,at:${now - 30000}}:row),
        {id:'f2f2f2f2',name:'Build the installer',colour:4,archived:false,at:${now - 60000}},
        {id:'f3f3f3f3',name:'Overnight soak test',colour:5,archived:false,at:${yesterday}}],
      children:[
        {id:'topic/1/a/retry',view:'retry',kind:'agent',name:'retry-check',state:'working',topic:'aaaaaaaa',started:${now - 30000}},
        {id:'topic/2/j/installer',view:'installer',kind:'job',name:'make installer',state:'working',topic:'f2f2f2f2',started:${now - 60000}},
        {id:'topic/3/j/soak',view:'soak',kind:'job',name:'soak --hours 12',state:'working',topic:'f3f3f3f3',started:${yesterday}}]})`;
    await push(state);
    await context.until(web, "!!document.querySelector('#items>[data-key=\"title:f2f2f2f2\"]')&&document.querySelector('#topics>.ko-topics .ko-topic-day')?.textContent==='Yesterday'");
    await web.locator('#topics>.ko-topics .ko-topic-name', { hasText: 'Release 0.32' }).click();
    await context.until(web, "document.querySelector('#dock').dataset.selection==='topic'");
    await web.locator('#topics>.ko-topics .ko-topic-all').click();
    await context.until(web, "document.querySelector('#dock').dataset.selection==='all'&&!document.querySelector('#presentation')");
    await web.mouse.move(400, 50);
    const widget = await web.locator('#topics>.ko-topics .ko-topic:not(.ko-topic-all,.ko-topic-archived) .ko-topic-name').allTextContents();
    equal(widget.slice(0, 4), ['Release 0.32', 'Sidebar drag targets', 'Build the installer', 'Flaky e2e client_resume'], 'Topics order by the start of their work');
    await ready(web);
    await captureThemes(context, 'job');
    await web.locator('#topics>.ko-topics .ko-topic-name', { hasText: 'Sidebar drag targets' }).click();
    await context.until(web, "document.querySelectorAll('#topics>.ko-topics .ko-topic-kid').length===1");
    await web.mouse.move(400, 600);
    await ready(web);
    await captureThemes(context, 'selected');
    await web.setViewportSize({ width: 850, height: 850 });
    await context.until(web, "document.querySelector('#topics').dataset.form==='narrow'");
    await web.locator(topicPopupButton).first().click();
    await context.until(web, "!!document.querySelector('.ko-popup .ko-topic-kid')");
    await ready(web);
    await captureThemes(context, 'narrow-open');
    return;
  }
  if (context.fixture === 'InboxTopicOrder' || context.fixture === 'InboxOrderHolds') {
    await context.until(web, "document.querySelectorAll('#items .ko-topic-title-row').length>=3");
    await web.mouse.move(400, 50);
    await js(web, `(()=>{window.topicOrders=()=>{
      const topics = new Map(topicsState.topics.filter(row=>!row.archived).map(row=>[row.name,row.id]));
      return { inbox:[...document.querySelectorAll('#items .ko-topic-title-row')].sort((a,b)=>parseFloat(a.style.top)-parseFloat(b.style.top)).map(row=>row.dataset.key.slice(6)),
        widget:[...document.querySelectorAll('#topics>.ko-topics .ko-topic:not(.ko-topic-all,.ko-topic-archived) .ko-topic-name')].map(row=>topics.get(row.textContent)) };
    };return true})()`);
    const order = () => js<{ inbox: string[]; widget: string[] }>(web, 'topicOrders()');
    const frames = () => js(web, 'new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
    const holds = async (expected: string[], why: string) => { await frames(); const { inbox, widget } = await order(); equal(widget, expected, why);
      require(inbox.length > 1 && expected.join().includes(inbox.join()), why + ', the mounted threads: ' + inbox.join()); };
    const comes = (first: string) => context.until(web, `(()=>{const {inbox,widget}=topicOrders();return widget[0]==='${first}'&&widget.join().includes(inbox.join())})()`);
    const scroll = () => js<number>(web, "document.querySelector('#scroll').scrollTop");
    const before = await order();
    equal(before.inbox, before.widget, 'Both views start in the same live order');
    const at = 1700000012000, prompt = web.locator('#prompt .cm-content');
    const reply = (topic: string) => web.locator(`#items>[data-key="reply:${topic}"]`);
    if (context.fixture === 'InboxTopicOrder') {
      const [first, second, third] = before.inbox;
      const events = [
        { kind: 'assistant', seq: 90, at, topic: second, revision: 0, final: true, post: { call: 'order-post' }, stop: 'stop', error: '',
          blocks: [{ type: 'text', text: 'New post' }] },
        { kind: 'assistant', seq: 91, at: at + 100, topic: first, revision: 0, final: true, stop: 'toolUse', error: '',
          blocks: [{ type: 'tool', id: 'order-work', name: 'read', args: { text: '{}' }, state: { type: 'not_run' } }] },
        { kind: 'notice', seq: 92, at: at + 50, topic: third, revision: 0, final: true, text: 'A topic notice', level: 'info' },
      ];
      await push(`for(const item of ${JSON.stringify(events)})push({type:'item',item});
        push({...topicsState,topics:topicsState.topics.map(row=>({...row,at:row.id==='${second}'?${at}:row.id==='${third}'?${at + 50}:row.at}))})`);
      await comes(third);
      equal((await order()).inbox.slice(0, 3), [third, second, first], 'The topic notice and post count as activity; the work step does not');
      equal(await scroll(), 0, 'The page stays at its top');
      await reply(third).locator('.ko-reply').click();
      await push(`push({...topicsState,topics:[...topicsState.topics.map(row=>row.id==='${first}'?{...row,at:${at + 200}}:row),{id:'f0f0f0f0',name:'New undated topic',colour:0,archived:false}]})`);
      await context.until(web, "!!document.querySelector('#items>[data-key=\"title:f0f0f0f0\"]')");
      const held = await order();
      equal(held.inbox, held.widget, 'A newly listed topic enters the same held order');
      equal(held.inbox.filter(id => id !== 'f0f0f0f0'), [third, second, first, ...before.inbox.slice(3)], 'A focused reply field holds the order');
      await captureThemes(context, 'held');
      await push(`const midnight = new Date(); midnight.setDate(midnight.getDate() + 1);
        push({...topicsState,topics:[...topicsState.topics,{id:'f1f1f1f1',name:'Next day topic',colour:0,archived:false,at:midnight.setHours(0,0,0,0)}]})`);
      const widget = web.locator('#topics>.ko-topics');
      await widget.getByText('Next day topic', { exact: true }).waitFor();
      await js(web, 'window.advanceDay()');
      await context.until(web, `(() => {
        const day = document.querySelector('#topics>.ko-topics .ko-topic-day');
        return day?.textContent === 'Yesterday' && day.parentElement.previousElementSibling?.querySelector('.ko-topic-name')?.textContent === 'Next day topic';
      })()`);
      const rolled = await order();
      equal(rolled.widget, rolled.inbox, 'The widget and Inbox regroup together at midnight');
      equal(rolled.widget.slice(0, 4), ['f0f0f0f0', 'f1f1f1f1', third, second], 'Today moves above yesterday without changing its held order');
      const head = await widget.locator('.ko-topic, .ko-topic-day').allTextContents();
      require(head[1]?.includes('New undated topic') && head[2]?.includes('Next day topic') && head[3] === 'Yesterday', 'Today has no date header');
      await prompt.click();
      await comes('f1f1f1f1');
      equal((await order()).inbox.slice(0, 5), ['f1f1f1f1', 'f0f0f0f0', first, third, second], 'Leaving the reply field takes the order');
      context.captured.add('order');
      return;
    }
    let time = at;
    const bump = (topic: string) => push(`push({...topicsState,topics:topicsState.topics.map(row=>row.id==='${topic}'?{...row,at:${++time}}:row)})`);
    const scrollTo = async (top: number) => {
      await frames();
      await js(web, `(()=>{document.querySelector('#scroll').scrollTop=${top};return true})()`);
      await frames();
      await ready(web);
    };
    const last = async () => requireValue((await order()).widget.at(-1));
    const unread = () => js<string[]>(web, "[...document.querySelectorAll('#topics>.ko-topics .ko-topic')].filter(row=>row.querySelector('.ko-count')).map(row=>row.textContent).sort()");
    const unreadBefore = await unread();
    require(unreadBefore.length > 0, 'The fixture has unread topics');
    const leavePane = () => js(web, `(()=>{const active=document.activeElement;window.koaFocused=false;document.hasFocus=()=>false;
      active.dispatchEvent(new FocusEvent('blur'));active.dispatchEvent(new FocusEvent('focusout',{bubbles:true}));window.dispatchEvent(new Event('blur'));return true})()`);
    const enterPane = () => js(web, "(()=>{window.koaFocused=true;delete document.hasFocus;window.dispatchEvent(new Event('focus'));return true})()");

    await web.setViewportSize({ width: 1080, height: 420 });
    await scrollTo(60);
    let held = (await order()).widget, next = await last();
    await bump(next); await holds(held, 'A page scrolled down holds both views');
    await scrollTo(0); await comes(next);
    equal(await scroll(), 0, 'The released order leaves the page at its top');

    await web.setViewportSize({ width: 1080, height: 850 });
    held = (await order()).widget; next = await last();
    await reply(held[0]).locator('.ko-reply').click();
    equal(await scroll(), 0);
    await bump(next); await holds(held, 'A focused reply field holds both views');
    await prompt.click(); await comes(next);

    next = await last();
    await prompt.press('Escape');
    await context.until(web, "document.activeElement.id==='field'");
    await bump(next); await comes(next);
    held = (await order()).widget; next = await last();
    await web.keyboard.press('ArrowDown');
    await context.until(web, "!!document.querySelector('#items .ko-transcript-marked')");
    await bump(next); await holds(held, 'A marked row holds both views');
    await web.keyboard.press('Escape'); await comes(next);

    held = (await order()).widget; next = await last();
    await web.locator('#topics>.ko-topics .ko-topic-all').hover();
    await bump(next); await holds(held, 'The pointer over the wide list holds both views');
    await js(web, `(()=>{const frames=window.orderFrames=[];const sample=()=>{if(window.orderFrames!==frames)return;
      const {inbox,widget}=topicOrders();frames.push(inbox.join()===widget.join());requestAnimationFrame(sample)};requestAnimationFrame(sample);return true})()`);
    await web.mouse.move(400, 50); await comes(next);
    const apart = await js<number>(web, "(()=>{const frames=orderFrames;window.orderFrames=undefined;return frames.filter(same=>!same).length})()");
    requireLessEqual(apart, 1, 'Both views take the order at most one frame apart: ' + apart);

    const marked = "document.querySelector('#items .ko-transcript-marked')?.dataset.key";
    held = (await order()).widget; next = await last();
    await prompt.press('Escape'); await web.keyboard.press('ArrowDown'); await web.keyboard.press('ArrowDown');
    await frames(); await context.until(web, `!!${marked}`);
    const markedKey = await js<string>(web, marked);
    await bump(next); await holds(held, 'The mark holds before the pane loses the focus');
    await leavePane(); await comes(next); await frames();
    equal(await scroll(), 0, 'A page at its top stays there when the pane loses the focus');
    require(requireValue(await web.locator(`#items>[data-key="title:${next}"]`).boundingBox()).y < 420, 'The new first thread is in view');
    next = await last();
    await bump(next); await comes(next);
    await enterPane(); await context.until(web, `${marked}===${JSON.stringify(markedKey)}`);
    held = (await order()).widget;
    await bump(await last()); await holds(held, 'The mark holds the current order when the focus returns');
    await web.keyboard.press('Escape'); await ready(web);

    await web.locator('#items').getByRole('button', { name: 'show more', exact: true }).first().click();
    await context.until(web, "!!document.querySelector('#items .ko-inbox-expanded')");
    next = await last();
    await leavePane(); await bump(next); await comes(next); await frames();
    equal(await scroll(), 0, 'An opened message does not scroll a page at its top');
    await enterPane();

    const text = 'Keep this unsent text', part = 'unsent text';
    for (const edge of ['message', 'reply'] as const) {
      await web.setViewportSize({ width: 1080, height: 420 });
      await scrollTo(0);
      held = (await order()).widget;
      const topic = held[edge === 'reply' ? 0 : 1], drafted = held[2];
      await scrollTo(200);
      const box = reply(drafted).locator('.ko-reply');
      await box.click();
      const field = reply(drafted).locator('.cm-content');
      await field.fill(text);
      for (let at = 0; at < part.length; at++) await field.press('Shift+ArrowLeft');
      equal(await js(web, 'getSelection().toString()'), part);
      const key = edge === 'reply' ? 'reply:' + topic : await js<string>(web, `document.querySelector('#items>[data-key="title:${topic}"]').nextElementSibling.dataset.key`);
      const top = () => js<number>(web, `document.querySelector('#items>[data-key=${JSON.stringify(key)}]').getBoundingClientRect().top`);
      await scrollTo(await scroll() + await top() + 8);
      const place = await top();
      near(place, -8, 1, 'The ' + edge + ' row is at the top edge');
      next = held[held.length - 1];
      await bump(next); await holds(held, 'The scrolled page holds with a draft');
      await leavePane(); await comes(next); await frames();
      near(await top(), place, 1, 'The ' + edge + ' row at the top edge keeps its place');
      equal(await reply(drafted).locator('.ko-reply-rest').textContent(), text, 'The unsent reply stays');
      next = await last();
      if (next !== topic) { await bump(next); await comes(next); await frames(); near(await top(), place, 1, 'The top edge stays at each later change'); }
      await enterPane();
      await context.until(web, "document.activeElement?.closest('#prompt')!==null");
      held = (await order()).widget;
      await bump(await last()); await holds(held, 'The scroll holds again when the focus returns');
      await web.setViewportSize({ width: 1080, height: 850 });
      await box.click();
      equal(await js(web, 'getSelection().toString()'), part, 'The reply keeps its selected text');
      require(await js(web, "!!document.querySelector('#items .ko-inbox-expanded')"), 'The opened message stays open');
      await prompt.click();
    }
    await web.setViewportSize({ width: 1080, height: 420 });
    await scrollTo(0);
    held = (await order()).widget; next = held[held.length - 1];
    await prompt.press('Escape'); await web.keyboard.press('ArrowDown');
    await context.until(web, `!!${marked}`);
    const edge = `#items>[data-key="title:${held[1]}"]`, edgeTop = () => js<number>(web, `document.querySelector(${JSON.stringify(edge)}).getBoundingClientRect().top`);
    await scrollTo(await edgeTop() - 20);
    while (await js<number>(web, `document.querySelector('#items .ko-transcript-marked').getBoundingClientRect().bottom`) < 60) {
      const key = await js<string>(web, marked);
      await web.keyboard.press('ArrowDown'); await context.until(web, `${marked}!==${JSON.stringify(key)}`); await frames();
    }
    const [scrolledMark, atEdge] = await js<[string, string]>(web, `[${marked},[...document.querySelectorAll('#items>.row')].map(row=>[row.dataset.key,row.getBoundingClientRect()])
      .filter(([,box])=>box.bottom>0).sort((a,b)=>a[1].top-b[1].top)[0][0]]`);
    require(scrolledMark !== atEdge, 'The mark is not the row at the top edge');
    const topOf = () => js<number>(web, `document.querySelector('#items>[data-key=${JSON.stringify(atEdge)}]').getBoundingClientRect().top`);
    const edgePlace = await topOf();
    await bump(next); await holds(held, 'A scrolled page with a mark holds');
    await leavePane(); await comes(next); await frames();
    near(await topOf(), edgePlace, 1, 'Without the focus the top edge wins over the mark');
    await enterPane();
    equal(await js(web, "document.activeElement.id"), 'items', 'The rows keep the focus');
    await scrollTo(0);
    await web.keyboard.press('Escape'); await prompt.click();
    await scrollTo(60);
    next = await last();
    await leavePane(); await bump(next); await comes(next); await frames();
    equal(await scroll(), 60, 'With the composer at the top edge the page stays in place');
    await enterPane(); await scrollTo(0);

    await web.setViewportSize({ width: 1080, height: 850 });
    const selectText = (from: string, to: string) => js<string>(web, `(()=>{const text=topic=>document.querySelector('#items>[data-key="title:'+topic+'"]').nextElementSibling.querySelector('.t');
      document.activeElement.blur();getSelection().setBaseAndExtent(text('${from}'),0,text('${to}'),text('${to}').childNodes.length);return getSelection().toString()})()`);
    next = await last();
    await context.until(web, `!!document.querySelector('#items>[data-key="title:${next}"]')?.nextElementSibling?.querySelector('.t')`);
    const words = await selectText(next, next);
    require(words.length > 0, 'The last thread has selected text');
    await frames(); await bump(next); await comes(next); await frames();
    equal(await js(web, 'getSelection().toString()'), words, 'The selected text of a moved thread stays');
    equal(await scroll(), 0);
    await js(web, '(getSelection().removeAllRanges(),true)');

    next = await last();
    const action = web.locator(`#items>[data-key="title:${next}"] .ko-title-act`).last();
    await action.evaluate(node => { if (node instanceof HTMLElement) node.focus({ preventScroll: true }); });
    await bump(next); await comes(next); await frames();
    equal(await action.evaluate(node => node === document.activeElement), true, 'A focused control of a moved thread keeps the focus');
    await prompt.click();

    held = (await order()).widget; next = await last();
    await js(web, `(()=>{const row=document.querySelector('#topics>.ko-topics .ko-topic[draggable=true]');
      row.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));return true})()`);
    await bump(next); await holds(held, 'A drag holds both views');
    for (const [width, form] of [[850, 'narrow'], [1080, 'wide']] as const) {
      await web.setViewportSize({ width, height: 850 });
      await context.until(web, `document.querySelector('#topics').dataset.form==='${form}'`);
    }
    await comes(next);
    equal(await js(web, "inboxRequests.some(([name])=>name==='seen')"), false, 'No new order marks a topic read');
    equal(await unread(), unreadBefore, 'The unread marks stay');
    context.captured.add('holds');
    return;
  }
  if (context.fixture === 'KoaDateLabels') {
    await context.until(web, "!!document.querySelector('#items .message-time .ko-time')");
    const check = async (label: string, text = label) => {
      const shown = web.locator(text).first();
      const font = await shown.evaluate(node => getComputedStyle(node).fontFamily);
      const prose = await shown.evaluate(node => getComputedStyle(node).getPropertyValue('--prose').trim());
      require(font.split(',')[0].replaceAll('"', '').trim() === prose.split(',')[0].replaceAll('"', '').trim(), label + ': date/time uses prose, not ' + font);
      const exact = await web.locator(label).first().evaluate(node => {
        if (!(node instanceof HTMLTimeElement) || !node.dateTime) return false;
        return node.title === new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' }).format(new Date(node.dateTime));
      });
      require(exact, label + ': exact local tooltip and datetime');
    };
    await push(`push({...topicsState,topics:topicsState.topics.map((row,index)=>({...row,
      ...(index<2&&{at:Date.now()-(index+1)*86400000}), ...(index===3&&{archived:true})}))})`);
    equal(await web.locator('#items .ko-topic-group time').count(), 0, 'Inbox thread titles have no date');
    await check('#items .message-time', '#items .message-time .ko-time');
    await check('#topics .ko-topic-mark time');
    const group = web.locator('#topics .ko-topic-date time').first();
    const exactDay = await group.evaluate(node => {
      if (!(node instanceof HTMLTimeElement)) return false;
      return node.title === new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(new Date(node.dateTime + 'T12:00:00'));
    });
    require(exactDay, 'Date group uses its exact local day tooltip');
    const column = await web.locator('#items>.row[data-preview] .message-time .ko-time').first().evaluate(node => {
      const container = node.parentElement;
      const canvas = document.createElement('canvas').getContext('2d');
      if (!container || !canvas) throw Error('Missing time column');
      const style = getComputedStyle(node);
      canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return { width: container.getBoundingClientRect().width,
        longest: Math.max(...['Yesterday 14:32', 'follow-up', '30 Sept 14:32'].map(label => canvas.measureText(label).width)) };
    });
    require(column.longest <= column.width, 'The widest time labels fit without wrapping');
    const baseline = await web.evaluate(() => {
      const rows = ['.user[data-preview]', '.assistant[data-preview]'];
      return rows.map(selector => {
        const row = document.querySelector(selector), time = row?.querySelector('.message-time .ko-time'), text = row?.querySelector('.t,.msg p');
        if (!time || !text) throw Error('Missing baseline landmarks');
        const y = (node: Element) => {
          const pin = document.createElement('span'); pin.style.display = 'inline-block';
          node.prepend(pin); const top = pin.getBoundingClientRect().top; pin.remove(); return top;
        };
        return y(time) - y(text);
      });
    });
    baseline.forEach(delta => near(delta, 0, .5, 'Time aligns with the first text baseline'));
    const inboxLines = await web.evaluate(() => {
      const sample = () => [...document.querySelectorAll('#items>.row[data-preview] :is(.t,.msg p)')].map(node => {
        const range = document.createRange(); range.selectNodeContents(node);
        return new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top))).size;
      });
      const prose = sample(), legacy = document.createElement('style');
      legacy.textContent = '#items .message-time>:is(.ko-time,.waiting-mode){font-family:var(--code)}';
      document.head.append(legacy); const mono = sample(); legacy.remove();
      return { prose, mono };
    });
    require(inboxLines.prose.length > 0, 'Inbox has text in the time-column fixture');
    equal(inboxLines.prose, inboxLines.mono, 'Inbox text keeps its line counts when the time face changes');
    await captureThemes(context, 'inbox');
    await web.locator('#items>[data-key="title:bbbbbbbb"] .ko-topic-group>button:not(.ko-title-act)').click();
    await context.until(web, "document.querySelector('#dock').dataset.selection==='topic'&&!document.querySelector('#presentation')");
    await check('#items .message-time', '#items .message-time .ko-time');
    const list = web.locator('#items .msg ul').first();
    const markers = await list.locator('li').evaluateAll(rows => rows.map(row => {
      const box = row.getBoundingClientRect();
      return { x: box.left, y: box.top, width: innerWidth };
    }));
    require(markers.length > 1, 'The topic view contains a multi-item list');
    await captureThemes(context, 'topic');
    const image = decode(await web.screenshot());
    for (const [at, marker] of markers.entries()) {
      const scale = image.width / marker.width;
      const atPixel = (x: number, y: number) => image.rgba[(Math.floor(y * scale) * image.width + Math.floor(x * scale)) * 4];
      const paper = atPixel(marker.x - 18, marker.y + 8);
      let paints = false;
      for (let x = marker.x - 13; x < marker.x - 1; x++) for (let y = marker.y + 2; y < marker.y + 17; y++)
        paints ||= Math.abs(atPixel(x, y) - paper) > 24;
      require(paints, 'Topic list item ' + (at + 1) + ' paints its marker');
    }
    const oldYear = await web.locator('#items .user time.message-time').first().evaluate(node => {
      const text = node.querySelector('.ko-time');
      const canvas = document.createElement('canvas').getContext('2d');
      if (!text || !canvas) throw Error('Missing older-year time landmarks');
      const style = getComputedStyle(text), label = text.textContent ?? '';
      const measure = (family: string) => {
        canvas.font = `${style.fontWeight} ${style.fontSize} ${family}`;
        return canvas.measureText(label).width;
      };
      return { label, width: node.getBoundingClientRect().width, prose: measure(style.fontFamily),
        head: measure(style.getPropertyValue('--code')) };
    });
    require(/^\d{4} /.test(oldYear.label), 'The topic view fixture has an older-year date');
    require(oldYear.prose <= oldYear.width + .5, 'The older-year label fits its topic float: ' + JSON.stringify(oldYear));
    const sizes = await web.locator('#items>.row .message-time').evaluateAll(stamps => stamps.flatMap(stamp => {
      const label = stamp.firstElementChild, canvas = document.createElement('canvas').getContext('2d');
      if (!label || !canvas) return [];
      const style = getComputedStyle(label);
      canvas.font = `${style.fontSize} ${style.getPropertyValue('--code')}`;
      const old = Math.max(canvas.measureText(label.textContent ?? '').width,
        stamp.closest('.user') ? canvas.measureText('000000000').width : 0);
      return [{ label: label.textContent, old, current: stamp.getBoundingClientRect().width }];
    }));
    for (const size of sizes) require(size.current <= size.old + .5, 'The topic float never takes more text width than HEAD: ' + JSON.stringify(size));
    context.captured.add('dates');
    return;
  }
  if (context.fixture === 'InboxMarkRead') {
    const row = web.locator('#items>[data-key="title:bbbbbbbb"]'), title = row.locator('.ko-topic-group');
    const control = title.getByRole('button', { name: 'Mark Release 0.32 read' });
    const opacity = () => control.evaluate(node => getComputedStyle(node).opacity);
    const scroll = (top: number) => web.locator('#scroll').evaluate((node, at) => { node.scrollTop = at; node.dispatchEvent(new Event('scroll')); }, top);
    await control.waitFor();
    equal(await opacity(), '0', 'The control is hidden at rest');
    await captureThemes(context, 'rest');
    await title.hover({ position: { x: 70, y: 12 } });
    equal(await opacity(), '1', 'Hover reveals the control');
    await captureThemes(context, 'hover');
    await web.setViewportSize({ width: 420, height: 850 });
    await context.until(web, "document.querySelector('#topics').dataset.form==='narrow'");
    await title.hover({ position: { x: 70, y: 12 } });
    equal(await opacity(), '1', 'Narrow hover reveals the control');
    await captureThemes(context, 'narrow-hover');
    await web.setViewportSize({ width: 1080, height: 550 });
    await context.until(web, "document.querySelector('#topics').dataset.form==='wide'");
    await scroll(requireValue(await row.boundingBox()).y + 60);
    await context.until(web, "document.querySelector('[data-key=\"title:bbbbbbbb\"]')?.classList.contains('ko-topic-stuck')");
    await title.hover({ position: { x: 70, y: 12 } });
    equal(await opacity(), '1', 'Stuck title hover reveals the control');
    await captureThemes(context, 'stuck-hover');
    await control.click();
    await control.waitFor({ state: 'detached' });
    await ready(web);
    near(requireValue(await row.boundingBox()).y, 0, .5, 'The read thread lands at the view top');
    equal(await web.locator('#items>[data-seq="7"]').getAttribute('data-preview'), 'read', 'The last reply is a read preview');
    equal(await web.locator('#items>[data-seq="6"]').count(), 0, 'The earlier reply leaves the Inbox');
    equal(await js(web, "inboxRequests.filter(([name])=>name==='seen').map(([,body])=>body.topics)"),
      [[{ topic: 'bbbbbbbb', at: 1700000010000 }]], 'Seen uses the time of the latest post');
    await push(`const t=topicsState.topics.find(row=>row.id==='cccccccc').at;push({type:'unread',epoch:'inbox',topics:[{topic:'cccccccc',
      at:t-1,count:1,first:3,newest:t}]});finishRead()`);
    await web.setViewportSize({ width: 1080, height: 850 });
    await scroll(0);
    await web.mouse.move(70, requireValue(await title.boundingBox()).y + 12);
    await captureThemes(context, 'after');
    return;
  }
  if (context.fixture === 'InboxArchive') {
    await context.until(web, "document.querySelectorAll('#items .ko-topic-group button[aria-label^=Archive]').length>=3");
    const row = (topic: string) => web.locator('#items>.row[data-key="title:' + topic + '"]');
    const control = (topic: string) => row(topic).getByRole('button', { name: /^Archive / });
    const topicIds = await web.locator('#items .ko-topic-group').evaluateAll(groups => groups
      .map(group => group.closest<HTMLElement>('[data-key]')?.dataset.key?.split(':')[1]).filter(Boolean));
    const [first, second, third] = topicIds;
    require(first && second && third, 'Archive needs three threads');
    const liveBefore = await row(first).boundingBox(), before = await row(second).locator('.ko-topic-group>button:not(.ko-title-act)').boundingBox();
    equal(await control(second).evaluate(node => getComputedStyle(node).opacity), '0');
    await captureThemes(context, 'rest');
    await row(second).locator('.ko-topic-group').hover();
    equal(await control(second).evaluate(node => getComputedStyle(node).opacity), '1');
    equal(await row(second).locator('.ko-topic-group>button:not(.ko-title-act)').boundingBox(), before, 'Hover keeps the name box');
    await captureThemes(context, 'hover');
    const archive = (topic: string) => push(`push({...topicsState,topics:topicsState.topics.map(row=>row.id===${JSON.stringify(topic)}?{...row,archived:true}:row)})`);
    await control(second).focus();
    await web.keyboard.press('Enter');
    equal(await js(web, "inboxRequests.filter(([name])=>name==='topicsArchive').at(-1)?.[1].topic"), second);
    await archive(second);
    await row(second).waitFor({ state: 'detached' });
    equal(await row(first).boundingBox(), liveBefore, 'Threads above the archived thread do not move');
    equal(await control(third).evaluate(node => document.activeElement === node), true, 'Keyboard archive focuses the next control');
    await web.setViewportSize({ width: 1080, height: 360 });
    await web.locator('#scroll').evaluate((node, at) => { node.scrollTop = at; node.dispatchEvent(new Event('scroll')); },
      requireValue(liveBefore).y + 60);
    await context.until(web, `document.querySelector('[data-key="title:${first}"]')?.classList.contains('ko-topic-stuck')`);
    await row(first).locator('.ko-topic-group').hover({ timeout: 5000 });
    equal(await control(first).evaluate(node => getComputedStyle(node).opacity), '1', 'A stuck title reveals its archive control');
    await captureThemes(context, 'stuck-hover');
    await control(first).click();
    await archive(first);
    await row(first).waitFor({ state: 'detached' });
    const ending = await web.locator('#scroll').evaluate(node => ({ top: node.scrollTop, max: node.scrollHeight - node.clientHeight }));
    near(requireValue(await row(third).boundingBox()).y, 0, .5, 'The next thread lands at the wide view top: ' + JSON.stringify(ending));
    const visible = () => web.locator('#items>.row').evaluateAll(rows => Object.fromEntries(rows.flatMap(row => {
      const box = row.getBoundingClientRect(), key = row.getAttribute('data-key');
      return key && box.bottom > 0 && box.top < innerHeight ? [[key, box.top]] : [];
    })));
    await web.mouse.move(400, 200);
    for (const delta of [-12, 12, -50]) {
      const before = await visible(), top = await web.locator('#scroll').evaluate(node => node.scrollTop);
      await web.mouse.wheel(0, delta);
      await context.until(web, `document.querySelector('#scroll').scrollTop!==${top}`);
      await ready(web);
      const after = await visible(), next = await web.locator('#scroll').evaluate(node => node.scrollTop);
      near(next - top, delta, .5, 'One wheel step in the archive room moves by its delta');
      for (const [key, y] of Object.entries(before)) if (after[key] !== undefined)
        near(after[key] - y, -delta, .5, 'Each visible row follows the wheel step');
    }
    context.captured.add('archive');
    return;
  }
  if (context.fixture === 'NarrowChatWidth') {
    await context.until(web, "!!window.topicsState&&document.querySelector('#dock').dataset.selection==='all'");
    const topic = 'aaaaaaaa', at = 1700000012000;
    const items = [
      { kind: 'user', seq: 0, at, topic, revision: 0, final: true, text: 'Show the command for checking the next release.', images: [], attachments: [] },
      { kind: 'assistant', seq: 1, at: at + 1, topic, revision: 0, final: true, post: { call: 'check' }, stop: 'stop', error: '',
        blocks: [{ type: 'text', text: 'Run this command before release.\n\n~~~sh\nmake check && make release-check\n~~~' }] },
    ];
    await push(`push({...topicsState,sessionId:'narrow-width',topics:[{id:'${topic}',name:'Release checks',at:${at},colour:1,archived:false}],turn:undefined});
      push({type:'reset',epoch:'narrow-width',items:${JSON.stringify(items)},more:false})`);
    const size = async (width: number) => {
      await web.setViewportSize({ width, height: 800 });
      await context.until(web, `document.querySelector('#topics').dataset.form==='${width < 960 ? 'narrow' : 'wide'}'`);
      // Rows reflow before the page moves them, and `ready` does not wait for a frame.
      await context.until(web, "[...document.querySelectorAll('#items>.row')].every((row,at,rows)=>!at||row.getBoundingClientRect().top>=rows[at-1].getBoundingClientRect().bottom-1)");
      await ready(web);
    };
    const box = () => web.evaluate(() => {
      const row = document.querySelector('#items .user'), text = row?.querySelector('.t'), time = row?.querySelector('.message-time');
      const composer = document.querySelector('#dock .ko-band'), clip = document.querySelector('#transcript'), line = document.querySelector('#topics>.ko-topics-line,#inbox-title:not([hidden]) .ko-agent-title');
      if (!row || !text || !time || !composer || !clip || !line) throw Error('Missing narrow width landmarks');
      const band = row.getBoundingClientRect(), input = composer.getBoundingClientRect(), pinned = line.getBoundingClientRect();
      return { pane: innerWidth, column: clip.getBoundingClientRect().width, text: text.getBoundingClientRect().left,
        time: innerWidth - time.getBoundingClientRect().right, bands: [band, input, pinned].map(r => [r.left, r.right]) };
    });
    const check = async (where: string) => {
      const b = await box();
      equal({ column: b.column, bands: b.bands, text: b.text, time: b.time },
        { column: b.pane, bands: [[0, b.pane], [0, b.pane], [0, b.pane]], text: 20, time: 20 }, where + ': surfaces fill the narrow pane with 20px text insets');
    };
    const select = async (name: string) => {
      await web.locator(topicPopupButton).click(); await web.locator('#topics .ko-popup .ko-topic-name').filter({ hasText: new RegExp('^' + name + '$') }).click();
      await context.until(web, `document.querySelector('#dock').dataset.selection==='${name === 'Inbox' ? 'all' : 'topic'}'&&!document.querySelector('#presentation')`);
    };
    await size(800);
    await context.until(web, "!!document.querySelector('#items .user .message-time')&&!!document.querySelector('#items .assistant pre')");
    await check('Inbox at 800');
    await select('Release checks'); await check('Topic at 800'); await select('Inbox');
    for (const width of [700, 400]) {
      await size(width);
      await check('Inbox at ' + width); await captureThemes(context, 'inbox-' + width);
      await select('Release checks'); await check('Topic at ' + width); await captureThemes(context, 'topic-' + width);
      await select('Inbox');
    }
    await select('Release checks');
    await size(959); const narrow = await box();
    await size(960); const wide = await box();
    require(Math.abs(narrow.text - wide.text) <= 4, 'The text edge moves no more than the difference of the side tokens');
    context.captured.add('width');
    return;
  }
  if (context.fixture === 'Spoken') {
    const user = (seq: number, topic: string, at: number, text: string, spoken = true) =>
      ({ kind: 'user', seq, at, topic, revision: 0, final: true, text, images: [], attachments: [], ...(spoken && { spoken }) });
    const day = 86400000, topics = [['aaaaaaaa', 'Release checks', now], ['bbbbbbbb', 'Installer', now - 60000], ['c1c1c1c1', 'Soak test', now - day]] as const;
    const olga = { login: 'olga', name: 'Olga Berg', owner: true }, ana = { login: 'ana', name: 'Ana Lind', owner: false };
    const long = { login: 'bart', name: 'Bartholomew-Maximilian Featherstonehaugh', owner: false };
    const items = [
      user(0, 'aaaaaaaa', now - 5 * day, 'Can you look at the release script again and tell me why it stops before the tag is pushed, because I think that the check for a clean tree is wrong on Linux?'),
      user(1, 'c1c1c1c1', now - day, 'Start the soak test for the night.'),
      user(2, 'bbbbbbbb', now - 60000, 'Build the installer.', false),
      user(3, 'aaaaaaaa', now - 30000, 'Show the release checks.', false),
      user(4, 'aaaaaaaa', now, 'Run all of them now.'),
    ].map((item, index) => ({ ...item, ...(index === 0 ? { person: ana } : index === 1 ? { person: long } : index === 4 ? { person: ana } : {}) }));
    const prompt = (id: string, text: string, person: typeof olga) => ({ id, text, attachments: [], topic: 'aaaaaaaa', spoken: true, person });
    await context.until(web, "!!window.topicsState&&document.querySelector('#dock').dataset.selection==='all'");
    await push(`push({...topicsState,sessionId:'spoken',children:[],topics:${JSON.stringify(topics.map(([id, name, at], colour) => ({ id, name, at, colour, archived: false })))},
      turn:{since:${now},from:4,topics:['aaaaaaaa']},people:${JSON.stringify([olga, ana, long])},queue:${JSON.stringify({ steering: [prompt('steer', 'Skip the slow ones.', ana)], followUp: [prompt('follow', 'Then write the notes.', long)] })}});
      push({type:'reset',epoch:'spoken',items:${JSON.stringify(items)},more:false})`);
    for (const [form, width] of [['', 1080], ['narrow-', 400]] as const) {
      await web.setViewportSize({ width, height: 700 });
      await context.until(web, `document.querySelector('#topics').dataset.form==='${width < 960 ? 'narrow' : 'wide'}'`);
      for (const view of ['inbox', 'topic'] as const) {
        const name = view === 'inbox' ? 'Inbox' : 'Release checks', selection = view === 'inbox' ? 'all' : 'topic';
        if (await web.locator('#dock').getAttribute('data-selection') !== selection) {
          if (width < 960) await web.locator(topicPopupButton).click();
          await web.locator(width < 960 ? '#topics .ko-popup .ko-topic-name' : '#topics>.ko-topics .ko-topic-name').filter({ hasText: new RegExp('^' + name + '$') }).click();
        }
        await context.until(web, `document.querySelector('#dock').dataset.selection==='${selection}'&&!document.querySelector('#presentation')&&document.querySelectorAll('#items .waiting .spoken').length===2&&document.querySelectorAll('#items .waiting .writer').length===2`);
        await web.locator('#items .waiting').first().hover();
        await captureThemes(context, form + view);
      }
    }
    return;
  }
  if (context.fixture === 'WideHeaderEdge') {
    const scroll = (top: number) => web.locator('#scroll').evaluate((node, at) => { node.scrollTop = at; node.dispatchEvent(new Event('scroll')); }, top);
    const check = async (selector: string) => {
      await context.until(web, `[...document.querySelectorAll(${JSON.stringify(selector)})].some(row=>getComputedStyle(row,'::after').opacity==='1')`);
      const box = await web.locator(selector).first().evaluate(row => {
        const widget = document.querySelector('#topics>.ko-topics'), column = document.querySelector('#transcript');
        if (!widget || !column) throw Error('Missing wide layout landmarks');
        const edge = getComputedStyle(row, '::after');
        return { overhang: -parseFloat(edge.right), fill: row.getBoundingClientRect().right,
          column: column.getBoundingClientRect().right, widget: widget.getBoundingClientRect().left,
          bottom: row.getBoundingClientRect().bottom, viewport: innerWidth, pointer: edge.pointerEvents, mask: edge.maskImage };
      });
      near(box.overhang, box.widget - box.column - 4, .5, 'The overhang is the widget gap minus 4px');
      near(box.fill, box.column, .5, 'The opaque fill stops at the column');
      require(box.widget - (box.fill + box.overhang) >= 3.5, 'The fade leaves 4px clear before the original widget box');
      equal(box.pointer, 'none'); require(box.mask.startsWith('linear-gradient('), 'The right edge fades with a mask');
      const image = decode(await web.screenshot()), scale = image.width / box.viewport;
      const pixel = (x: number, y: number) => image.rgba[(Math.floor(y * scale) * image.width + Math.floor(x * scale)) * 4];
      const contrast = (dx: number) => Math.abs(pixel(box.column + dx, box.bottom - .5) - pixel(box.column + dx, box.bottom - 3));
      require(contrast(2) > contrast(9) && contrast(9) > 0, 'Painted rule fades beyond the column without clipping');
    };
    for (const width of [960, 1080]) {
      await web.setViewportSize({ width, height: 360 });
      await context.until(web, "document.querySelector('#topics').dataset.form==='wide'&&document.querySelectorAll('#items [data-key^=title]').length>=2");
      await scroll(180);
      await check('#items>.ko-topic-stuck .ko-topic-group');
      if (width === 960) await captureThemes(context, 'stuck');
      await web.locator('#topics .ko-topic-name').filter({ hasText: /^Release 0\.32$/ }).click();
      await context.until(web, "document.querySelector('#dock').dataset.selection==='topic'&&!document.querySelector('#presentation')");
      await web.locator('#scroll').evaluate(node => {
        node.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }));
        node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
        node.dispatchEvent(new Event('scroll'));
      });
      await check('#topics>.ko-topic-title');
      await context.until(web, "getComputedStyle(document.querySelector('.koa-dock-edge'),'::after').opacity==='1'");
      const dockEdge = await web.evaluate(() => {
        const header = document.querySelector('#topics>.ko-topic-title'), dock = document.querySelector('.koa-dock-edge');
        const widget = document.querySelector<HTMLElement>('#topics>.ko-topics');
        if (!header || !dock || !widget) throw Error('Missing wide layout landmarks');
        const head = getComputedStyle(header, '::after'), edge = getComputedStyle(dock, '::after');
        const dockBox = dock.getBoundingClientRect(), widgetBox = widget.getBoundingClientRect();
        const right = dockBox.right - parseFloat(edge.right), headerRight = header.getBoundingClientRect().right - parseFloat(head.right);
        const x = (dockBox.right + right) / 2, y = dockBox.top - 2;
        const translate = widget.style.translate;
        const through = !!document.elementFromPoint(x, y)?.closest('#scroll');
        let widgetHit = false;
        try {
          widget.style.translate = `${x - widgetBox.left - 2}px ${y - widgetBox.top - 2}px`;
          const hit = document.elementFromPoint(x, y);
          widgetHit = !!hit && widget.contains(hit);
        } finally { widget.style.translate = translate; }
        return { right, headerRight, clear: widgetBox.left - right, pointer: edge.pointerEvents, mask: edge.maskImage, headerMask: head.maskImage, through, widgetHit };
      });
      near(dockEdge.right, dockEdge.headerRight, .5, 'The dock and header fades end at the same x');
      require(dockEdge.clear >= 3.5, 'The dock fade leaves 4px clear before the widget');
      equal([dockEdge.pointer, dockEdge.mask, dockEdge.through, dockEdge.widgetHit], ['none', dockEdge.headerMask, true, true], 'The dock uses the header mask and does not take pointer hits, even under the widget');
      if (width === 960) await captureThemes(context, 'topic');
      await web.locator('#topics .ko-topic-all').click();
    }
    await context.until(web, "document.querySelector('#dock').dataset.selection==='all'&&!document.querySelector('#presentation')");
    const topic = 'aaaaaaaa', long = 'Long_unbroken_word'.repeat(38), at = 1700000012000;
    await web.route(url => url.pathname.endsWith('/@rpc/koa-files/image'), route => route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="160"><rect width="100%" height="100%" fill="red"/></svg>' }));
    const overflow = [
      { kind: 'user', seq: 0, at, topic, revision: 0, final: true, text: 'https://example.test/' + long, attachments: [],
        images: [{ id: '0.0', width: 1500, height: 160, revision: 0, bytes: 100, mimeType: 'image/svg+xml' }] },
      { kind: 'assistant', seq: 1, at: at + 1, topic, revision: 0, final: true, post: { call: 'overflow' }, stop: 'stop', error: '',
        blocks: [{ type: 'text', text: '~~~sh\n' + long + '\n~~~\n\n| Heading | Wide column |\n| --- | --- |\n| Example | ' + long + ' |' }] },
    ];
    await push(`push({...topicsState,turn:undefined,topics:topicsState.topics.filter(row=>row.id==='${topic}')});push({type:'reset',epoch:'edge-overflow',items:${JSON.stringify(overflow)},more:false})`);
    await context.until(web, "!!document.querySelector('#items pre')&&!!document.querySelector('#items table')&&[...document.querySelectorAll('#items img')].some(image=>image.complete&&image.naturalWidth===1500)");
    const more = web.locator('#items .ko-inbox-more');
    for (let count = await more.count(); count > 0; count--) await more.first().click();
    await js(web, "document.querySelector('#topics>.ko-topics').style.visibility='hidden'");
    await scroll(0);
    await scroll(requireValue(await web.locator('#items>.ko-topic-title-row').boundingBox()).y + 10);
    await context.until(web, "document.querySelector('#items .ko-topic-stuck')!==null");
    const spill = async () => {
      await ready(web);
      const area = await web.evaluate(() => {
        const transcript = document.querySelector('#transcript'), sticky = document.querySelector('#items>.ko-topic-stuck .ko-topic-group');
        if (!transcript) throw Error('Missing transcript');
        return { width: innerWidth, height: innerHeight, column: transcript.getBoundingClientRect().right,
          edge: sticky?.getBoundingClientRect().bottom ?? -100 };
      });
      const image = decode(await web.screenshot()), scale = image.width / area.width;
      const offset = (x: number, y: number) => (y * image.width + x) * 4;
      const sample = offset(Math.floor((area.width - 35) * scale), Math.floor(35 * scale));
      for (let y = Math.floor(3 * scale); y < (area.height - 4) * scale; y++) {
        if (y >= (area.edge - 1) * scale && y < (area.edge + 16) * scale) continue;
        for (let x = Math.ceil(area.column * scale); x < (area.width - 45) * scale; x++) {
          const pixel = offset(x, y);
          if (!image.rgba.subarray(pixel, pixel + 3).equals(image.rgba.subarray(sample, sample + 3))) {
            const hit = await web.evaluate(({ x, y }) => document.elementsFromPoint(x, y).map(el => [el.tagName, el.id, el.className]), { x: x / scale, y: y / scale });
            throw Error('Transcript spill at ' + x / scale + ',' + y / scale + ': ' + JSON.stringify({ hit, rgb: [...image.rgba.subarray(pixel, pixel + 3)], paper: [...image.rgba.subarray(sample, sample + 3)], area }));
          }
        }
      }
    };
    await spill();
    await scroll(330); await spill();
    context.captured.add('edge');
    return;
  }
  if (context.fixture === 'InboxScrollShadow') {
    const line = '#topics>.ko-topics-line', thread = '#items .ko-topic-group', stuck = '#items>.ko-topic-stuck .ko-topic-group';
    const scroll = (top: number) => web.locator('#scroll').evaluate((node, value) => {
      node.scrollTop = value; node.dispatchEvent(new Event('scroll'));
    }, top);
    const edge = async (selector: string, shown: boolean, name: string) => {
      const shownOpacity = shown ? '1' : '0';
      await context.until(web, `[...document.querySelectorAll(${JSON.stringify(selector)})].length>0&&[...document.querySelectorAll(${JSON.stringify(selector)})]
        .every(row=>getComputedStyle(row,'::after').opacity==='${shownOpacity}')`);
      for (const theme of ['light', 'dark'] as const) {
        await context.setTheme(theme);
        const box = await web.locator(selector).first().evaluate(row => {
          const edge = getComputedStyle(row, '::after');
          return { height: edge.height, top: edge.top, rowHeight: row.getBoundingClientRect().height,
            pointer: edge.pointerEvents, strength: getComputedStyle(row).getPropertyValue('--edge-strength').trim(), fill: edge.backgroundImage };
        });
        equal([box.height, box.pointer], ['17px', 'none'], name + ': combined line and shadow geometry');
        near(parseFloat(box.top), box.rowHeight - 1, .5, name + ': the combined edge begins at the last pixel of the fill');
        equal(box.strength, theme === 'dark' ? '4' : '1', name + ': uses the theme alpha');
        require(box.fill.startsWith('linear-gradient('), name + ': uses the fixed gradient');
        const bar = await web.locator(selector).first().evaluate(row => [row, ...row.querySelectorAll('.ko-topics-line-name')].some(node => {
          const mark = getComputedStyle(node, '::before');
          return mark.content !== 'none' && mark.display !== 'none' && parseFloat(mark.width) === 2 && parseFloat(mark.top) === 0;
        }));
        equal(bar, false, name + ': the header has no topic bar');
        await context.pageSnapshot(name + '-' + theme, context.fixture);
      }
    };
    await web.setViewportSize({ width: 1080, height: 360 });
    await context.until(web, "document.querySelectorAll('#items [data-key^=title]').length>=2");
    await scroll(0);
    equal(await web.locator(stuck).count(), 0, 'No wide Inbox title is stuck at the top');
    await edge(thread, false, 'thread-rest');
    await scroll(180);
    await edge(stuck, true, 'thread-stuck');
    equal(await web.locator('#items>.row:not(.ko-topic-stuck) .ko-topic-group').evaluateAll(rows =>
      rows.every(row => getComputedStyle(row, '::after').opacity === '0')), true,
    'An in-flow Inbox title does not paint a shadow or line');

    await web.locator('#topics .ko-topic-name').filter({ hasText: /^Release 0\.32$/ }).click();
    await context.until(web, "document.querySelector('#dock').dataset.selection==='topic'&&!document.querySelector('#presentation')");
    await scroll(0); await edge(line, false, 'topic-rest');
    await scroll(90); await edge(line, true, 'topic-scrolled');

    await web.locator('#topics .ko-topic-all').click();
    await web.setViewportSize({ width: 420, height: 360 });
    await context.until(web, "document.querySelector('#dock').dataset.selection==='all'&&document.querySelector('#topics').dataset.form==='narrow'");
    await scroll(0); await edge('#inbox-title .ko-agent-title', false, 'pinned-rest');
    await scroll(180); await edge(stuck, true, 'pinned-scrolled');
    equal(await web.locator(stuck).locator('.ko-inbox-marks').count(), 1, 'The narrow stuck title carries its right marks');
    context.captured.add('geometry');
    return;
  }
  if (context.fixture === 'InboxStuckNames') {
    const sticky = '#items .ko-topic-group', agent = '#inbox-title .ko-agent-title', marks = '.ko-inbox-marks';
    const scroll = (top: number) => web.locator('#scroll').evaluate(async (node, value) => {
      node.scrollTop = value; node.dispatchEvent(new Event('scroll'));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, top);
    const marksBox = () => web.locator(marks).boundingBox();
    const lineAcross = async (selector: string) => {
      await context.until(web, `getComputedStyle(document.querySelector(${JSON.stringify(selector)}),'::after').opacity==='1'`);
      const header = requireValue(await web.locator(selector).boundingBox()), actual = decode(await web.screenshot());
      const scale = actual.width / header.width, y = Math.floor((header.y + header.height - .5) * scale);
      const row = actual.rgba.subarray(y * actual.width * 4, (y + 1) * actual.width * 4);
      const paper = actual.rgba[(y - Math.ceil(3 * scale)) * actual.width * 4];
      require(Math.abs(row[0] - paper) > 3, 'The line is visible');
      for (let x = 4; x < row.length; x += 4) near(row[x], row[0], 2, 'The header line reaches the right pane edge without a notch');
      const mark = requireValue(await marksBox());
      require(mark.y + mark.height < header.y + header.height - 1, 'The line stays below the marks');
    };
    const box = (selector: string) => web.locator(selector).evaluate(node => {
      const row = node.getBoundingClientRect(), end = node.parentElement?.getBoundingClientRect().bottom;
      if (end === undefined) throw Error('Missing sticky carrier');
      const name = node.querySelector('.ko-thread-name,.ko-header-agent');
      if (!name) throw Error('Missing sticky name');
      const range = document.createRange(); range.selectNodeContents(name);
      const ink = range.getBoundingClientRect(), shadow = getComputedStyle(node, '::after');
      return { top: row.top, end, height: row.height, ink: { left: ink.left, right: ink.right, top: ink.top, bottom: ink.bottom },
        shadow: shadow.opacity, chevron: node.querySelector('.ko-inbox-chevron button')?.checkVisibility() ?? false,
        count: node.querySelector('.ko-thread-count')?.checkVisibility() ?? false };
    });
    await context.until(web, "document.querySelectorAll('#items .ko-topic-group').length>=2");
    const target = await web.locator(sticky).evaluateAll(groups => groups.slice(0, 2).map(group => group.closest('.row')?.getAttribute('data-key')));
    const first = `#items>[data-key="${target[0]}"] .ko-topic-group`, second = `#items>[data-key="${target[1]}"] .ko-topic-group`;
    const steps = [2, 10, 20, 30, 38, 30, 20, 10, 2], curves: number[][] = [];
    for (const width of [1080, 420]) {
      await web.setViewportSize({ width, height: 360 });
      await context.until(web, `document.querySelector('#topics').dataset.form==='${width === 420 ? 'narrow' : 'wide'}'`);
      await scroll(0);
      const start = await box(first), fixed = width === 420 ? requireValue(await marksBox()) : undefined;
      const curve: number[] = [];
      for (const [at, overlap] of steps.entries()) {
        const top = Math.round(start.end - start.height + overlap);
        await scroll(top);
        const title = await box(first);
        near(title.top, title.end - title.height, .5, 'The carrier pushes the entire title at its end');
        curve.push(title.top + top - start.end + start.height);
        if (fixed) {
          require(title.ink.right <= fixed.x, 'The moving title is clear of the fixed marks');
          const moving = requireValue(await marksBox());
          near(moving.x, fixed.x, .5, 'The marks keep their right alignment');
          near(moving.y - fixed.y, title.top, .5, 'The marks travel with their header');
          require(title.chevron && !title.count, 'An outgoing title keeps its chevron and no count');
          if (at === 2) { await lineAcross(first); await captureThemes(context, 'thread-half'); }
        }
      }
      curves.push(curve);
    }
    curves[0].forEach((value, at) => near(value, curves[1][at], .5, 'Narrow and wide have the same carrier curve'));

    await scroll(0);
    const above = await box(agent), fixed = requireValue(await marksBox());
    require(above.chevron && above.ink.right <= fixed.x, 'The agent has a chevron and clears the marks');
    await scroll(Math.round(above.end - above.height / 2));
    const pushingAgent = await box(agent);
    near(pushingAgent.top, pushingAgent.end - pushingAgent.height, .5, 'The agent carrier pushes off at the end of the composer');
    await context.until(web, "getComputedStyle(document.querySelector('#inbox-title .ko-agent-title'),'::after').opacity==='1'");
    await captureThemes(context, 'agent-half');

    await scroll(0);
    const previous = await box(first), next = await box(second);
    await scroll(Math.ceil(previous.end + 1));
    equal(await web.locator('#items>.ko-topic-stuck').count(), 0, 'No sticky surface in the gap');
    const offscreen = requireValue(await marksBox());
    require(offscreen.y + offscreen.height <= 0, 'No marks paint in the gap');
    require((await box(first)).end <= 0, 'The previous title and fill have left');
    await context.until(web, `getComputedStyle(document.querySelector(${JSON.stringify(second)}),'::after').opacity==='0'`);
    await captureThemes(context, 'gap');
    const before = Math.round(next.top - 10), landed = Math.ceil(next.top);
    for (const [at, top] of [before, landed, before, landed].entries()) {
      await scroll(top);
      const title = await box(second);
      equal(title.chevron, top === landed, 'The chevron appears only in the landing frame');
      near(title.top, top === landed ? 0 : next.top - top, .5, 'The next title stays in flow until it sticks');
      require(title.ink.top > 0 && title.ink.right <= fixed.x, 'The whole next name clears the pane top and marks');
      if (top === landed) equal(await marksBox(), fixed, 'The landed marks have the same box as the agent header marks');
      if (at === 0) await captureThemes(context, 'next');
      if (at === 1) { await lineAcross(second); await captureThemes(context, 'landed'); }
    }
    context.captured.add('names');
    return;
  }
  if (context.fixture === 'InboxSendSlide') {
    await context.until(web, "document.querySelectorAll('#items [data-key^=title]').length===4");
    const inbox = web.locator('#topics .ko-topic-all'), reply = web.locator('#items>[data-key="reply:bbbbbbbb"] .ko-reply');
    for (const kind of ['reply', 'top', 'reduce', 'narrow'] as const) {
      const reduce = kind === 'reduce', topComposer = kind === 'top', text = 'Inbox slide: ' + kind;
      if (kind === 'narrow') {
        await web.setViewportSize({ width: 800, height: 850 });
        await context.until(web, "document.querySelector('#topics').dataset.form==='narrow'");
      }
      await web.emulateMedia({ reducedMotion: reduce ? 'reduce' : 'no-preference' });
      await context.until(web, "document.querySelector('#dock').dataset.selection==='all'&&!document.querySelector('#presentation')");
      if (!topComposer) await reply.click({ timeout: 5000 });
      const field = topComposer ? '#prompt' : '#items>[data-key="reply:bbbbbbbb"] .ko-reply-text';
      const editor = web.locator(field + ' .cm-content');
      await editor.fill(text, { timeout: 5000 });
      await js(web, `(()=>{
        const first=element=>{const walk=document.createTreeWalker(element,NodeFilter.SHOW_TEXT),range=document.createRange(),text=walk.nextNode();
          range.selectNodeContents(text);return range.getClientRects()[0].top};
        const editor=document.querySelector(${JSON.stringify(field + ' .cm-line')});
        window.inboxSlide={start:first(editor),frames:[],done:false};
        const sample=()=>{
          if(document.querySelector('#dock').dataset.selection==='topic'&&!document.querySelector('#presentation')){
            const list=document.querySelector('#items'),rows=[...list.children],row=rows.find(node=>node.querySelector('.t')?.textContent.includes(${JSON.stringify(text)}));
            const animations=row?.getAnimations()??[],transform=row&&getComputedStyle(row).transform;
            const y=row&&first(row.querySelector('.t')),draft=document.querySelector('#prompt .cm-content').cloneNode(true);
            draft.querySelector('.cm-placeholder')?.remove();
            inboxSlide.frames.push({y,transform,travelling:animations.length===1,duration:animations[0]?.effect.getTiming().duration,
              other:rows.filter(node=>node!==row).map(node=>[node.dataset.key,node.getBoundingClientRect().top,getComputedStyle(node).transform]),
              dock:document.querySelector('#dock').getBoundingClientRect().top,empty:!draft.textContent,
              clipped:getComputedStyle(document.querySelector('#transcript')).overflowX==='clip',
              spill:row?.getBoundingClientRect().right-document.querySelector('#transcript').getBoundingClientRect().right,
              focused:!!document.activeElement?.closest('#prompt'),reply:!!list.querySelector('.ko-reply')});
            if(row&&!animations.length){inboxSlide.done=true;return}
          }
          if(inboxSlide.frames.length<100)requestAnimationFrame(()=>setTimeout(sample,0));
        };
        document.addEventListener('keydown',()=>requestAnimationFrame(()=>setTimeout(sample,0)),{capture:true,once:true});
      })()`);
      await editor.press('Enter');
      await context.until(web, 'window.inboxSlide.done');
      type Frame = { y: number; transform: string; travelling: boolean; duration?: number; other: unknown[]; dock: number; empty: boolean; clipped: boolean; spill: number; focused: boolean; reply: boolean };
      const { start, frames } = await js<{ start: number; frames: Frame[] }>(web, 'window.inboxSlide');
      const first = requireValue(frames[0]), last = requireValue(frames.at(-1)), distance = start - last.y;
      const wrong = frames.find(frame => !Number.isFinite(frame.y) || !frame.empty || !frame.focused || frame.reply);
      require(!wrong, kind + ': every chat frame owns the sent text once: ' + JSON.stringify(wrong));
      for (const frame of frames) {
        equal(frame.other, last.other, kind + ': other rows stand at the landing');
        equal(frame.dock, last.dock, kind + ': the dock stands at the landing');
        require(frame.clipped && frame.spill <= .5, kind + ': the sliding row stays clipped to the chat column');
      }
      equal(first.travelling, !reduce, kind + ': only full motion starts travel');
      equal(last.transform, 'none', kind + ': the last frame is at the normal landing');
      if (reduce) near(first.y, last.y, 1, 'Reduce Motion paints the final landing first');
      else {
        require(topComposer ? distance < -8 : distance > 8, kind + ': travel has the expected direction: ' + distance);
        near(first.y, start, 1, kind + ': the first chat frame starts on the old text line');
        const viewport = await js<number>(web, "document.querySelector('#scroll').clientHeight");
        near(requireValue(first.duration), Math.min(360, 180 + 180 * Math.abs(distance) / viewport), 1, kind + ': duration scales with travel');
      }
      context.log('Inbox send slide ' + kind + ': ' + JSON.stringify({ start, first: first.y, last: last.y, frames: frames.length }));
      if (kind !== 'narrow') await inbox.click({ timeout: 5000 });
      else {
        const scroller = web.locator('#scroll');
        const top = () => scroller.evaluate(node => node.scrollTop);
        const sent = web.locator('#items>.user').filter({ hasText: text });
        require((await web.locator('#room').boundingBox())?.height ?? 0, 'The send fixture has scroll room');
        await web.mouse.move(400, 200);
        for (const delta of [-12, 12]) {
          const before = await top(), y = requireValue(await sent.boundingBox()).y;
          await web.mouse.wheel(0, delta);
          await context.until(web, `document.querySelector('#scroll').scrollTop!==${before}`);
          await ready(web);
          near(await top() - before, delta, .5, 'The first wheel step also preserves send room');
          near(requireValue(await sent.boundingBox()).y - y, -delta, .5, 'The sent row moves by the wheel delta');
        }
      }
    }
    context.captured.add('motion');
    return;
  }
  if (context.fixture === 'InboxPreviewCuts') {
    await context.until(web, "!!window.topicsState && document.querySelector('#dock').dataset.selection==='all'");
    await web.route(url => url.pathname.endsWith('/@rpc/koa-files/image'), route => route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="120"><rect width="50" height="120" fill="blue"/><rect x="50" width="50" height="120" fill="red"/></svg>' }));
    const at = 1700000012000;
    const cases = [
      { name: 'mixed', id: 'aaaaaaaa', unread: true, text: 'Here are the changes for the next release.\n\n' +
        Array.from({ length: 10 }, (_, n) => '- Release check ' + (n + 1)).join('\n') },
      { name: 'read', id: 'bbbbbbbb', text: 'The service exits without clients.  \nKeep the last active connections open.  \n' +
        'The verification can now run.  \nSend the result to the team.' },
      { name: 'user', id: 'cccccccc', user: 'Prepare the release notes.  \nInclude the new window commands.  \n' +
        'Check the manual page.  \nSend the summary to the release team.' },
      { name: 'code', id: 'dddddddd', unread: true, text: 'Use these commands to check the build.\n\n~~~sh\n' +
        Array.from({ length: 12 }, (_, n) => 'make check_' + (n + 1) + ' ARG=' + 'check-argument-'.repeat(10)).join('\n') + '\n~~~' },
      { name: 'exact', id: 'eeeeeeee', text: 'First line.  \nSecond line.  \nThird line.' },
      { name: 'tall', id: 'ffffffff', user: '', image: true },
    ];
    const topics = cases.map(({ id, name }, index) => ({ id, name, at: at - index, colour: index, archived: false }));
    const items = cases.flatMap(({ id, user, text, image }, index) => [
      { seq: 2 * index, kind: 'user', at: at - 100, topic: id, text: user ?? 'Check the result.', attachments: [], final: true, revision: 0,
        images: image ? [{ id: '10.0', width: 100, height: 120, revision: 0, bytes: 100, mimeType: 'image/svg+xml' }] : [] },
      ...(text ? [{ seq: 2 * index + 1, kind: 'assistant', at, topic: id, blocks: [{ type: 'text', text }], final: true, revision: 0,
        post: { call: 'check' }, stop: 'stop', error: '' }] : []),
    ]);
    const unread = cases.flatMap(({ id, unread }, index) => unread ? [{ topic: id, at: at - 1, count: 1, first: 2 * index + 1, newest: at }] : []);
    await push(`push({...topicsState,sessionId:'inbox-cuts',topics:${JSON.stringify(topics)},turn:undefined});
      push({type:'reset',epoch:'inbox-cuts',items:${JSON.stringify(items)},more:false});
      push({type:'unread',epoch:'inbox-cuts',topics:${JSON.stringify(unread)}})`);
    for (const [{ name, user, unread }, index] of cases.map((entry, index) => [entry, index] as const)) {
      const isUser = user !== undefined;
      const selector = '#items>[data-key="' + (isUser ? 'u' + (2 * index) : 't' + (2 * index + 1) + '.0') + '"]';
      const row = web.locator(selector), clipped = name !== 'exact', lines = unread ? 6 : 3;
      await row.waitFor({ timeout: 5000 });
      const body = row.locator(isUser ? ':scope>.t' : ':scope>.msg'), more = row.getByRole('button', { name: 'show more', exact: true });
      if (clipped) await more.waitFor({ timeout: 5000 });
      const box = await body.evaluate(el => {
        const { top, bottom, height, left } = el.getBoundingClientRect();
        const style = getComputedStyle(el), walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), rects: DOMRect[] = [];
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          const range = document.createRange(); range.selectNodeContents(text); rects.push(...range.getClientRects());
        }
        const image = el.querySelector('img')?.getBoundingClientRect();
        const control = el.parentElement?.querySelector('.ko-inbox-more')?.getBoundingClientRect(), code = el.querySelector('pre');
        return { height, top, bottom, left, line: parseFloat(style.lineHeight), mask: style.maskImage,
          endsAtLine: rects.some(rect => Math.abs(rect.bottom - bottom) <= .1),
          crossesLine: rects.some(rect => rect.top < bottom - .1 && rect.bottom > bottom + .1),
          imageBottom: image?.bottom, control, horizontal: code && getComputedStyle(code).overflowX };
      });
      equal(box.mask, 'none', name + ' does not use a mask');
      equal(await more.count(), clipped ? 1 : 0, name + ' only offers show more if clipped');
      if (name === 'tall') {
        near(box.height, lines * box.line, .5, 'The first image falls back to the full budget');
        require((box.imageBottom ?? 0) > box.bottom, 'The first image is taller than the budget');
        continue;
      }
      if (clipped) {
        require(box.height <= lines * box.line + .1 && box.endsAtLine && !box.crossesLine, name + ' stops at a whole line: ' + JSON.stringify(box));
        const control = requireValue(box.control);
        near(control.top, box.bottom, .5, name + ' places the control directly under the text');
        near(control.left, box.left, .5, name + ' aligns the control with the text');
      } else near(box.height, lines * box.line, .5, 'Exactly three lines keep their natural height');
      if (name === 'code') equal(box.horizontal, 'hidden', 'A clipped code block does not scroll sideways');
      await row.scrollIntoViewIfNeeded();
      for (const theme of ['light', 'dark'] as const) {
        await context.setTheme(theme);
        await context.pageSnapshot(name + '-' + theme, context.fixture, selector, { top: 4, bottom: 4, left: 16, right: 4 });
      }
    }
    return;
  }
  const capture = (name: string) => captureThemes(context, name);
  const a = '#items>[data-key="reply:aaaaaaaa"]';
  const firstExtra = '#items>[data-key="reply:00000001"]';
  const c = '#items>[data-key="reply:cccccccc"]';
  const more = web.locator('#items>[data-key="t7.0"] .ko-inbox-more');
  await context.until(web, "document.querySelectorAll('#items [data-key^=title]').length===4");
  await context.until(web, "document.querySelector('.ko-inbox-more:not([hidden])')!==null");
  equal(await js(web, "(document.querySelector('#scroll').scrollTop===0 && document.querySelector('#dock').parentElement.id==='transcript')"), true,
    'Inbox opens at the top with the composer in flow');
  equal(await js(web, "Boolean(document.querySelector('#items .ko-unread,.koa-chip-latest'))"), false, 'Inbox has no unread divider or Latest');
  equal(await web.locator('.koa-chip-work,.koa-dock-edge[data-on]').count(), 0, 'Inbox shows no working indicator');
  const aligned = await web.evaluate(() => {
    const get = (selector: string) => {
      const target = document.querySelector(selector);
      if (!target) throw Error(`Missing Inbox alignment target: ${selector}`);
      return target;
    };
    const box = (selector: string) => get(selector).getBoundingClientRect();
    const row = (key: string) => `#items > [data-key="${key}"]`;
    const release = row('title:bbbbbbbb'), user = row('u5'), post = row('t6.0'), list = row('t7.0');
    const reply = row('reply:bbbbbbbb'), sidebar = row('title:aaaaaaaa');
    const field = box('#dock .cm-line'), footer = box('#dock .koa-cwd');
    const widget = '#topics > .ko-topics', inbox = box(`${widget} .ko-topic-all`), header = box(`${widget} .ko-topic-date`);
    const boxDate = get(`${widget} .ko-topic-date`), archived = get(`${widget} .ko-topic-label`);
    const stamp = box(`${post} > .message-time`), firstLine = box(`${post} .msg p`);
    const dot = getComputedStyle(get(post), '::before'), bullet = getComputedStyle(get(`${list} li`));
    const centre = (rect: DOMRect) => rect.top + rect.height / 2;
    const startText = (selector: string) => {
      const range = document.createRange(); range.selectNodeContents(get(selector)); return range.getBoundingClientRect().left;
    };
    const olderClock = document.createRange();
    olderClock.selectNodeContents(get(`${row('u0')} > .message-time .ko-time`));
    return {
      left: [box(`${release} .ko-thread-name`).left, box(`${user} .t`).left, firstLine.left, box(`${list} .ko-inbox-more`).left,
        box(`${reply} .ko-reply-rest`).left].map(x => x - field.left),
      bands: [box('#dock').left, box(release).left - parseFloat(getComputedStyle(get('#transcript')).paddingLeft), box(user).left, box(`${reply} .ko-reply`).left],
      timeEdges: [box(`${user} > .message-time`).right, stamp.right,
        ...[...olderClock.getClientRects()].map(rect => rect.right)].map(x => x - footer.right),
      wrap: [box(`${post} .msg`).right, box(`${list} .msg`).right, box(`${user} .t`).right].map(x => stamp.left - x),
      dot: [parseFloat(dot.width), -parseFloat(dot.left) - parseFloat(dot.width) / 2, box(post).top + parseFloat(dot.top) + parseFloat(dot.width) / 2 - centre(firstLine)],
      bullet: [bullet.display, bullet.listStyleType],
      gaps: [box(user).top - box(release).bottom, box(post).top - box(user).bottom, box(list).top - box(post).bottom,
        box(reply).top - box(list).bottom, box(sidebar).top - box(reply).bottom, box(release).top - box('#dock').bottom,
        box(`${list} .ko-inbox-more`).top - box(`${list} .msg`).bottom],
      padding: [user, `${reply} .ko-reply`].map(sel => { const style = getComputedStyle(get(sel)); return [style.paddingTop, style.paddingBottom]; }),
      widgetLeft: [startText(`${widget} .ko-topic-all .ko-topic-name`), startText(`${widget} .ko-topic-date`),
        startText(`${widget} .ko-topic-label`), startText(`${widget} .ko-topic:not(.ko-topic-all) .ko-topic-name`)],
      widgetRight: [...get(widget).querySelectorAll('.ko-topic-mark')].map(mark => mark.getBoundingClientRect().right),
      widgetRows: [...get(widget).querySelectorAll('.ko-topic:not(.ko-topic-all), .ko-topic-date')].map(mark => mark.getBoundingClientRect().height),
      widgetGaps: [header.top - (boxDate.previousElementSibling?.getBoundingClientRect().bottom ?? 0),
        archived.getBoundingClientRect().top - (archived.previousElementSibling?.getBoundingClientRect().bottom ?? 0)], centre: centre(inbox) - centre(box('#inbox-title .ko-topics-line')),
      olderMessage: olderClock.toString(),
      timeLines: [...get('#items').querySelectorAll('[data-preview] > .message-time')].map(cell => {
        const range = document.createRange(); range.selectNodeContents(cell.querySelector('.ko-time') ?? cell);
        return [...range.getClientRects()].filter(rect => rect.width > 0).length;
      }),
    };
  });
  context.log('Inbox alignment', JSON.stringify(aligned));
  for (const distance of [...aligned.left, ...aligned.bands, ...aligned.timeEdges, aligned.centre]) near(distance, 0, .6, 'The main and widget edges align');
  for (const gap of aligned.wrap) near(gap, 16, .6, 'Body text stops at the reserved time column');
  equal(JSON.stringify(aligned.dot), JSON.stringify([6, 10, 0]), 'The unread dot centres on the first line and sits in the gutter');
  require(aligned.bullet[0].includes('list-item') && aligned.bullet[1] !== 'none', 'The first reply bullet is still visible');
  for (const [at, gap] of [6, 10, 10, 10, 28, 28, 0].entries()) near(aligned.gaps[at], gap, .6, 'Thread gaps');
  equal(JSON.stringify(aligned.padding), JSON.stringify([['6px', '6px'], ['6px', '6px']]), 'Reply and user bands share padding');
  for (const left of aligned.widgetLeft) near(left, aligned.widgetLeft[0], .6, 'Widget text shares its left edge');
  for (const right of aligned.widgetRight) near(right, aligned.widgetRight[0], .6, 'Widget marks share their right edge');
  for (const height of aligned.widgetRows) near(height, 22, .6, 'Widget row height');
  for (const gap of aligned.widgetGaps) near(gap, 8, .6, 'Widget header gaps');
  require(/^Yesterday \d\d:\d\d$/.test(aligned.olderMessage), 'The older message shows its day and time');
  require(aligned.timeLines.every(lines => lines === 1), 'Each time cell fits on one line');
  context.captured.add('alignment');
  await capture('wide');

  await more.click();
  await context.until(web, "document.querySelector('#items .ko-inbox-expanded')!==null");
  equal(await js(web, "inboxRequests.some(([name])=>name==='seen')"), false, 'Opening more does not mark a post read');
  await capture('more');
  await web.locator('#items>[data-key="t7.0"] .ko-option').first().click({ timeout: 5000 });
  const releaseReply = web.locator('#items>[data-key="reply:bbbbbbbb"] .cm-content');
  require((await releaseReply.textContent())?.includes('Include the checks in the notes?'), 'An option below the cut works after more');
  await releaseReply.fill('');

  await web.locator(c + ' .ko-reply').click();
  await web.locator(c + ' .cm-content').fill('Review the other test, too.');
  await capture('focused');
  const option = web.locator('#items>[data-key="t3.0"] .ko-option').first();
  await option.click();
  await context.until(web, `document.querySelector('${c} .cm-content')?.textContent.includes('Yes')`);
  equal(await js(web, "inboxRequests.some(([name])=>name==='prompt')"), false, 'An option fills the field without sending');
  await capture('options');

  await push("push({...topicsState,queue:{steering:[],followUp:[{id:'queued',topic:'aaaaaaaa',text:'Also check the floating sidebar.',attachments:[]}]}})");
  await context.until(web, "document.querySelector('#items .waiting')?.textContent.includes('Also check')");
  await web.locator(a + ' .ko-reply').click();
  await web.locator(a + ' .cm-content').fill('Here is how it looks.');
  await js(web, `(()=>{const dataTransfer=new DataTransfer();for(const name of ['drag.mov','notes.txt'])dataTransfer.items.add(new File(['x'],name));
    document.querySelector('${a} .cm-content').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer}));return true})()`);
  await context.until(web, `document.querySelector('${a} .chips')?.textContent.includes('notes.txt')&&!document.querySelector('${a} .koa-chip-uploading')`);
  const waiting = await web.evaluate(() => {
    const row = document.querySelector('#items .waiting'), stamp = row?.querySelector('.message-time'), before = row?.previousElementSibling;
    const after = row?.nextElementSibling, user = document.querySelector('#items>[data-key="u8"]>.message-time');
    if (!row || !stamp || !before || !after || !user) throw Error('Missing waiting alignment target');
    return [stamp.getBoundingClientRect().right - user.getBoundingClientRect().right,
      row.getBoundingClientRect().top - before.getBoundingClientRect().bottom,
      after.getBoundingClientRect().top - row.getBoundingClientRect().bottom];
  });
  waiting.forEach((value, index) => near(value, index ? 10 : 0, .6, 'The waiting row shares the time column and row gaps'));
  await capture('queued');
  await push("push({...topicsState,queue:{steering:[],followUp:[]}})");
  await web.setViewportSize({ width: 1080, height: 620 });
  await js(web, "(()=>{const s=document.querySelector('#scroll');s.scrollTop=180;s.dispatchEvent(new Event('scroll'));return true})()");
  await context.until(web, `(()=>{const title=document.querySelector('#items .ko-topic-stuck .ko-topic-group');
    return title?.querySelector('.ko-thread-name')?.textContent==='Release 0.32'&&getComputedStyle(title,'::after').opacity==='1'})()`);
  await capture('sticky');

  await web.setViewportSize({ width: 420, height: 640 });
  await js(web, "(()=>{const s=document.querySelector('#scroll');s.scrollTop=0;s.dispatchEvent(new Event('scroll'));return true})()");
  await context.until(web, `document.querySelector('#scroll').scrollTop===0
    &&!document.querySelector('#items>.ko-topic-stuck')&&!!document.querySelector('#inbox-title .ko-inbox-marks')
    &&document.querySelector('#inbox-title .ko-header-agent')?.textContent==='@'+(topicsState.name||'koa')`);
  await capture('narrow');
  await js(web, "(()=>{const s=document.querySelector('#scroll');s.scrollTop=200;s.dispatchEvent(new Event('scroll'));return true})()");
  await context.until(web, "document.querySelector('#items .ko-topic-stuck .ko-thread-name')?.textContent==='Release 0.32'");
  await capture('narrow-reading');
  await web.locator('#items>.ko-topic-stuck .ko-inbox-chevron button').click();
  const date = web.locator('#topics .ko-popup .ko-topic-date').first();
  await date.hover();
  await capture('popup');
  await date.getByRole('button', { name: 'archive all' }).click();
  equal(await js(web, "inboxRequests.filter(([name])=>name==='topicsArchive').map(([,body])=>body.topic).join()"), 'dddddddd');
  await web.keyboard.press('Escape');

  await web.setViewportSize({ width: 1080, height: 580 });
  await push(`const extra=Array.from({length:140},(_,at)=>({id:(at+1).toString(16).padStart(8,'0'),name:'Extra topic '+(at+1),colour:at%6,archived:false,at:1700000000000-at}));
    push({...topicsState,topics:[...topicsState.topics,...extra],dialogs:[],turn:undefined});
    for(const [at,topic] of extra.entries())push({type:'item',item:{kind:'user',topic:topic.id,seq:20+at,at:topic.at,revision:0,final:true,text:'Check the next context.',images:[],attachments:[]}})`);
  await context.until(web, "document.querySelector('#scroll').scrollHeight>4000");
  require(await js(web, "document.querySelectorAll('#items>[data-key^=title]').length<50"), 'Inbox mounts a window of the thread list');
  await capture('long');
  await js(web, "(window.koaFocused=true,window.dispatchEvent(new Event('focus')),document.querySelector('#scroll').scrollTop=1200)");
  await web.locator(firstExtra + ' .ko-reply').click({ timeout: 5000 });
  const field = web.locator(firstExtra + ' .cm-content');
  await field.fill('Account for the new flag');
  await push("push({type:'item',item:{kind:'assistant',seq:160,revision:0,at:1700000012000,final:true,topic:'00000001',post:{call:'arrival'},blocks:[{type:'text',text:'The flag is in the command reference.'}],stop:'stop',error:''}});push({type:'unread',epoch:'inbox',topics:[{topic:'00000001',at:1700000009999,count:1,first:160,newest:1700000012000}]})");
  await context.until(web, "document.querySelector('#items').textContent.includes('The flag is in the command reference.')");
  await web.setViewportSize({ width: 850, height: 580 });
  await context.until(web, "document.querySelector('#topics').dataset.form==='narrow'");
  equal(await field.textContent(), 'Account for the new flag', 'Resizing preserves the reply draft');
  await capture('resize');

  await push("push({...topicsState,sessionId:'empty-inbox',sessionFile:'/saved/empty.jsonl',topics:[],dialogs:[],turn:undefined});push({type:'reset',epoch:'empty-inbox',more:false,items:[]})");
  await context.until(web, "document.querySelector('#items').children.length===0");
  await capture('empty');
  return;
}
const topicClock = `const NativeDate=Date;window.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:[1700000012000]))}static now(){return 1700000012000}};`;
if (context.fixture === 'ChildWidget') {
  const initial = topicClock + `window.widgetStreams=[];const NativeSource=EventSource;window.EventSource=class extends NativeSource{constructor(url,...args){super(url,...args);const stream={view:JSON.parse(new URL(url,location.href).searchParams.get('a'))[0],states:0};widgetStreams.push(stream);this.addEventListener('message',event=>{if(JSON.parse(event.data).type==='state')stream.states++})}};`;
  // Headless WebKit also sends a primary click after Control-click. Do not follow the row after the menu.
  const menus = `window.widgetMenus=[];document.addEventListener('click',event=>{if(event.ctrlKey&&event.target.closest('.ko-topics'))event.stopPropagation()},true);window.ko={...window.ko,contextMenu(event,items){widgetMenus.push({target:event.target.textContent,control:event.ctrlKey,trusted:event.isTrusted,prevented:event.defaultPrevented,selection:getSelection().toString(),items});return Promise.resolve(null)}};`;
  const web = await context.start(browser, 'topics', 'ChildWidget', context.replayRoot(), { width: 1080, height: 600 }, [initial + `history.replaceState({scroll:{positions:[]},topics:[[${JSON.stringify(session)},{type:'topic',topic:${JSON.stringify(A)}}]]},'');` + menus]);
  const capture = async (name: string) => { for (const theme of ['light', 'dark'] as const) { await context.setTheme(theme); await context.pageSnapshot(name + '-' + theme, 'testKoaChildWidget()'); } };
  const select = (name: string) => web.locator('#topics .ko-topic-kid-name', { hasText: name }).click();
  const selected = (name: string) => context.until(web, `document.querySelector('#topics .ko-topic-kid[aria-current=true]')?.textContent.startsWith(${JSON.stringify(name)})`);
  await context.until(web, "document.querySelectorAll('#topics>.ko-topics .ko-topic-kid').length===3");
  if (!context.selection || context.selection.has('menu-selection')) {
    const topic = web.locator('#topics>.ko-topics .ko-topic-current .ko-topic-name');
    const child = (name: string) => web.locator('#topics>.ko-topics .ko-topic-kid-name', { hasText: name });
    const selections = [], opened = [];
    const clicks: NonNullable<Parameters<Locator['click']>[0]>[] = [{ button: 'right' }];
    if (process.platform === 'darwin') clicks.push({ modifiers: ['Control'] });
    for (const [label, name, menu] of [
      ['topic', topic, { id: 'archive', title: 'Archive Topic' }],
      ['subagent', child('@planner'), { id: 'close', title: 'Close' }],
      ['job', child('make e2e'), { id: 'close', title: 'Close' }],
    ] as const) {
      for (const click of clicks) {
        await name.click({ ...click, position: { x: 8, y: 8 } });
        selections.push([label, click, await js(web, 'getSelection().toString()')]);
        opened.push({ target: await name.textContent(), control: !!click.modifiers, trusted: true, prevented: true, selection: '', items: [menu] });
      }
    }
    equal(selections.filter(([, , text]) => text), [], 'Widget menu clicks do not select text');
    equal(await js(web, 'widgetMenus'), opened, 'Widget menu clicks open the usual menus');
    await topic.dblclick({ position: { x: 8, y: 8 } });
    const rename = web.getByRole('textbox', { name: 'Topic name' });
    await rename.evaluate(input => input.ownerDocument.addEventListener('contextmenu', event => {
      input.dataset.menu = JSON.stringify([event.target === input, event.isTrusted, event.defaultPrevented]);
    }, { once: true }));
    await rename.click({ button: 'right', position: { x: 8, y: 8 } });
    equal(await rename.getAttribute('data-menu'), '[true,true,false]', 'The rename field retains its ordinary context menu');
    await rename.dblclick({ position: { x: 8, y: 8 } });
    equal(await rename.evaluate((input: HTMLInputElement) => input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)), 'Stop', 'The rename field can select text');
    await rename.press('Escape');
    const message = web.locator('#items .user .ko-prose p', { hasText: 'Make the server refuse to stop' });
    await message.dblclick({ position: { x: 8, y: 8 }, timeout: 5000 });
    equal(await js(web, 'getSelection().toString()'), 'Make', 'The transcript can select text');
    await message.click({ position: { x: 8, y: 8 } });
    context.captured.add('menu-selection');
  }
  const childGeometry = await web.locator('#topics>.ko-topics').evaluate(list =>
    [...list.querySelectorAll('.ko-topic-kid-name')].map(name => [
      name.textContent, name.getBoundingClientRect().left - list.getBoundingClientRect().left,
      name.parentElement?.getBoundingClientRect().height,
    ]));
  equal(JSON.stringify(childGeometry), JSON.stringify([['@planner', 24, 22], ['@explore-router', 36, 22], ['make e2e', 24, 22]]), 'Child rows indent from the name edge by depth');
  const band = await web.locator('#topics>.ko-topics .ko-topic-current, #topics>.ko-topics .ko-topic-kids .ko-topic-kid').evaluateAll(rows =>
    rows.map(row => { const paint = getComputedStyle(row, '::before'); return [paint.left, paint.backgroundSize.split(',')[0]]; }));
  equal(band.every(([left, stripe]) => left === '4px' && stripe === '2px 100%'), true, 'Shown topic and child bars share the same 8 px hang');
  await advanceReplay(web);
  await context.until(web, `document.querySelector('#topics .ko-topic[data-topic-colour="1"] .ko-count')?.textContent==='3'`);
  for (const [selector, weight] of [['.ko-count', '600'], ['time', '400']]) {
    const weights = await web.locator('#topics>.ko-topics .ko-topic-mark ' + selector).evaluateAll(marks =>
      [...new Set(marks.map(mark => getComputedStyle(mark).fontWeight))]);
    equal(weights, [weight], 'Widget mark weight for ' + selector);
  }
  await capture('root');
  await js(web, `(()=>{
    const nodes=()=>[...document.querySelectorAll('#topics>.ko-topics .ko-topic,#topics>.ko-topics .ko-topic-kid')];
    const first=nodes(), boxes=rows=>JSON.stringify(rows.map(row=>{const r=row.getBoundingClientRect();return [r.x,r.y,r.width,r.height]}));
    const baseline=boxes(first);window.widgetFrames=[];
    function check(){const rows=nodes();if(rows.length!==first.length||rows.some((row,index)=>row!==first[index])||boxes(rows)!==baseline)window.widgetFrames.push(boxes(rows));window.widgetFrame=requestAnimationFrame(check)}
    check();return true;
  })()`);
  await select('@planner');
  await context.until(web, "widgetStreams.length===2&&widgetStreams[0].view===null&&widgetStreams[0].states>0&&widgetStreams[1].view==='planner'&&widgetStreams[1].states===1&&document.querySelector('#items').inert"); await ready(web);
  equal(await js(web, "!!document.querySelector('#topics .ko-topic-current')&&!document.body.classList.contains('viewing')"), true, 'The child state cannot change the visible widget before its reset');
  await advanceReplay(web); await selected('@planner');
  equal(await web.getByRole('link', { name: 'Inbox', exact: true }).count(), 0, 'Child views have no Inbox link');
  await capture('agent');
  await select('@planner');
  await select('make e2e'); await selected('make e2e');
  await context.until(web, "document.querySelector('#jobv').textContent.includes('server_keeps_clients')");
  equal(await web.getByRole('link', { name: 'Inbox', exact: true }).count(), 0, 'Job views have no Inbox link');
  await capture('job');
  await web.locator('#topics .ko-topic[data-topic-colour="0"]').click();
  await context.until(web, "!!document.querySelector('#topics .ko-topic-current')&&!document.body.classList.contains('viewing')"); await ready(web);
  equal(await js(web, '(cancelAnimationFrame(window.widgetFrame),JSON.stringify(window.widgetFrames))'), '[]', 'Every paint preserves every widget row and rectangle');
  context.captured.add('geometry');
  await select('@planner'); await selected('@planner');
  await web.setViewportSize({ width: 460, height: 580 });
  await context.until(web, "!!document.querySelector('#path-topics>button span.ko-count')");
  equal(await js(web, "(()=>{const path=document.querySelector('#path>.ko-path-row').getBoundingClientRect(),marks=document.querySelector('#path-topics>button').getBoundingClientRect();return path.top===marks.top&&path.height===marks.height&&path.right===marks.left&&marks.right===innerWidth})()"), true, 'The path and topic marks share one row without overlap');
  await capture('narrow');
  await web.locator('#path-topics>button').click(); await selected('@planner'); await capture('narrow-open');
  return;
}
if (context.fixture === 'ArchivedTopics') {
  const revealClock = `(()=>{
    const set = window.setTimeout, clear = window.clearTimeout, pending = new Map();
    let next = -1, now = 0;
    window.setTimeout = (fn, delay, ...args) => {
      if (delay !== 600) return set(fn, delay, ...args);
      const id = next--; pending.set(id, {at: now + delay, run: () => fn(...args)}); return id;
    };
    window.clearTimeout = id => { if (!pending.delete(id)) clear(id); };
    window.pendingArchiveReveals = () => pending.size;
    window.tickArchiveReveal = duration => {
      now += duration;
      for (const [id, timer] of pending) if (timer.at <= now) { pending.delete(id); timer.run(); }
    };
  })();`;
  const web = await context.start(browser, 'topics-widget', 'archived', context.replayRoot(), { width: 1080, height: 800 }, [topicClock, revealClock, visualApp()]);
  const wide = web.locator('#topics > .ko-topics'), popup = web.locator('#topics .ko-popup .ko-topics');
  const control = (list: typeof wide, name: string) => list.getByRole('button', { name, exact: true });
  const key = (key: string) => wide.dispatchEvent('keydown', { key, bubbles: true });
  const mark = async (text: string) => {
    await context.until(web, `document.getElementById(document.querySelector('#topics > .ko-topics')?.getAttribute('aria-activedescendant'))?.textContent.startsWith(${JSON.stringify(text)})`);
  };
  const capture = (name: string) => captureThemes(context, name);
  const alignment = async (list: typeof wide, label: string) => {
    const geometry = await list.evaluate(node => {
      const start = node.getBoundingClientRect().left;
      return ['.ko-topic-all .ko-topic-name', '.ko-topic-label', '.ko-topic-archived .ko-topic-name', '.ko-topic-archive-control'].map(selector => {
        const element = node.querySelector(selector), text = element?.firstChild;
        if (!element || !text) throw Error(`Missing text: ${selector}`);
        const range = document.createRange(); range.selectNodeContents(text);
        return [range.getBoundingClientRect().left - start, element.closest('.ko-topic')?.getBoundingClientRect().height ?? element.getBoundingClientRect().height];
      });
    });
    equal(JSON.stringify(geometry), JSON.stringify([[12, 26], [12, 26], [12, 22], [12, 22]]), `${label} headings and rows share a left edge`);
  };
  await context.until(web, "document.querySelectorAll('#topics > .ko-topics .ko-topic-archived').length===6");
  equal(await wide.locator('.ko-topic-archive-control').count(), 0);
  await capture('six');
  await advanceReplay(web);
  await control(wide, 'show 3 more').waitFor();
  await alignment(wide, 'sidebar');
  await capture('folded');
  await web.locator('#prompt .cm-content').focus();
  await web.keyboard.press('Control+Shift+Tab');
  await context.until(web, "document.querySelector('#topics .ko-topic-current .ko-topic-name')?.textContent==='New topic'&&!document.querySelector('#presentation')");
  await wide.locator('.ko-topic-all').click();
  await context.until(web, "!!document.querySelector('#topics .ko-topic-all.ko-topic-current')&&!document.querySelector('#presentation')");
  await web.mouse.move(8, 8);
  await wide.focus();
  await key('End'); await mark('show 3 more');
  await key('ArrowUp'); await mark('Window titles');
  await key('ArrowDown'); await mark('show 3 more');
  await key('Enter'); await mark('Build notes');
  await control(wide, 'show less').waitFor();
  await capture('open');
  await web.setViewportSize({ width: 520, height: 800 });
  const line = web.locator(topicPopupButton);
  await line.click(); await control(popup, 'show less').waitFor();
  await web.keyboard.press('Escape'); await popup.waitFor({ state: 'detached' });
  await line.click(); await control(popup, 'show less').waitFor();
  await web.setViewportSize({ width: 1080, height: 800 });
  await popup.waitFor({ state: 'detached' });
  await control(wide, 'show less').waitFor();
  await key('End'); await mark('show less');
  await key(' '); await mark('show 3 more');
  await wide.dispatchEvent('focusout', { relatedTarget: null });
  await web.locator('#prompt .cm-content').focus();
  await js(web, `(window.koaPick(${JSON.stringify(oldReleaseRecord)}),true)`);
  await wide.locator('.ko-topic-current.ko-topic-archived', { hasText: 'Old release' }).waitFor();
  await control(wide, 'show 2 more').waitFor();
  equal(await wide.locator('.ko-topic-archive-control.ko-topic-marked').count(), 0);
  equal(await wide.getByText('Build notes', { exact: true }).count(), 0);
  await capture('exception');
  await web.setViewportSize({ width: 520, height: 800 });
  await line.click(); await control(popup, 'show 2 more').waitFor();
  await alignment(popup, 'popup');
  await capture('narrow-popup');
  await web.setViewportSize({ width: 520, height: 200 });
  await popup.waitFor({ state: 'detached' });
  await line.click(); await control(popup, 'show 2 more').waitFor();
  const insets = () => popup.evaluate(list => {
    const surface = list.closest('.ko-popup');
    if (!surface) throw Error('Missing topics popup');
    const a = surface.getBoundingClientRect(), b = list.getBoundingClientRect();
    return [b.left - a.left, a.right - b.right, b.top - a.top, a.bottom - b.bottom];
  });
  await ready(web);
  const scrollGeometry = await popup.evaluate(list => {
    const surface = list.closest('.ko-popup');
    if (!(surface instanceof HTMLElement)) throw Error('Missing topics popup');
    return { top: surface.scrollTop, client: surface.clientHeight, scroll: surface.scrollHeight, height: innerHeight, parent: surface.parentElement?.clientHeight, style: surface.getAttribute('style') };
  });
  equal(scrollGeometry.client < scrollGeometry.scroll, true, 'Topics popup scrolls: ' + JSON.stringify(scrollGeometry));
  const start = await insets();
  equal(JSON.stringify(start.slice(0, 3)), '[13,13,9]', 'Topics start inside the top and side insets');
  await capture('narrow-scroll-top');
  await control(popup, 'show 2 more').evaluate(row => {
    const surface = row.closest('.ko-popup');
    if (surface) surface.scrollTop = surface.scrollHeight;
  });
  const end = await insets();
  equal(end[2] < start[2], true, 'The top padding scrolls away with the topics');
  equal(end[3], 9, 'The last row ends inside the bottom inset');
  await capture('narrow-scroll-end');

  await web.setViewportSize({ width: 1080, height: 800 });
  await popup.waitFor({ state: 'detached' });
  const folded = wide.getByRole('button', { name: /^show \d+ more$/ });
  await folded.waitFor();
  const tick = (duration: number) => js(web, `window.tickArchiveReveal(${duration})`);
  const source = wide.locator('.ko-topic[draggable=true]').first();
  const startDrag = async () => {
    const dataTransfer = await web.evaluateHandle(() => new DataTransfer());
    await source.dispatchEvent('dragstart', { dataTransfer });
    await wide.locator('.ko-topic-archive-control').dispatchEvent('dragover', { dataTransfer });
    await dataTransfer.dispose();
    equal(await js(web, 'window.pendingArchiveReveals()'), 1, 'Drag over schedules one reveal');
  };
  await startDrag();
  await tick(599);
  equal(await folded.count(), 1, 'The control does not open before 600 ms');
  await tick(1);
  await control(wide, 'show less').waitFor();
  await source.dispatchEvent('dragend');
  await control(wide, 'show less').click();
  await startDrag();
  await advanceReplay(web);
  await wide.locator('.ko-topic-archive-control').waitFor({ state: 'detached' });
  equal(await js(web, 'window.pendingArchiveReveals()'), 0, 'Removing the control cancels the reveal');
  await tick(600);
  await advanceReplay(web);
  await folded.waitFor({ timeout: 5000 });
  await source.dispatchEvent('dragend');
  context.captured.add('drag-reveal');
  return;
}
if (context.fixture === 'ProvisionalTopic') {
  const web = await context.start(browser, 'topics-widget', 'drag', context.replayRoot(), { width: 1080, height: 800 }, [topicClock, interceptTopicState]);
  const wide = web.locator('#topics > .ko-topics'), popup = web.locator('#topics .ko-popup .ko-topics');
  const current = '.ko-topic-current:not(.ko-topic-all)';
  const rects = (list: typeof wide) => list.locator('.ko-topic').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().toJSON()));
  let topic: string | undefined;
  await web.route('**/prompt', async route => {
    topic = route.request().postDataJSON()[0].topic;
    await route.fulfill({ json: { disposition: 'queued' } });
  });
  const link = web.getByRole('link', { name: 'Inbox', exact: true });
  await wide.locator('.ko-topic-all.ko-topic-current').waitFor();
  equal(await link.count(), 0, 'The empty wide view has no title or Inbox link');
  await js(web, "window.composer.setText('Check the new release notes.')");
  await web.locator('#prompt .cm-content').press('Enter');
  const neutral = wide.locator(current + '[data-topic-colour="new"]');
  await neutral.waitFor();
  equal(await wide.locator('.ko-topic').nth(1).locator('.ko-topic-name').textContent(), 'New topic');
  equal(await neutral.getAttribute('draggable'), 'false');
  equal(await neutral.locator('.ko-topic-act').count(), 0);
  await neutral.locator('.ko-topic-name').dispatchEvent('dblclick');
  equal(await neutral.locator('input').count(), 0);
  await ready(web);
  const wideBefore = await rects(wide);
  await link.waitFor({ timeout: 5000 });
  equal(await web.locator('#topics>.ko-topic-title .ko-topics-line-name').textContent(), 'New topic');
  await captureThemes(context, 'wide');

  await web.setViewportSize({ width: 520, height: 800 });
  await link.waitFor({ timeout: 5000 });
  equal(await web.locator('#topics .ko-topics-line-open .ko-topics-line-name').textContent(), 'New topic');
  await web.locator(topicPopupButton).click();
  await popup.locator(current + '[data-topic-colour="new"]').waitFor();
  equal(await popup.locator('.ko-topic').nth(1).getAttribute('data-topic-colour'), 'new');
  await ready(web);
  const popupBefore = await rects(popup);
  const provisional = await popup.locator(current).elementHandle();
  await captureThemes(context, 'popup');

  await js(web, `topicsSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...topicsState,topics:[...topicsState.topics,
    {id:${JSON.stringify(requireValue(topic))},colour:5,archived:false,at:Date.now()+1}]})}))`);
  await popup.locator(current + '[data-topic-colour="5"]').waitFor();
  equal(await provisional.getAttribute('data-topic-colour'), '5', 'the popup keeps the same row');
  equal(await popup.locator(current).getAttribute('draggable'), 'true');
  equal(await rects(popup), popupBefore, 'the popup keeps every row rect');
  await web.setViewportSize({ width: 1080, height: 800 });
  await wide.locator(current + '[data-topic-colour="5"]').waitFor();
  await ready(web);
  equal(await rects(wide), wideBefore, 'the widget keeps every row rect');
  context.captured.add('geometry');
  return;
}
if (['InboxBreadcrumb', 'TranscriptArchive', 'TranscriptArchiveTouch', 'TopicChevrons'].includes(context.fixture)) {
  const initial = topicClock + interceptTopicState +
    "history.replaceState({scroll:{positions:[]},topics:[['widget-session',{type:'topic',topic:'aaaaaaaa'}]]},'');" +
    (context.fixture === 'TranscriptArchive' ? `window.archiveRequests=[]; const originalFetch=window.fetch;
      window.fetch=(url,options)=>new URL(url,location.href).pathname==='/@rpc/koa-api/topicsArchive'
        ? (archiveRequests.push(JSON.parse(options.body)[0]),Promise.resolve(Response.json({}))) : originalFetch(url,options);` : '');
  const web = await context.start(browser, 'topics-widget', 'drag', context.replayRoot(), { width: 1080, height: 800 }, [initial], context.fixture === 'TranscriptArchiveTouch');
  const link = web.getByRole('link', { name: 'Inbox', exact: true }), arrow = link.locator('.ko-topic-back');
  const topic = web.locator('#topics>.ko-topic-title .ko-topics-line-name'), agent = link.locator('.ko-header-agent');
  if (context.fixture === 'TopicChevrons') {
    const header = web.locator('#topics>.ko-topics-line');
    await header.waitFor();
    equal(await header.locator('.ko-topics-line-open .ko-topic-chevron').count(), 0, 'Wide title has no popup chevron');
    await web.setViewportSize({ width: 520, height: 800 });
    await context.until(web, "document.querySelector('#topics').dataset.form==='narrow'");
    const popup = header.locator('button.ko-topics-line-open').first(), agentPopup = web.locator('#inbox-title .ko-inbox-chevron button');
    const backingInk = await glyphInk(web, '#topics .ko-topic-inbox .ko-topic-back');
    const measure = async (opener: Locator, selector: string, label: string, rotation: string, leftSlot: boolean) => {
      const icon = opener.locator('.ko-topic-chevron');
      equal(await icon.evaluate(node => getComputedStyle(node, '::before').content), '"‹"', 'Every chevron uses the back glyph');
      equal(await icon.evaluate(node => getComputedStyle(node, '::before').rotate), rotation, 'The control points in the expected direction');
      equal(await icon.getAttribute('aria-hidden'), 'true');
      const ink = await glyphInk(web, selector);
      const text = requireValue(await web.locator(label).boundingBox());
      near(ink.centreY, backingInk.centreY, .5, 'The ink shares the back chevron’s vertical centre');
      if (leftSlot) {
        near(text.x - ink.centreX, 8.25, .5, 'The left-slot ink centre stays left of the text');
        require(ink.left >= 6, 'The left-slot ink clears the pane edge');
      } else near(ink.left - text.x - text.width, 6, .5, 'The name chevron leaves a word gap');
      return ink;
    };
    const backIcon = link.locator('.ko-topic-chevron');
    equal(await backIcon.count(), 1, 'The topic back uses the shared chevron');
    equal(await backIcon.evaluate(node => getComputedStyle(node, '::before').content), '"‹"', 'The topic back supplies the reference glyph');
    require(backingInk.left >= 6, 'The back ink clears the pane edge');
    const sameCentre = (before: typeof backingInk, after: typeof backingInk) => {
      near(after.centreX, before.centreX, .5, 'Opening keeps the horizontal ink centre');
      near(after.centreY, before.centreY, .5, 'Opening keeps the vertical ink centre');
    };
    const nameInk = () => measure(popup, '#topics .ko-topics-line-open .ko-topic-chevron', '#topics .ko-topics-line-open .ko-topics-line-name', '-90deg', false);
    const nameClosed = await nameInk();
    await captureThemes(context, 'topic');
    await popup.hover();
    await captureThemes(context, 'hover');
    await popup.click();
    await context.until(web, "!!document.querySelector('#topics .ko-popup')");
    equal(await popup.getAttribute('aria-expanded'), 'true');
    sameCentre(nameClosed, await nameInk());
    await web.keyboard.press('Escape');
    await link.click();
    await agentPopup.waitFor();
    equal(await agentPopup.getAttribute('aria-label'), 'Topics');
    equal(await web.locator('#inbox-title .ko-header-agent .ko-topic-chevron').count(), 0);
    await captureThemes(context, 'agent');
    const inboxInk = async (opener: Locator, scope: string, label: string) => {
      await web.mouse.move(500, 300);
      const closed = await measure(opener, scope + ' .ko-inbox-chevron .ko-topic-chevron', label, '180deg', true);
      const colour = () => opener.locator('.ko-topic-chevron').evaluate(node => getComputedStyle(node).color);
      const faint = await colour();
      await opener.hover();
      require(await colour() !== faint, 'Hover uses text colour instead of faint ink');
      await opener.click();
      await context.until(web, "!!document.querySelector('#topics .ko-popup')");
      await web.mouse.move(500, 300);
      sameCentre(closed, await measure(opener, scope + ' .ko-inbox-chevron .ko-topic-chevron', label, '-90deg', true));
      require(await colour() !== faint, 'An open chevron keeps text colour away from the pointer');
      await web.keyboard.press('Escape');
    };
    await inboxInk(agentPopup, '#inbox-title', '#inbox-title .ko-header-agent');
    await web.setViewportSize({ width: 520, height: 360 });
    await web.locator('#scroll').evaluate(node => {
      const title = document.querySelector('#items .ko-topic-title-row');
      if (!title) throw Error('Missing first thread title');
      node.scrollTop += title.getBoundingClientRect().top + 10; node.dispatchEvent(new Event('scroll'));
    });
    const stuck = web.locator('#items>.ko-topic-stuck .ko-inbox-chevron button');
    await stuck.waitFor();
    equal(await stuck.getAttribute('aria-label'), 'Topics');
    equal(await web.locator('#items>.ko-topic-stuck .ko-thread-name .ko-topic-chevron').count(), 0);
    await captureThemes(context, 'thread');
    await inboxInk(stuck, '#items>.ko-topic-stuck', '#items>.ko-topic-stuck .ko-thread-name');
    await web.setViewportSize({ width: 450, height: 800 });
    await web.mouse.move(449, 799);
    await web.locator('#scroll').evaluate(node => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
    const longTitle = 'Stop the server on exit after the final connected client has left';
    await js(web, `topicsSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...topicsState,
      topics:topicsState.topics.map(row=>row.id==='aaaaaaaa'?{...row,name:${JSON.stringify(longTitle)}}:row)})}))`);
    await context.until(web, `document.querySelector('#items .ko-thread-name')?.textContent===${JSON.stringify(longTitle)}`);
    await ready(web);
    equal(await agentPopup.getAttribute('aria-label'), 'Topics');
    const firstName = web.locator('#items .ko-thread-name').first();
    require(await firstName.evaluate(node => node.scrollWidth > node.clientWidth), 'The long thread title needs an ellipsis');
    await captureThemes(context, 'truncated');
    context.captured.add('geometry');
    return;
  }
  if (context.fixture === 'TranscriptArchiveTouch') {
    const action = web.locator('#topics>.ko-topic-title .ko-title-act');
    await action.waitFor();
    equal(await js(web, "matchMedia('(hover: none)').matches"), true, 'Touch has no hover');
    equal(await action.evaluate(node => getComputedStyle(node).opacity), '1', 'Touch shows the archive action without hover');
    context.captured.add('control');
    return;
  }
  if (context.fixture === 'TranscriptArchive') {
    const header = web.locator('#topics>.ko-topic-title');
    await header.waitFor();
    const action = header.locator('button.ko-topic-act');
    if (!context.selection || context.selection.has('activity')) {
      const widget = web.locator('#topics .ko-topic[data-topic-colour="0"]:not(.ko-topic-all)');
      const thread = web.locator('#items>[data-key="title:aaaaaaaa"] .ko-topic-group');
      for (const [status, mark] of [['working', 'works'], ['blocked', 'waits']]) {
        await js(web, `topicsSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...topicsState,children:[{
          id:'busy-child',view:'00000000-0000-7000-8000-000000000022',kind:'agent',name:'Busy',topic:'aaaaaaaa',state:'${status}'}]})}))`);
        await web.locator('#topics .ko-kid-' + mark).first().waitFor();
        await topic.hover();
        equal(await action.evaluate(node => getComputedStyle(node).visibility), 'visible', status + ': topic header Archive is available');
        await action.click();
        await widget.hover();
        await widget.getByRole('button', { name: /^Archive / }).click();
        await link.click();
        await thread.hover();
        const threadAction = thread.locator('.ko-title-act');
        equal(await threadAction.evaluate(node => getComputedStyle(node).visibility), 'visible', status + ': Inbox title Archive is available');
        await threadAction.click();
        await thread.locator('.ko-thread-name').click();
        await header.waitFor();
      }
      equal(await js(web, "archiveRequests.map(({archived,topic})=>[archived,topic])"),
        Array.from({ length: 6 }, () => [true, 'aaaaaaaa']), 'Each active-topic action sends the archive request');
      context.captured.add('activity');
      if (context.selection?.size === 1) return;
      await js(web, "(archiveRequests.length=0, topicsSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...topicsState,children:[]})})))");
      await web.locator('#topics .ko-kid-waits').first().waitFor({ state: 'detached' });
      await web.mouse.move(2, 200);
    }
    equal(await action.count(), 1, 'The topic title reserves one archive action');
    const before = await topic.boundingBox(), height = (await header.boundingBox())?.height;
    equal(await action.evaluate(node => getComputedStyle(node).opacity), '0', 'Archive is hidden at rest');
    await captureThemes(context, 'wide-rest');
    await topic.hover();
    equal(await action.evaluate(node => getComputedStyle(node).opacity), '1', 'Hovering the title reveals Archive');
    equal(await topic.boundingBox(), before, 'Hover does not change the name box');
    equal((await header.boundingBox())?.height, height, 'Hover does not change the title height');
    await captureThemes(context, 'wide-hover');
    await web.mouse.move(2, 200);
    const slot = requireValue(await action.boundingBox());
    await web.mouse.click(slot.x + slot.width / 2, slot.y + slot.height / 2);
    equal(await js(web, "archiveRequests.map(({archived})=>archived)"), [true], 'A direct pointer move activates the revealed action');
    const archive = (value: boolean) => js(web, `topicsSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...topicsState,
      topics:topicsState.topics.map(row=>row.id==='aaaaaaaa'?{...row,archived:${value}}:row)})}))`);
    await archive(true);
    await context.until(web, "document.querySelector('#topics>.ko-topic-title .ko-title-act')?.textContent==='restore'");
    await topic.hover();
    await captureThemes(context, 'wide-restore');
    await action.click();
    equal(await js(web, "archiveRequests.map(({archived})=>archived)"), [true, false], 'Restore uses the same action');
    await archive(false);
    await context.until(web, "document.querySelector('#topics>.ko-topic-title .ko-title-act')?.textContent==='archive'");
    await web.setViewportSize({ width: 520, height: 800 });
    await context.until(web, "document.querySelector('#topics').dataset.form==='narrow'");
    await topic.hover();
    await captureThemes(context, 'narrow-hover');
    context.captured.add('control');
    return;
  }
  const back = web.locator('#topics .ko-topic[data-topic-colour="0"]:not(.ko-topic-all)').first();
  const update = (name: string, title: string) => js(web, `topicsSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...topicsState,
    name:${JSON.stringify(name)},topics:topicsState.topics.map(row=>row.id==='aaaaaaaa'?{...row,name:${JSON.stringify(title)}}:row)})}))`);
  const capture = (name: string) => captureThemes(context, name);
  const word = (selector: string) => web.locator(selector).evaluate(node => {
    const range = document.createRange(); range.selectNodeContents(node);
    const { x, right, y, width, height } = range.getBoundingClientRect();
    const style = getComputedStyle(node);
    return { x, right, y, width, height, size: style.fontSize, weight: style.fontWeight };
  });
  const widget = () => web.locator('#topics>.ko-topics').evaluate(list => [list, ...list.querySelectorAll('.ko-topic,.ko-topic-date,.ko-topic-label')]
    .map(node => { const { top, height } = node.getBoundingClientRect(); return [top, height]; }));
  const arrowInk = () => glyphInk(web, '#topics .ko-topic-inbox .ko-topic-back');
  const gaps = () => web.locator('#topics>.ko-topic-title').evaluate(row => {
    const rect = (selector: string) => {
      const node = row.querySelector(selector);
      if (!node) throw Error('Missing header part ' + selector);
      const range = document.createRange(); range.selectNodeContents(node);
      return { ink: range.getBoundingClientRect(), box: node.getBoundingClientRect(), padding: parseFloat(getComputedStyle(node).paddingInlineStart) };
    };
    const agent = rect('.ko-header-agent'), topic = rect('.ko-topics-line-name');
    const marks = row.querySelector('.ko-topics-line-rest'), bounds = marks?.getBoundingClientRect(), style = getComputedStyle(row);
    return { words: topic.box.left - agent.box.right, wordGap: parseFloat(style.columnGap),
      gap: bounds ? bounds.left - Math.min(topic.box.right, topic.ink.right) : 0,
      gapToken: marks?.parentElement ? parseFloat(getComputedStyle(marks.parentElement).columnGap) : 0,
      visible: !bounds || (bounds.right <= row.getBoundingClientRect().right - parseFloat(style.paddingRight) + .1 &&
        !!marks && marks.scrollWidth <= marks.clientWidth) };
  });
  const widgetBefore = await widget();
  for (const [form, width] of [['wide', 1080], ['narrow', 520]] as const) {
    await web.setViewportSize({ width, height: 800 });
    await context.until(web, `document.querySelector('#topics').dataset.form==='${form}'`);
    await update('Build review', 'Protocol');
    await context.until(web, "document.querySelector('#topics .ko-header-agent')?.textContent.endsWith('Build review')");
    equal(await agent.textContent(), '@Build review', form + ': the agent header starts with @ inside the link');
    require(!(await web.locator('#topics>.ko-topic-title').textContent())?.includes('/'), form + ': the topic header has no slash');
    const shortGap = await gaps();
    near(shortGap.words, 6, .5, form + ': a word gap separates the agent and topic');
    await update('Build review', 'Rule');
    await context.until(web, "document.querySelector('#topics .ko-topics-line-name')?.textContent==='Rule'");
    const titleSelector = '#topics>.ko-topic-title', title = web.locator(titleSelector);
    const intrinsic = await title.evaluate(node => {
      if (!(node instanceof HTMLElement)) throw Error('Missing header');
      node.style.width = 'max-content';
      const width = node.getBoundingClientRect().width;
      node.style.width = `${width + .5}px`;
      return width;
    });
    await context.measured(web, titleSelector);
    await js(web, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    equal(await title.getAttribute('data-archive-hidden'), null, form + ': Archive fits at the full header threshold');
    await title.evaluate((node, width) => { if (node instanceof HTMLElement) node.style.width = `${width - .5}px`; }, intrinsic);
    await context.measured(web, titleSelector);
    await js(web, 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    equal(await title.getAttribute('data-archive-hidden'), 'true', form + ': Archive drops just below the full header threshold');
    equal(await agent.textContent(), '@Build review', form + ': the agent stays whole at the archive threshold');
    await title.evaluate(node => { if (node instanceof HTMLElement) node.style.removeProperty('width'); });
    await update('Build review', 'Protocol');
    await context.until(web, "document.querySelector('#topics .ko-topics-line-name')?.textContent==='Protocol'");
    await ready(web);
    const topicBox = await word('#topics>.ko-topic-title .ko-header-agent'), arrowBox = await arrowInk();
    const hit = requireValue(await link.boundingBox());
    equal([hit.x, hit.y, hit.height], [0, 0, 40], form + ': the hit area starts at the pane edge and fills the unchanged title height');
    equal(await link.getAttribute('title'), 'Inbox');
    equal(await link.getAttribute('tabindex'), '-1');
    await capture(form + '-short');
    await arrow.hover();
    equal(await agent.evaluate(node => getComputedStyle(node).textDecorationLine), 'none');
    await capture(form + '-hover');
    await web.mouse.move(8, 150);
    const other = web.locator('#topics .ko-topic[data-topic-colour="2"]').first();
    if (form === 'narrow') await web.locator(topicPopupButton).click();
    await other.click();
    await context.until(web, "document.querySelector('#topics>.ko-topic-title')?.dataset.topicColour==='2'");
    const otherInk = await arrowInk();
    for (const key of ['left', 'right', 'centreX', 'centreY'] as const)
      near(otherInk[key], arrowBox[key], .5, form + ': the arrow ink stays in place in another topic');
    if (form === 'narrow') await web.locator(topicPopupButton).click();
    await back.click();
    const fullAgent = 'Build review and release verification '.repeat(5).trim();
    await update(fullAgent, 'Protocol notes for release and verification');
    await context.until(web, `(()=>{const name=document.querySelector('#topics .ko-header-agent');
      return name?.title===${JSON.stringify('@' + fullAgent)}&&name.textContent.startsWith('@')&&name.textContent.endsWith('…')})()`);
    require((await agent.textContent())?.endsWith('…'), form + ': shorten the agent at its end first');
    const sizes = await topic.evaluate(node => {
      const range = document.createRange(); range.selectNodeContents(node);
      return { ink: range.getBoundingClientRect().width, box: node.getBoundingClientRect().width };
    });
    require(sizes.ink <= sizes.box + .5, form + ': the topic still fits when the agent shortens: ' + JSON.stringify(sizes));
    const space = await gaps();
    near(space.words, space.wordGap, .5, form + ': the word gap follows the shortened agent name');
    require(space.visible && space.gap >= space.gapToken - .5, form + ': the right marks stay visible beyond the topic');
    await capture(form + '-long');
    if (form === 'narrow') {
      equal(await link.getAttribute('tabindex'), '-1');
      equal(await web.locator('#topics .ko-topics-line-open').getAttribute('tabindex'), '-1');
      await web.locator('#prompt .cm-content').press('Tab');
      await context.until(web, `document.activeElement.matches('#topics .ko-popup [role="listbox"]')`);
      await web.keyboard.press('Shift+Tab');
      await context.until(web, `document.activeElement.matches('#prompt .cm-content')&&!document.querySelector('#topics .ko-popup')`);
      await web.setViewportSize({ width: 275, height: 800 });
      await context.until(web, "document.querySelector('#topics .ko-header-agent')?.textContent==='@Buil…'");
      equal(await agent.textContent(), '@Buil…', 'At minimum width, @ is followed by four name characters');
      await web.setViewportSize({ width: 165, height: 800 });
      await context.until(web, "!!document.querySelector('.ko-topic-title[data-agent-hidden=true]')");
      equal(await agent.isVisible(), false, 'The agent drops before the topic truncates');
      require(await topic.evaluate(node => node.scrollWidth > node.clientWidth), 'At compact width the topic also truncates');
      near((await word('#topics>.ko-topic-title .ko-topics-line-name')).x, topicBox.x, .5, 'The topic occupies the text edge');
      const space = await gaps();
      require(space.visible && space.gap >= space.gapToken - .5, 'The right marks keep their width and gap when the topic truncates');
      await capture('compact');
      await web.setViewportSize({ width: 520, height: 800 });
    }
    await update('Build review', 'Protocol');
    await context.until(web, "document.querySelector('#topics .ko-header-agent')?.textContent==='@Build review'");
    await arrow.click();
    await context.until(web, "document.querySelector('#dock').dataset.selection==='all'&&!document.querySelector('#presentation')");
    equal(await link.count(), 0, 'Inbox does not link to itself');
    const inboxName = '#inbox-title .ko-header-agent';
    equal(await web.locator(inboxName).textContent(), '@Build review');
    const inboxBox = await word(inboxName);
    for (const key of ['x', 'y', 'width', 'height'] as const) near(inboxBox[key], topicBox[key], .5, form + ': the agent box stays in place');
    equal([inboxBox.size, inboxBox.weight], [topicBox.size, '600']);
    await capture(form + '-inbox');
    await update('Renamed agent', 'Protocol');
    await context.until(web, `document.querySelector(${JSON.stringify(inboxName)})?.textContent==='@Renamed agent'`);
    await update('', 'Protocol');
    await context.until(web, `document.querySelector(${JSON.stringify(inboxName)})?.textContent==='@koa'`);
    if (form === 'wide') equal(await widget(), widgetBefore, 'The topic widget stays stationary when following the Inbox link');
    else await web.locator(topicPopupButton).click();
    await back.click(); await link.waitFor({ timeout: 5000 });
    equal(await agent.textContent(), '@koa', 'The topic header uses the same unnamed fallback');
  }
  context.captured.add('geometry');
  return;
}
if (context.fixture === 'TopicsWidget') {
  const initial = topicClock + `history.replaceState({scroll:{positions:[]},topics:[['widget-session',{type:'topic',topic:'aaaaaaaa'}]]},'');`;
  const onlyMark = context.selection?.size === 1 && context.selection.has('working-mark');
  const web = await context.start(browser, 'topics-widget', onlyMark || context.selection?.has('drag-merge') || context.selection?.has('drag-move') ? 'drag' : 'widget', context.replayRoot(), { width: 1080, height: 800 }, [initial]);
  const show = async (colour: string) => { await web.locator('#topics .ko-topic[data-topic-colour="' + colour + '"]').click(); await context.until(web, '!!document.querySelector(\'#topics .ko-topic-current[data-topic-colour="' + colour + '"]\')&&!document.querySelector("#presentation")'); await ready(web); };
  const advance = () => advanceReplay(web);
  const capture = async (name: string) => { for (const theme of ['light','dark'] as const) { await context.setTheme(theme); await context.pageSnapshot(name + '-' + theme,'testKoaTopicsWidget()'); } };
  await context.until(web,"document.querySelectorAll('#topics .ko-topic').length===7&&!document.querySelector('#presentation')");
  await context.until(web,"document.querySelector('#dock').dataset.topicColour==='0'&&!document.querySelector('#presentation')");
  if (!context.selection || context.selection.has('working-mark')) {
    await context.until(web, koaWorking);
    const busy = web.locator('#topics .ko-topic[data-topic-colour="1"]');
    equal(await busy.locator('.ko-dots').count(), 0, 'The working topic has no typing dots');
    equal(await busy.locator('.ko-topic-mark time').allTextContents(), ['14:13'], 'The working topic shows its time');
    context.captured.add('working-mark');
    if (onlyMark) return;
  }
  if (context.selection?.has('drag-merge') || context.selection?.has('drag-move')) {
    for (const name of ['drag-merge', 'drag-move']) {
      if (!context.selection.has(name)) continue;
      const requests: string[] = [];
      const route = name === 'drag-merge' ? '/@rpc/koa-api/topicsMerge' : '/@rpc/koa-api/topicsTurn';
      await web.route('**' + route, async request => { requests.push(request.request().postData() ?? ''); await request.fulfill({ json: {} }); });
      await js(web,"(()=>{window.dragEvents=[];for(const type of ['pointerdown','mousedown','focusin','dragstart','pointerup','click'])document.addEventListener(type,event=>window.dragEvents.push([type,event.target.className,document.activeElement?.className]),true);window.dragStarts=0;document.querySelector('#topics').addEventListener('dragstart',()=>window.dragStarts++,{once:true});return true})()");
      await ready(web);
      const from = await web.locator('#topics .ko-topic[data-topic-colour="1"]').boundingBox();
      const into = await web.locator(name === 'drag-merge' ? '#topics .ko-topic[data-topic-colour="2"]' : '#items .user').first().boundingBox();
      require(from && into);
      await web.mouse.move(from.x + 30, from.y + from.height / 2);
      await web.mouse.down();
      await web.mouse.move(from.x + 42, from.y + from.height / 2, { steps: 4 });
      await web.mouse.move(into.x + into.width / 2, into.y + into.height / 2, { steps: 12 });
      await web.mouse.move(into.x + into.width / 2 + 2, into.y + into.height / 2, { steps: 3 });
      await web.mouse.up();
      equal(await js(web,'window.dragStarts'),1,'Real pointer input starts a topic drag: ' + JSON.stringify(await js(web,'window.dragEvents')));
      await context.until(web,"document.activeElement?.closest('#prompt')!==null");
      equal(requests.length,1,'The drop calls ' + route);
      context.captured.add(name);
    }
    return;
  }
  await advance();
  if (!context.selection || context.selection.has('stationary')) {
    const topic = '#topics .ko-topic[data-topic-colour="0"]:not(.ko-topic-all)', inbox = '#topics .ko-topic-all';
    const rows = (list: ReturnType<Page['locator']>) => list.evaluate(node => ({
      top: node.getBoundingClientRect().top,
      rows: [...node.querySelectorAll('.ko-topic,.ko-topic-date,.ko-topic-label')].map(row => {
        const label = row.querySelector('.ko-topic-name')?.textContent ?? row.firstChild?.textContent;
        const { top, height } = row.getBoundingClientRect();
        return [label, top, height];
      }),
    }));
    const middle = (selector: string) => web.locator(selector).evaluate(node => {
      const { top, height } = node.getBoundingClientRect();
      return top + height / 2;
    });
    const switchTo = async (target: string, selection: string) => {
      await web.locator(target).click();
      await web.mouse.move(8, 8);
      await context.until(web, `document.querySelector('#dock').dataset.selection===${JSON.stringify(selection)}&&!document.querySelector('#presentation')`);
      await ready(web);
    };
    for (const width of [1080, 800]) {
      const narrow = width < 960, form = narrow ? 'narrow' : 'wide', line = web.locator(topicPopupButton);
      const list = web.locator(narrow ? '#topics .ko-popup .ko-topics' : '#topics>.ko-topics');
      await web.setViewportSize({ width, height: 800 });
      await context.until(web, `document.querySelector('#topics').dataset.form==='${form}'`);
      const open = async () => { if (narrow) await line.click(); await list.waitFor(); await web.mouse.move(8, 8); await ready(web); };
      await open(); await switchTo(inbox, 'all'); await open();
      equal(await list.locator('.ko-topic-kid').count(), 0, 'Use a topic with no children for the full-widget comparison');
      const start = await rows(list);
      const heading = narrow ? undefined : await middle(inbox);
      if (heading !== undefined) near(await middle('#inbox-title .ko-topics-line'), heading, .5, 'The agent title centres on the Inbox heading');
      await switchTo(topic, 'topic'); await open();
      const chat = await rows(list);
      if (heading !== undefined) near(await middle('#topics>div.ko-topics-line'), heading, .5, 'The topic title centres on the same line');
      await switchTo(inbox, 'all'); await open();
      equal(await rows(list), start, `${form}: the widget rows return to the same positions in Inbox`);
      equal(chat, start, `${form}: the widget rows stay in place when opening a topic without children`);
      await switchTo(topic, 'topic');
    }
    context.captured.add('stationary');
    await web.setViewportSize({ width: 1080, height: 800 });
    await context.until(web, "!!document.querySelector('#topics[data-form=wide]>.ko-topics')"); await ready(web);
  }
  equal(await js(web,"getComputedStyle(document.querySelector('#transcript')).paddingTop"),'54px','The wide transcript starts 14 px below the 40 px title');
  equal(await js(web,"(()=>{const title=document.querySelector('#topics>div.ko-topics-line').getBoundingClientRect(),list=document.querySelector('#topics>.ko-topics').getBoundingClientRect();return title.left===0&&title.top===0&&title.height===40&&title.right<=list.left})()"),true,'The pinned wide title does not cover the widget');
  equal(await js(web,"(()=>{const title=document.querySelector('#topics>div.ko-topics-line').getBoundingClientRect(),row=document.querySelector('#topics>.ko-topics .ko-topic').getBoundingClientRect();return Math.abs(title.top+title.height/2-row.top-row.height/2)<=1})()"),true,'The title and first widget row share a centre line');
  for (const width of [800, 1080]) {
    await web.setViewportSize({ width, height: 800 }); await context.until(web, `document.querySelector('#topics').dataset.form==='${width < 960 ? 'narrow' : 'wide'}'`); await ready(web);
    equal(await js(web,"(()=>{const title=document.querySelector('#topics>.ko-topics-line').getBoundingClientRect(),user=document.querySelector('#items .user').getBoundingClientRect(),column=document.querySelector('#transcript').getBoundingClientRect();return Math.abs(title.width-column.width)<.5&&Math.abs(title.width-user.width)<.5})()"),true,'The title and user band span the column in either form');
    const [defaultLine, hostLine] = await web.locator('#topics>.ko-topics-line').evaluate(node => {
      const line = () => {
        const box = node.getBoundingClientRect(), top = parseFloat(getComputedStyle(node, '::after').top);
        return { edge: box.top + top + 1, heightInsideHeader: box.height - top };
      };
      const root = document.documentElement.style, original = root.getPropertyValue('--ko-header-height');
      root.removeProperty('--ko-header-height');
      const defaultLine = line();
      root.setProperty('--ko-header-height', '48px');
      const hostLine = line();
      root.setProperty('--ko-header-height', original);
      return [defaultLine, hostLine];
    });
    equal([defaultLine.edge, hostLine.edge], [40, 48], 'The topic line follows the host header height');
    equal([defaultLine.heightInsideHeader, hostLine.heightInsideHeader], [1, 1], 'The line starts one CSS pixel above the header bottom');
  }
  await js(web,"document.querySelector('#scroll').scrollTop=0"); await ready(web);
  await context.until(web,"document.querySelector('#topics').dataset.form==='wide'&&!!document.querySelector('#topics>.ko-topics .ko-topic')");await capture('main');
  if (!context.selection || [...context.selection].some(name => /^(hover-active|hover-archived|marked)-/.test(name))) {
    await web.locator('#topics .ko-topic[data-topic-colour="1"] .ko-topic-name').hover(); await capture('hover-active');
    await web.locator('#topics .ko-topic-archived .ko-topic-name').first().hover(); await capture('hover-archived');
    await web.mouse.move(700,500);
    await web.locator('#prompt .cm-content').press('Tab'); await web.keyboard.press('ArrowDown');
    await context.until(web, '!!document.querySelector("#topics .ko-topic-marked")'); await capture('marked');
    await web.keyboard.press('Escape');
  }
  const boxes = () => js(web,"JSON.stringify({top:document.querySelector('#scroll').scrollTop,rows:Array.from(document.querySelectorAll('#items .user,#items .assistant')).map(row=>{const r=row.getBoundingClientRect();return [row.dataset.seq,r.top,r.height]})})");
  await web.setViewportSize({width:1080,height:240});await context.until(web,"(()=>{const s=document.querySelector('#scroll');return Math.abs(s.scrollHeight-s.clientHeight-s.scrollTop)<1})()");await ready(web);
  await context.until(web,"getComputedStyle(document.querySelector('#topics .ko-topics-line'),'::after').opacity==='1'");await capture('main-scrolled');
  for (const reader of [false,true]) {
    if(reader){await js(web,"(()=>{const scroll=document.querySelector('#scroll');scroll.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,bubbles:true}));scroll.scrollTop=20;scroll.dispatchEvent(new Event('scroll'));return true})()");await ready(web)}
    const before=await boxes();await show('1');await show('0');equal(await boxes(),before,reader?'Reader geometry survives a topic switch':'Follower geometry survives a topic switch');
  }
  context.captured.add('geometry');await web.setViewportSize({width:1080,height:800});await ready(web);
  await web.locator('#topics .ko-topic-all').click();await context.until(web,"document.querySelector('#dock').dataset.selection==='all'&&!document.querySelector('#presentation')");
  await ready(web);
  await capture('all-shown');
  if (!context.selection || [...context.selection].some(name => /^heading-/.test(name))) {
    const heading = web.locator('#topics .ko-topic-all');
    await heading.hover(); await capture('heading-hover');
    await web.mouse.move(700,500);
    await web.locator('#prompt .cm-content').press('Tab'); await web.keyboard.press('Home');
    await heading.and(web.locator('[aria-selected=true]')).waitFor(); await capture('heading-marked');
    await web.keyboard.press('Tab');
  }
  equal(await js(web, "document.querySelector('#dock').parentElement.id==='transcript'"), true, 'Inbox keeps the composer in flow');
  await web.route('**/@rpc/koa-api/sessionsList', async route => { await route.fulfill({ json: { rows: [] } }); });
  await web.route('**/prompt', async route => { equal(route.request().postDataJSON()[0].text, '/resume'); await route.fulfill({ json: { disposition: 'handled', row: false, action: { type: 'session', kind: 'resume' } } }); });
  await js(web, "window.composer.setText('/resume')"); await web.locator('#prompt .cm-content').press('Enter');
  await context.until(web, "!document.querySelector('#sessions').hidden||document.querySelector('#dialogs')?.textContent.includes('Switch session?')");
  if (await web.locator('#dialogs').getByRole('button', { name: /^Switch/ }).count()) await web.locator('#dialogs').getByRole('button', { name: /^Switch/ }).click();
  await context.until(web, "!document.querySelector('#sessions').hidden"); await ready(web);
  await context.until(web, "(()=>{const dock=document.querySelector('#dock').getBoundingClientRect();return Math.abs(parseFloat(getComputedStyle(document.body).getPropertyValue('--dock-h'))-dock.height)<1})()");
  equal(await js(web, "(()=>{const dock=document.querySelector('#dock').getBoundingClientRect(),list=document.querySelector('#sessions').getBoundingClientRect(),height=parseFloat(getComputedStyle(document.body).getPropertyValue('--dock-h'));return Math.abs(dock.bottom-innerHeight)<1&&Math.abs(height-dock.height)<1&&Math.abs(list.bottom-dock.top)<1})()"), true, 'Sessions puts the empty-topic dock at the bottom and measures the list above it '+JSON.stringify(await js(web,"(()=>{const d=document.querySelector('#dock').getBoundingClientRect(),s=document.querySelector('#sessions').getBoundingClientRect();return {dock:d.toJSON(),list:s.toJSON(),height:getComputedStyle(document.body).getPropertyValue('--dock-h'),viewport:innerHeight}})()")));
  await web.keyboard.press('Escape'); await context.until(web, "document.querySelector('#sessions').hidden&&document.querySelector('#dock').dataset.selection==='all'"); await ready(web);
  equal(await js(web, "document.querySelector('#dock').parentElement.id==='transcript'"), true, 'Closing Sessions restores the Inbox composer');
  await web.unroute('**/@rpc/koa-api/sessionsList'); await web.unroute('**/prompt');
  await show('5');await js(web,`window.composer.setText("Can the sidebar show a job's log in a float?")`);await web.locator('#prompt .cm-content').press('Enter');await context.until(web,"document.querySelector('#items').textContent.includes('sidebar show')");await capture('unnamed');
  await web.locator('#topics .ko-topic[data-topic-colour="5"] .ko-topic-name').dblclick();await context.until(web,"!!document.querySelector('#topics input')");await capture('rename');await web.locator('#topics input').press('Escape');
  equal(await js(web,"document.activeElement.closest('#prompt')!==null"),true,'Rename Escape returns focus to the composer');
  await context.until(web,"!!document.querySelector('#prompt .cm-editor.cm-focused')");
  await js(web,"(()=>{const dt=new DataTransfer(),from=document.querySelector('#topics .ko-topic[data-topic-colour=\"5\"]'),into=document.querySelector('#topics .ko-topic[data-topic-colour=\"1\"]');from.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:dt}));into.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}));return true})()");await capture('merge');
  await js(web,"document.querySelector('#topics .ko-topic[data-topic-colour=\"5\"]').dispatchEvent(new DragEvent('dragend',{bubbles:true}))");await show('0');await js(web,"(()=>{const s=document.querySelector('#scroll');s.scrollTop=0;s.dispatchEvent(new Event('scroll'));return true})()");await ready(web);
  await js(web,"(()=>{const dt=new DataTransfer(),from=document.querySelector('#topics .ko-topic[data-topic-colour=\"1\"]'),into=document.querySelector('#items .user');from.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:dt}));into.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}));return true})()");await context.until(web,"!!document.querySelector('.topic-over')");await web.mouse.move(700,500);await context.until(web,"JSON.stringify(Array.from(document.querySelectorAll('#topics>.ko-topics .ko-topic:not(.ko-topic-archived):not(.ko-topic-all)'),row=>row.dataset.topicColour))===JSON.stringify(['0','1','2','3','5'])");await capture('move');await js(web,"document.querySelector('#topics .ko-topic[data-topic-colour=\"1\"]').dispatchEvent(new DragEvent('dragend',{bubbles:true}))");
  await advance();await show('1');await web.mouse.move(700,500);await context.until(web,"document.querySelector('#items').textContent.includes('provider answered')");equal(await js(web,"document.querySelector('#topics .ko-topic:hover')===null"),true,'No topic row is hovered in the session capture');await capture('session');
  await show('2');await web.mouse.move(700,500);await context.until(web,"document.querySelector('#items .waiting')?.textContent.includes('Use the short form')");equal(await js(web,"!document.querySelector('#dock').textContent.includes('Use the short form')"),true,'The queue belongs to this chat');await capture('waiting');
  await advance();await show('0');await web.setViewportSize({width:520,height:800});await context.until(web,"document.querySelector('#topics').dataset.form==='narrow'&&!document.querySelector('.ko-topics-line .ko-dot-waiting')");equal(await js(web,"getComputedStyle(document.querySelector('#transcript')).paddingTop"),'54px','The narrow transcript uses the same title spacing');await capture('narrow');
  await web.locator(topicPopupButton).click();await context.until(web,"!!document.querySelector('#topics .ko-popup')");equal(await js(web,"document.activeElement.closest('#prompt')!==null"),true,'Opening the popup leaves the composer focused');await capture('narrow-open');
  await web.locator('#topics .ko-popup .ko-topic[data-topic-colour="3"] .ko-topic-name').hover();
  await web.locator('#topics .ko-popup .ko-topic[data-topic-colour="3"] .ko-topic-act').waitFor({ state: 'visible' }); await capture('narrow-hover');
  const currentName=web.locator('#topics .ko-popup .ko-topic[data-topic-colour="0"] .ko-topic-name');
  await currentName.dblclick();await context.until(web,"!!document.querySelector('#topics .ko-popup input')");
  await web.locator('#topics .ko-popup input').fill('Renamed stop');await web.locator('#topics .ko-popup input').press('Enter');await context.until(web,"document.querySelector('#topics .ko-popup')?.textContent.includes('Renamed stop')&&!document.querySelector('#topics input')");
  await currentName.dblclick();await web.locator('#topics .ko-popup input').fill('Cancelled');await web.locator('#topics .ko-popup input').press('Escape');equal(await currentName.textContent(),'Renamed stop');
  await currentName.dblclick();await web.locator('#topics .ko-popup input').fill('Rejected');await web.locator('#topics .ko-popup input').press('Enter');await context.until(web,"document.querySelector('#dock').textContent.includes('Rejected rename')");equal(await currentName.textContent(),'Renamed stop');
  await web.keyboard.press('Escape');await context.until(web,"!document.querySelector('#topics .ko-popup')");equal(await js(web,"document.activeElement.closest('#prompt')!==null"),true);
  await web.locator(topicPopupButton).click();
  await web.locator('#topics .ko-popup .ko-topic[data-topic-colour="2"]').click();await context.until(web,"!document.querySelector('#topics .ko-popup')&&!document.querySelector('#presentation')");equal(await js(web,"document.activeElement.closest('#prompt')!==null"),true,'A popup choice focuses the composer');return;
}
const topicReferenceDay = `window.Date=class extends Date{constructor(...args){super(...(args.length?args:[${Date.UTC(2026, 11, 20, 20)}]))}};`;
if (context.fixture === 'KeyboardNav') {
  const web = await context.start(browser, 'topic-messages', 'KeyboardNav', context.replayRoot(), { width: 1080, height: 600 }, [topicReferenceDay]);
  await web.locator('#topics .ko-topic').filter({ hasText: 'Page' }).click();
  await context.until(web, `!!document.querySelector('#items>[data-seq="59"]')`);
  await ready(web);
  const prompt = web.locator('#prompt .cm-content'), mark = '#items .ko-transcript-marked';
  const scroll = () => js<number>(web, "document.querySelector('#scroll').scrollTop");
  const setScroll = async (target: number) => { await js(web, `document.querySelector('#scroll').scrollTop=${target}`); await ready(web); };
  const marked = (seq: number) => context.until(web, `document.querySelector('${mark}')?.dataset.seq==='${seq}'`);
  await prompt.press('Control+p'); equal(await js(web, 'window.composer.text()'), '', 'Control-P does not recall history');
  await prompt.press('ArrowUp'); await context.until(web, "document.querySelector('#prompt .cm-content').textContent==='prior prompt'");
  await prompt.press('ArrowDown'); await context.until(web, "window.composer.text()===''");
  await js(web, "(window.composer.insert('@f'),document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true})))");
  equal(await js(web, "document.activeElement.matches('#prompt .cm-content')"), true, 'A possible completion keeps Tab in the composer');
  const option = (name: string) => context.until(web, `document.querySelector('.koa-complete [aria-selected=true]')?.textContent==='${name}'`);
  await option('first'); await prompt.press('ArrowDown'); await option('second');
  await prompt.press('ArrowUp'); await option('first');
  await prompt.press('Escape');
  equal(await js(web, "document.activeElement.matches('#prompt .cm-content')"), true, 'Escape closes completion without marking the composer');
  await js(web, "window.composer.setText('!ec')"); await prompt.press('Tab');
  await context.until(web, "window.composer.text()==='!echo'&&document.activeElement.matches('#prompt .cm-content')");
  await js(web, "window.composer.setText('first\\nsecond')"); await prompt.press('Shift+ArrowUp');
  require(await js(web, 'window.composer.selection().head!==window.composer.selection().anchor'), 'Shift-Up extends the selection');
  await js(web, "window.composer.setText('first\\nsecond')"); await prompt.press('ArrowUp');
  equal(await js(web, "document.activeElement.closest('#prompt')!==null&&window.composer.selection().head<=5"), true, 'Up within the draft moves the caret');
  await js(web, "window.composer.setText('')");
  await context.until(web, `Math.abs(parseFloat(document.body.style.getPropertyValue('--dock-h'))-document.querySelector('#dock').getBoundingClientRect().height)<.5`);
  await ready(web);
  const end = await scroll();
  const endBoxes = await js(web, `(()=>{const box=selector=>{const el=document.querySelector(selector);const rect=el?.getBoundingClientRect();return rect?[rect.top,rect.bottom]:null};return ['#items>[data-seq="59"]','#tail-slot','#scroll','#dock','.koa-chip-work','.koa-chips'].map(box)})()`);
  const mainRow = () => context.until(web, `document.activeElement.id==='field'`);
  const capture = async (name: string) => {
    const clock = await web.evaluateHandle(() => Date.now);
    try {
      if (await web.locator('#work').isVisible()) {
        await web.evaluate(() => { Date.now = () => 1794177130000; });
        await context.until(web, "document.querySelector('.koa-chip-time')?.textContent==='10s'");
      }
      for (const theme of ['light', 'dark'] as const) { await context.setTheme(theme); await context.pageSnapshot(name + '-' + theme, 'testKoaKeyboardNav()'); }
    } finally {
      await web.evaluate(now => { Date.now = now; }, clock);
      await clock.dispose();
    }
  };
  await capture('composer-chat-empty-focused');
  await prompt.press('Escape'); await mainRow(); await capture('composer-chat-empty-marked'); await web.keyboard.press('ArrowUp');
  await context.until(web, `!!document.querySelector('${mark}')`);
  equal(await web.locator(mark).getAttribute('data-seq'), '59', `Entry marks the last message: ${JSON.stringify(endBoxes)}`);
  equal(await scroll(), end, 'Entry does not move the view');
  const keyState = () => js(web, "[document.activeElement?.id,window.composer.text()]");
  const testChatKeys = async () => {
    const before = await keyState();
    await web.keyboard.press('Space'); await web.keyboard.press('x');
    equal(await keyState(), before, 'Space and a letter do not type on a chat mark');
    await web.keyboard.press('Shift+Space');
    await context.until(web, `document.querySelector('#scroll').scrollTop < ${end}`);
    equal(await keyState(), before, 'Shift-Space keeps the chat mark');
    await setScroll(end);
  };
  await testChatKeys(); await marked(59);
  await web.keyboard.press('ArrowDown'); await mainRow(); await ready(web);
  equal(await scroll(), end, 'The last message moves to the marked composer without scrolling');
  await testChatKeys(); await mainRow();
  await web.keyboard.press('Enter');
  equal(await js(web, "document.activeElement.matches('#prompt .cm-content')"), true, 'Return enters the main composer');
  await prompt.press('Escape'); await web.keyboard.press('ArrowUp'); await marked(59);
  await web.keyboard.press('ArrowUp'); await marked(58);
  equal(await scroll(), end, 'A move between visible rows does not scroll');
  const top = () => js<number>(web, `document.querySelector('${mark}').getBoundingClientRect().top`);
  const before = await top();
  await js(web, `(()=>{const row=document.querySelector('#items>[data-seq="57"]');row.style.minHeight=(row.offsetHeight+45)+'px'})()`);
  await context.until(web, "document.querySelector('#scroll').scrollTop > " + end);
  await ready(web); equal(await top(), before, 'Growth above the mark keeps its screen top');
  const held = await scroll(); await setScroll(0);
  await context.until(web, `!document.querySelector('${mark}')&&!document.querySelector('#items>[data-seq="58"]')`);
  await setScroll(held); await marked(58); await ready(web);
  const workEdge = "document.querySelector('.koa-chips:has(.koa-chip-work)').getBoundingClientRect().top";
  const overflow = await js<number>(web, `document.querySelector('#items>[data-seq="59"]').getBoundingClientRect().bottom-(${workEdge})`);
  await setScroll(await scroll() + overflow - 5);
  await web.keyboard.press('ArrowDown'); await marked(59);
  const gap = await js<number>(web, `document.querySelector('${mark}').getBoundingClientRect().bottom-(${workEdge})`);
  require(gap <= 1, `The stop ends above the work line: ${gap}px`);
  context.captured.add('geometry');
  const copied = await js(web, `(()=>{const clipboardData=new DataTransfer();
    const event=new ClipboardEvent('copy',{clipboardData,bubbles:true,cancelable:true});document.activeElement.dispatchEvent(event);
    return [event.defaultPrevented,clipboardData.getData('text/plain'),clipboardData.getData('text/html').includes('<p>Post 59</p>')];})()`);
  equal(copied, [true, 'Post 59', true], 'Copy exports the marked row as Markdown and HTML');
  await capture('post'); await web.keyboard.press('ArrowUp'); await marked(58); await capture('user');
  await web.keyboard.press('x'); await marked(58);
  equal(await js(web, 'window.composer.text()'), '', 'Typing on a mark does not change the draft');
  await web.keyboard.press('Escape'); await web.keyboard.press('x');
  equal(await js(web, 'window.composer.text()'), 'x', 'Typing resumes after Escape');
  await capture('composer-chat-draft-focused'); await prompt.press('Escape'); await mainRow(); await capture('composer-chat-draft-marked');
  await web.keyboard.press('Enter'); await prompt.press('Tab');
  const list = (narrow: boolean) => context.until(web, `document.activeElement.matches('${narrow ? '#topics .ko-popup' : '#topics'} [role=listbox]')`);
  const topicMark = (name: string) => context.until(web, `document.activeElement.querySelector('.ko-topic-marked .ko-topic-name')?.textContent===${JSON.stringify(name)}`);
  await list(false); await topicMark('Page'); await capture('widget');
  await web.keyboard.press('ArrowDown'); await topicMark('Checks');
  equal(await js(web, "document.querySelector('#topics .ko-topic-current .ko-topic-name').textContent"), 'Page', 'Arrows do not show topics');
  await web.keyboard.press('Enter');
  await context.until(web, `document.activeElement.matches('#prompt .cm-content')&&document.querySelector('#topics .ko-topic-current .ko-topic-name').textContent==='Checks'`);
  await web.setViewportSize({ width: 480, height: 600 });
  await context.until(web, "document.querySelector('#topics')?.dataset.form==='narrow'");
  await prompt.press('Shift+Tab'); await list(true); await topicMark('Checks'); await capture('popup');
  await web.keyboard.press('Backspace'); await topicMark('Page');
  await context.until(web, `!!document.querySelector('#topics .ko-topic-archived.ko-topic-current')`);
  await list(true);
  await web.keyboard.press('Tab');
  await context.until(web, `document.activeElement.matches('#prompt .cm-content')&&!document.querySelector('#topics .ko-popup')`);
  await web.setViewportSize({ width: 1080, height: 600 });
  await context.until(web, "document.querySelector('#topics').dataset.form==='wide'");
  const next = () => js(web, "fetch('/replay/next',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)");
  await next();
  await web.mouse.move(700, 20);
  await context.until(web, "document.querySelector('#topics').textContent.includes('Thread 6')");
  await prompt.press('Tab'); await list(false); await web.keyboard.press('Home'); await web.keyboard.press('Enter');
  await context.until(web, "document.querySelector('#dock').dataset.selection==='all'");
  await context.until(web, `document.querySelector('#items>[data-seq="60"]')?.dataset.preview==='unread'`);
  await ready(web);
  const composerAtTop = () => context.until(web, `document.activeElement.matches('#prompt .cm-content')&&document.querySelector('#scroll').scrollTop===0`);
  const enterInboxRows = async () => { await prompt.press('Escape'); await mainRow(); await web.keyboard.press('ArrowDown'); await marked(61); };
  const inboxTop = await scroll(); await capture('composer-inbox-focused');
  await prompt.press('Escape'); await mainRow(); await capture('composer-inbox-marked');
  await web.keyboard.press('ArrowDown'); await marked(61);
  const noTyping = async () => {
    const before = await keyState(), from = await scroll();
    await web.keyboard.press('Space');
    await context.until(web, `document.querySelector('#scroll').scrollTop > ${from}`);
    equal(await keyState(), before, 'Space scrolls without transferring focus or typing');
    await web.keyboard.press('x'); equal(await keyState(), before, 'A letter does not type in row mode');
    await setScroll(inboxTop);
  };
  await noTyping(); await marked(61);
  equal(await scroll(), inboxTop, 'Entering the Inbox rows leaves the view in place');
  const dockAt = await js<number>(web, "document.querySelector('#dock').getBoundingClientRect().top");
  const lead = await js<number>(web, "parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingTop)");
  const whole = inboxTop + Math.max(0, dockAt - lead - 2);
  await setScroll(whole); await web.keyboard.press('ArrowUp');
  await mainRow();
  equal(await web.locator(mark).count(), 0, 'Up on the first row transfers the mark to the Inbox composer');
  await web.keyboard.press('Enter');
  await context.until(web, `document.activeElement.matches('#prompt .cm-content')`);
  equal(await scroll(), whole, 'Up with the composer whole leaves its position unchanged');
  await enterInboxRows(); await setScroll(inboxTop + dockAt + 5); await web.keyboard.press('ArrowUp'); await mainRow();
  await web.keyboard.press('Enter'); await composerAtTop();
  await enterInboxRows(); await web.keyboard.press('ArrowDown'); await web.keyboard.press('ArrowDown'); await marked(58); await capture('inbox-user');
  await web.keyboard.press('ArrowDown'); await marked(60); await capture('inbox-unread');
  const replyMark = (topic: string) => context.until(web, `document.querySelector('${mark}')?.dataset.key==='reply:${topic}'`);
  await web.keyboard.press('ArrowDown'); await replyMark(A);
  const replyTop = await top();
  const oldY = await js(web, `document.querySelector('${mark}').style.top`);
  await next();
  await context.until(web, `document.querySelector('#items').textContent.includes('New message in the thread above')&&document.querySelector('${mark}')?.style.top!==${JSON.stringify(oldY)}`);
  await ready(web);
  const drift = await top() - replyTop;
  require(Math.abs(drift) <= 1, `A new message in an Inbox thread above the mark keeps its screen top (${drift}px)`);
  equal(await js(web, `document.querySelector('#items>[data-seq="60"]').dataset.preview`), 'unread', 'A marked Inbox preview stays unread');
  await setScroll(240); await web.keyboard.press('Escape'); await composerAtTop();
  for (const key of ['Escape', 'Tab', 'Shift+Tab']) {
    await enterInboxRows(); await setScroll(240);
    await web.keyboard.press('Tab'); await list(false);
    await web.keyboard.press(key); await composerAtTop();
  }
  const reply = web.locator(`#items>[data-key="reply:${A}"] .ko-reply`);
  await reply.click(); await capture('reply-rest-focused');
  await web.keyboard.press('Escape'); await replyMark(A); await capture('reply-rest-marked');
  await noTyping(); await replyMark(A);
  await web.keyboard.press('Enter'); await web.keyboard.type('Reply draft'); await capture('reply-draft-focused');
  await web.keyboard.press('Escape'); await replyMark(A); await capture('reply-draft-marked');
  await web.keyboard.press('ArrowUp'); await marked(60);
  await web.keyboard.press('Escape');
  await prompt.press('Escape'); await mainRow(); await noTyping(); await mainRow();
  await web.keyboard.press('End'); await replyMark('22222222');
  await setScroll(0); await web.keyboard.press('Enter');
  equal(await js(web, "document.querySelector('#dock').dataset.selection"), 'all', 'Return does not show the topic when the mark is out of view');
  const belowTitle = () => js<number>(web, `document.querySelector('${mark}').getBoundingClientRect().top-document.querySelector('#items .ko-topic-stuck .ko-topic-group').getBoundingClientRect().bottom`);
  await web.keyboard.press('Home'); await mainRow();
  await web.keyboard.press('ArrowDown'); await marked(61); await ready(web);
  await web.keyboard.press('End'); await replyMark('22222222'); await ready(web);
  await web.keyboard.press('ArrowUp'); await marked(67);
  const above = await js<number>(web, `document.querySelector('#items>[data-seq="66"]').getBoundingClientRect().top`);
  await setScroll(await scroll() + above - 5);
  await web.keyboard.press('ArrowUp'); await replyMark('11111111');
  await web.keyboard.press('ArrowUp'); await marked(66); await ready(web);
  require(await belowTitle() >= -.5, 'Up uncovers a short marked message beneath the stuck title');
  return;
}
if (context.fixture === 'TopicOrder') {
  const initial = `history.replaceState({scroll:{positions:[]},topics:[['00000000-0000-7000-8000-000000000001',{type:'topic',topic:'aaaaaaaa'}]]},'');`;
  const web = await context.start(browser, 'topic-messages', 'TopicOrder', context.replayRoot(), { width: 400, height: 900 }, [initial]);
  await context.until(web, "!!document.querySelector('.ko-topics-line-name')");
  await web.locator(topicPopupButton).click();
  await context.until(web, "!!document.querySelector('#topics .ko-popup')");
  await js(web, "fetch('/replay/next',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)");
  await context.until(web, "document.querySelector('#topics .ko-popup').textContent.includes('Checks')");
  await web.keyboard.down('Control'); await web.keyboard.press('Tab');
  await context.until(web, "!document.querySelector('#presentation')&&!document.querySelector('#topics .ko-popup')&&document.querySelector('.ko-topics-line-name').textContent==='Checks'");
  await web.keyboard.press('Tab');
  await context.until(web, "!document.querySelector('#presentation')&&document.querySelector('.ko-topics-line-name').textContent!=='Checks'");
  equal(await js(web, "document.querySelector('.ko-topics-line-name').textContent"), 'Other', 'A popup and a Control-Tab walk share one held order');
  await web.keyboard.up('Control'); context.captured.add('order'); return;
}
if (context.fixture === 'TopicMessages') {
  const initial = `history.replaceState({scroll:{positions:[]},topics:[['00000000-0000-7000-8000-000000000001',{type:'topic',topic:'aaaaaaaa'}]]},'');Date.now=()=>1794177130000;
    const Source=EventSource;window.EventSource=class extends Source{constructor(...args){super(...args);window.trailingSource=this;this.addEventListener('message',event=>{const record=JSON.parse(event.data);if(record.type==='state')window.trailingState=record})}};`; 
  const web = await context.start(browser, 'topic-messages', 'TopicMessages', context.replayRoot(), { width: 1100, height: 900 }, [topicReferenceDay, initial]);
  const capture = async (name: string) => { for (const theme of ['light', 'dark'] as const) { await context.setTheme(theme); await context.pageSnapshot(name + '-' + theme, 'testKoaTopicMessages()'); } };
  const openRun = async () => { await web.locator('#items .transcript-run > .ko-run-line').first().click(); };
  await context.until(web, "!!document.querySelector('.transcript-run>.ko-run-line')");
  await openRun();
  await web.locator('.step .ko-run-line').filter({ hasText: 'output' }).click();
  await context.until(web, "!!document.querySelector('.output-body pre')");
  await capture('output');
  await web.locator('.step .ko-run-line').filter({ hasText: 'output' }).click();
  await web.locator('.step .ko-run-line').filter({ hasText: 'post to' }).click();
  await capture('post-step');
  await web.locator('.post-name').click();
  await context.until(web, "!document.querySelector('#presentation')&&document.querySelector('#items').textContent.includes('Report the page checks here.')");
  await capture('post-own');
  await web.locator('#topics .ko-topic').filter({ hasText: 'Page' }).click();
  await js(web, "fetch('/replay/next',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)");
  await context.until(web, "!document.querySelector('#presentation')&&!!document.querySelector('.transcript-run>.ko-run-line')");
  await openRun();
  await web.locator('.step .ko-run-line').filter({ hasText: 'post to' }).click();
  await capture('post-failed');
  await js(web, "fetch('/replay/next',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)");
  await context.until(web, "!document.querySelector('.post-name')&&!!document.querySelector('.transcript-run>.ko-run-line')");
  await capture('no-post');
  const resetTrailing = async (kind: Parameters<typeof trailingRows>[0]) => {
    const offset = 1794177125000;
    const rows = trailingRows(kind).map(item => ({ ...item, at: item.at + offset, ...(item.kind === 'assistant' ? { ended: item.ended === undefined ? undefined : item.ended + offset, blocks: item.blocks.map(block => ({ ...block, started: block.started === undefined ? undefined : block.started + offset, ended: block.ended === undefined ? undefined : block.ended + offset })) } : {}) }));
    await js(web, `(()=>{const push=record=>trailingSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(record)}));push({...trailingState,turn:${kind === 'running' ? `{since:${offset + 1000},from:0,topics:[${JSON.stringify(trailingTopic)}]}` : 'undefined'}});push({type:'reset',epoch:'trailing-${kind}',more:false,items:${JSON.stringify(rows)}});return true})()`);
    await ready(web);
  };
  const cropTrailing = async (name: string) => { for (const theme of ['light', 'dark'] as const) { await context.setTheme(theme); await ready(web); await context.pageSnapshot(name + '-' + theme, 'testKoaTopicMessages()', '#items', { top: 8, right: 8, bottom: 8, left: 20 }); } };
  await resetTrailing('work'); await openRun();
  await web.locator('.step .ko-run-line').filter({ hasText: 'output' }).click();
  await cropTrailing('trailing-work');
  await resetTrailing('only'); await web.mouse.move(1000, 800);
  await context.until(web, "document.querySelector('#items>[data-key=\"r1\"] .ko-run-line')?.getAttribute('aria-expanded')==='false'");
  await cropTrailing('trailing-rest');
  await resetTrailing('running');
  await context.until(web, "!document.querySelector('#items>[data-seq=\"3\"]')&&!!document.querySelector('.koa-chip-work')");
  await web.locator('.koa-chip-work').click();
  await context.until(web, "document.querySelector('.koa-work-name')?.textContent==='output'");
  await web.locator('.koa-chip-work').click();
  await cropTrailing('trailing-running');
  const postTop = await js<number>(web, "document.querySelector('#items>[data-seq=\"2\"] .msg').getBoundingClientRect().top");
  await js(web, "(()=>{const push=record=>trailingSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(record)}));push({type:'item',item:{seq:3,revision:1,at:1794177129000,ended:1794177130000,final:true,kind:'assistant',stop:'stop',error:'',blocks:[{type:'output',text:'Done.',started:1794177129000,ended:1794177130000}]}});push({...trailingState,turn:undefined});return true})()");
  await context.until(web, "document.querySelector('#items>[data-seq=\"1\"] .transcript-run .worked')?.textContent==='Worked for 4s'");
  await ready(web);
  equal(await js(web, "!!document.querySelector('#items>[data-seq=\"3\"] .transcript-run')"), false, 'The completed trailing row joins its earlier work');
  equal(await js<number>(web, "document.querySelector('#items>[data-seq=\"2\"] .msg').getBoundingClientRect().top"), postTop, 'Joining the trailing work keeps the post in place');
  return;
}
if (context.fixture === 'Topics') {
  const initial = `history.replaceState({scroll:{positions:[]},topics:[[${JSON.stringify(session)},{type:'topic',topic:new URL(location.href).searchParams.has('beta')?${JSON.stringify(B)}:${JSON.stringify(A)}}]]},'');Date.now=()=>${now};`;
  const web = await context.start(browser, 'topics', 'topics', context.replayRoot(), { width: 680, height: 900 }, [topicReferenceDay, initial]);
  async function capture(name: string) { for (const theme of ['light', 'dark'] as const) { await context.setTheme(theme); await context.pageSnapshot(name + '-' + theme, 'testKoaWebviewTopics()'); } }
  await context.until(web, `document.body.dataset.sessionId===${JSON.stringify(session)}&&!!document.querySelector('#dialogs .koa-question')`);
  await context.until(web, "document.querySelector('#dock').dataset.topicColour==='0'&&!document.querySelector('#presentation')");
  equal(await js(web, "document.querySelector('#items').textContent.includes('A reply about Beta.')"), false, "Beta's segment stays out of Alpha's chat");
  await capture('alpha');
  const url = new URL(web.url()); url.searchParams.set('beta', '1');
  await web.goto(url.href, { waitUntil: 'load', timeout: 15000 });
  await context.until(web, "!!document.querySelector('#dialogs .koa-question')");
  await context.until(web, "document.querySelector('#dock').dataset.topicColour==='1'&&document.querySelector('#items').textContent.includes('A reply about Beta.')&&!document.querySelector('#presentation')");
  equal(await js(web, "document.querySelector('#items').textContent.includes('Work on Alpha')"), false);
  await capture('beta');
  await js(web, "fetch('/replay/next',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)");
  await context.until(web, "document.querySelector('#items').textContent.includes('Work on Alpha')");
  await capture('moved');
  await js(web, "fetch('/replay/next',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)");
  await context.until(web, "!!document.querySelector('#dialogs .koa-question')&&document.querySelector('#items').textContent.includes('Continue Alpha')&&!document.querySelector('#items').textContent.includes('Check the Alpha implementation.')&&document.querySelector('#work').hidden&&document.querySelector('#older').hidden");
  await capture('merged'); return;
}
if (context.fixture === "BandComposer") { await bandComposer(context, browser); return; }
if (context.fixture === "Catalogue") { await catalogue(context, browser); return; }
const fixture = requireValue(fixtures.find(value => value.name === context.fixture));
const webviewJS = js, webviewUntil = context.until.bind(context), koaMeasured = context.measured.bind(context), setTheme = context.setTheme.bind(context), replayRoot = context.replayRoot.bind(context);
async function openWorkedRuns(web: Page) {
  const lines = '.transcript-run:not(.no-detail)>.ko-run-line';
  await webviewUntil(web, `!!document.querySelector('${lines}')`);
  await webviewJS(web, `document.querySelectorAll('${lines}[aria-expanded="false"]').forEach(line=>line.click())`);
  await webviewUntil(web, `!document.querySelector('${lines}[aria-expanded="false"]')&&!!document.querySelector('.transcript-run .step')`);
}
async function advanceReplay(web: Page): Promise<void> {
  equal(await js(web, "fetch('/replay/next',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)"), 200, "advance");
}
function viewport(): { width: number; height: number } { return requireValue(requireValue(context.browser).viewportSize()); }
async function koaComponentSnapshot(capture: string, selector: string, padding: Insets, owner: string): Promise<void> {
  const web = requireValue(context.browser), drivingSize = viewport(), encoded = JSON.stringify(selector);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const [growth] = await js<number[]>(web, `(()=>{const nodes=[...document.querySelectorAll(${encoded})],scroll=document.querySelector('#scroll');if(!nodes.length||!nodes.every(node=>scroll.contains(node)))return [0];const rects=nodes.map(node=>node.getBoundingClientRect()),height=Math.max(...rects.map(r=>r.bottom))-Math.min(...rects.map(r=>r.top)),lead=parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingTop);return [height+document.querySelector('#dock').getBoundingClientRect().height+lead+${padding.top + padding.bottom}+32-innerHeight]})()`);
      if (Number.isFinite(growth) && growth > 0) await resizeKoa(web, drivingSize.width, viewport().height + Math.ceil(growth));
      await js(web, `(()=>{const nodes=[...document.querySelectorAll(${encoded})],scroll=document.querySelector('#scroll');if(!nodes.length||!nodes.every(node=>scroll.contains(node)))return true;const rects=nodes.map(node=>node.getBoundingClientRect()),top=Math.min(...rects.map(r=>r.top)),bottom=Math.max(...rects.map(r=>r.bottom)),lead=parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingTop);if(top<scroll.getBoundingClientRect().top+lead+${padding.top}||bottom>document.querySelector('#dock').getBoundingClientRect().top-${padding.bottom}){window.koaFollowEnabled=false;scroll.dispatchEvent(new WheelEvent('wheel',{deltaY:-1,bubbles:true}));scroll.scrollTop+=top-scroll.getBoundingClientRect().top-lead-${padding.top + 8};scroll.dispatchEvent(new Event('scroll'))}return true})()`);
      await ready(web);
      if (await js(web, `(()=>{const nodes=[...document.querySelectorAll(${encoded})];return nodes.length>0&&nodes.every(node=>{const r=node.getBoundingClientRect();return r.top>=${padding.top}&&r.bottom+${padding.bottom}<=innerHeight&&r.left>=${padding.left}&&r.right+${padding.right}<=innerWidth})})()`) === true) break;
    }
    equal(await js(web, `(()=>{const scroll=document.querySelector('#scroll'),nodes=[...document.querySelectorAll(${encoded})];if(!nodes.every(node=>scroll.contains(node)))return true;const lead=parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingTop);return nodes.every(node=>node.getBoundingClientRect().top>=scroll.getBoundingClientRect().top+lead-.5)})()`), true, 'A revealed component starts below the topic title at ' + capture);
    await context.pageSnapshot(capture, owner, selector, padding);
  } finally { if (viewport().width !== drivingSize.width || viewport().height !== drivingSize.height) await resizeKoa(web, drivingSize.width, drivingSize.height); }
}
function captureTarget(name: string, scenario: Scenario): { selector: string; padding: Insets } | undefined {
  const key = name.startsWith("narrow-") ? name.slice(7) : name;
  switch (`${scenario}/${key}`) {
    case "transcript/stream": return undefined;
    case "composer/foot-idle":
    case "composer/foot-extras":
    case "composer/foot-responsive-674-idle":
    case "composer/foot-responsive-554-idle":
    case "composer/foot-responsive-554-cwd":
    case "composer/foot-responsive-374-idle":
    case "composer/foot-responsive-250-idle":
    case "composer/foot-responsive-190-idle":
    case "composer/foot-responsive-420-long-model":
      return { selector: ".ko-foot-cells", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "composer/foot-responsive-374-picker":
      return { selector: "#picker > .ko-popup", padding: { top: 8, left: 2, bottom: 8, right: 8 } };
    case "composer/foot-waiting":
    case "composer/foot-exited":
      return { selector: ".koa-dock > .ko-band", padding: { top: 0, left: 0, bottom: 0, right: 0 } };
    case "composer/foot-editing":
    case "bang/bang":
    case "bang/bang2":
    case "bang/bang-attachments":
    case "controls/queue":
    case "attachments/media-chips":
    case "attachments/media-drop":
    case "attachments/media-folder":
    case "attachments/media-queue":
    case "markdown/composer-markdown-paragraph":
    case "markdown/composer-markdown":
    case "markdown/composer-markdown-code":
    case "transcript/idle":
    case "transcript/composer-multi":
    case "transcript/composer-working":
    case "transcript/focus":
      return { selector: "#composer", padding: { top: 0, left: 0, bottom: 0, right: 0 } };
    case "bang/bang-tab":
    case "bang/bang-tab-cap":
    case "bang/bang-tab-none":
    case "completion/complete-slash-all":
    case "completion/complete-slash-filter":
    case "completion/complete-at-agents":
    case "completion/complete-at-files":
      return { selector: ".koa-complete", padding: { top: 8, left: 8, bottom: 8, right: 8 } };
    case "completion/complete-multiline":
      return { selector: ".koa-complete, #field", padding: { top: 8, left: 8, bottom: 8, right: 8 } };
    case "bang/bang-runs":
      return { selector: ".cmdrun:nth-child(1 of .cmdrun)", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "bang/bang-done":
    case "bang/bang-error":
    case "bang/bang-cancelled":
    case "bang/bang-truncated":
      return { selector: ".cmdrun:nth-last-child(1 of .cmdrun)", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "bang/bang-running":
    case "bang/bang-busy":
      return { selector: "#work .koa-chip-work", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "commands/commands-session":
    case "commands/commands-export-open":
      return { selector: ".nrow", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "controls/toast-info":
    case "controls/toast-warn":
    case "controls/toast-error":
      return { selector: "#items .transcript-run, #items .nrow", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "controls/picker-model":
    case "controls/picker-thinking":
      return { selector: "#picker > .ko-popup", padding: { top: 8, left: 8, bottom: 8, right: 8 } };
    case "dialogs/dialog-input":
    case "dialogs/dialog-confirm":
    case "dialogs/dialog-select":
    case "dialogs/dialog-editor":
    case "sessions/sessions-confirm":
      return { selector: "#dock .koa-dock > .ko-band", padding: { top: 8, left: 8, bottom: 8, right: 8 } };
    case "exit/times":
      return { selector: ".step", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "failed/exited":
      return { selector: ".koa-exit", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "latest/latest-reader":
      return { selector: '#items > [data-seq="12"]:not([data-key="new"])', padding: { top: 20, left: 4, bottom: 18, right: 4 } };
    case "latest/latest-new":
      return { selector: ".koa-chip-latest", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "agents/agents-jobs":
      return { selector: "#items > [data-seq=\"2\"] .job-step", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "transcript/run-running": return { selector: "#dock", padding: { top: 40, left: 0, bottom: 0, right: 0 } };
    case "agents/agents-tools":
    case "transcript/details":
    case "transcript/run-done":
      return { selector: "#items > [data-seq=\"1\"] .transcript-run", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "agents/agents-fold-a":
      return { selector: "#items > [data-seq=\"0\"] .transcript-run > .ko-run-line", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "agents/agents-fold-b":
      return { selector: "#items > [data-seq=\"0\"] .transcript-run", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "agents/agents-in":
    case "agents/agents-out":
      return { selector: ".agent-step.ko-run-open", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "agents/agents-failed":
      return { selector: "#items > [data-seq=\"1\"] .agent-step", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "jobs/job-running":
      return { selector: "#jobv, .koa-job-foot, #path-bar", padding: { top: 0, left: 0, bottom: 0, right: 0 } };
    case "jobs/job-service":
      return { selector: "#jobv .ln:nth-child(-n+6), .koa-job-foot, #path-bar", padding: { top: 0, left: 0, bottom: 0, right: 0 } };
    case "views/viewbar-menu":
      return { selector: "#path > .ko-popup", padding: { top: 8, left: 8, bottom: 8, right: 8 } };
    case "views/subagent-grandchild":
    case "views/viewbar-overflow":
    case "views/subagent-child":
      return { selector: "#path > .ko-path-row", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "media/media-user-images":
    case "attachments/media-sent":
      return { selector: ".user", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "media/media-read-image":
    case "thinkingMarkdown/thinking-markdown":
      return { selector: ".step.ko-run-open", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "media/media-image-gone":
      return { selector: ".user:has(.thumb.gone)", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "lightbox/media-lightbox":
      return { selector: ".lightbox", padding: { top: 0, left: 0, bottom: 0, right: 0 } };
    case "paths/path-links":
      return { selector: ".assistant .msg.ko-prose", padding: { top: 8, left: 8, bottom: 8, right: 8 } };
    case "userMarkdown/user-markdown":
    case "userMarkdown/user-quote":
    case "userMarkdown/user-code":
      return { selector: ".user:nth-child(1 of .user)", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "reveal/reveal-fold":
      return { selector: "pre:has(+ button.ko-more), pre + button.ko-more", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "questions/questions-reply":
      return { selector: "#items > [data-seq=\"1\"] .msg.ko-prose", padding: { top: 8, left: 8, bottom: 8, right: 8 } };
    case "questions/questions-ordered":
      return { selector: "#items > [data-seq=\"3\"] .msg.ko-prose", padding: { top: 8, left: 8, bottom: 8, right: 8 } };
    case "sessions/startup-loading":
    case "sessions/startup-picker":
    case "sessions/sessions-pick":
    case "sessions/sessions-empty":
    case "sessions/sessions-filtered":
    case "sessions/sessions-no-match":
    case "sessions/sessions-search-empty":
    case "sessions/sessions-loading":
    case "sessions/sessions-400":
      return undefined;
    case "notices/fresh":
    case "notices/list":
    case "notices/chip-warning":
    case "notices/chip-neutral":
    case "notices/list-open":
    case "notices/inbox-chip":
    case "notices/child-chip":
      return undefined;
    case "transcript/user-well":
      return { selector: "#items > .user[data-seq=\"0\"]", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    case "transcript/lines":
      return { selector: "#items > [data-seq=\"5\"] .msg.ko-prose", padding: { top: 8, left: 8, bottom: 8, right: 8 } };
    case "transcript/error":
      return { selector: "#items > [data-seq=\"1\"] .transcript-run, #items > [data-seq=\"4\"] .transcript-run", padding: { top: 4, left: 4, bottom: 4, right: 4 } };
    default: throw Error(`No capture target for ${scenario}/${name}`);
  }
}
async function takeKoaSnapshot(name: string, appearance: string, scenario: Scenario): Promise<void> {
  const target = captureTarget(name, scenario), capture = name + appearance;
  if (target) await koaComponentSnapshot(capture, target.selector, target.padding, "testKoaWebviewMockupStates()");
  else await context.pageSnapshot(capture, "testKoaWebviewMockupStates()");
}
const followingChecks = `window.koaFollowCheck=(${followMonitor.toString()})();window.koaFollowSample=()=>{const scroll=document.querySelector('#scroll'),slot=document.querySelector('#tail-slot'),dock=document.querySelector('#dock');if(!scroll||!dock)return;const ending=slot??[...document.querySelectorAll('#items .transcript-run')].at(-1);const bounds=dock.getBoundingClientRect(),rows=[...document.querySelectorAll('#items>[data-seq]')].flatMap(root=>[...root.querySelectorAll('.msg.ko-prose,.transcript-run,.cmdrun,.nrow,.user')].map((row,index)=>{const rect=row.getBoundingClientRect();return {key:(root.dataset.key??root.dataset.seq)+':'+index,top:rect.top,bottom:rect.bottom}}));const reveals=document.querySelectorAll('.reveal').length,exemption=window.koaFollowExemption??(window.koaPriorReveals>reveals?'completion':undefined);window.koaFollowExemption=undefined;window.koaPriorReveals=reveals;koaFollowCheck({scope:document.body.dataset.sessionId+':'+document.querySelector('#path')?.textContent,viewport:scroll.clientHeight,width:scroll.clientWidth,dock:bounds.top,following:window.koaFollowEnabled===true,covered:!!document.querySelector('#presentation')||!ending,max:scroll.scrollHeight-scroll.clientHeight,rows,bottomSpace:bounds.top-(ending?.getBoundingClientRect().bottom??bounds.top),exemption})};document.addEventListener('click',event=>{if(event.target.closest('.ko-run-line,button.ko-more'))window.koaFollowExemption='fold'},true);`;
const followingTick = "window.koaTickRequests=0;const followRequest=requestAnimationFrame;window.requestAnimationFrame=callback=>{if(callback.name==='frame')koaTickRequests++;return followRequest(time=>{callback(time);if(callback.name==='frame')koaFollowSample()})};";
const pickView = (id: string) => `const link=document.createElement('a');link.className='ko-mention';link.dataset.view=${JSON.stringify(id)};document.body.append(link);link.click();link.remove();`;
const fixtureStateSource = `(()=>{const Source=EventSource;window.fixtureSources=new Map();window.EventSource=class{constructor(url,...args){const id=JSON.parse(new URL(url,location.href).searchParams.get('a'))[0];if(id==='slide-child'||id==='pending-child'){const stream=new EventTarget();stream.close=()=>{};stream.dispatchEvent=event=>{for(const projected of koaFixtureFeed(id,event))stream.onmessage?.(projected);return true};fixtureSources.set(id,stream);return stream}const stream=new Source(url,...args);if(id!==null)fixtureSources.set(id,stream);else{window.scrollSource=stream;stream.addEventListener('message',event=>{const record=JSON.parse(event.data);if(record.type==='state')window.koaFixtureState=record})}return stream}}})();`;
async function scrollPage(module: string, key: string, condition = "", follow = false, setup = ""): Promise<Page> {
  const initial = paneFocus + `window.koaFollowEnabled=${follow};` + "const ClockDate=Date;window.Date=class extends ClockDate{constructor(...args){super(...(args.length?args:[1700000012000]))}static now(){return 1700000012000}};" + (['ExplicitRowExtents', 'ViewSwitchAtomic', 'Pending', 'SendFollows', 'SendSlide', 'PaintAtomic'].includes(key) ? '' : 'window.requestAnimationFrame=callback=>setTimeout(()=>callback(performance.now()),16);window.cancelAnimationFrame=clearTimeout;') + fixtureStateSource;
  const web = await context.start(browser, module, key, replayRoot(), { width: 680, height: 557 }, [initial + setup, followingChecks + followingTick, ...(['SendFollows', 'SendSlide', 'WorkLine'].includes(key) ? [] : [hideLatest])]);
  await webviewUntil(web, `window.composer&&${condition}${koaIdle}&&document.querySelector('#items').childElementCount>0`);
  return web;
}
const followHelpers = `        const fixtureTopic=${fixtureTopicJSON},isRecord=${isRecord};const fixture=window.koaSingleTopicTypedFixture??=((${singleTopicTypedFixture})(window.koaFixtureState?[window.koaFixtureState]:[]));if(window.koaFixtureState)fixture.records([window.koaFixtureState]);
        const s=document.querySelector('#scroll'),dock=document.querySelector('#dock');
        const pick=id=>{const link=document.createElement('a');link.className='ko-mention';link.dataset.view=id;document.body.append(link);link.click();link.remove()};
        const push=record=>{if(record.type==='reset')window.koaFollowExemption='source';
          if(record.type==='state'){const next=record.view.type==='root'?undefined:record.view.id;if(next!==window.fixtureView){if(next)pick(next);else{const back=document.querySelector('#path [data-view],#path .ko-path-crumb button');back?.click()}window.fixtureView=next}}
          const stream=window.fixtureView?fixtureSources.get(window.fixtureView):scrollSource;
          stream.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(window.fixtureView?record:fixture.records([record])[0])}))};
        const gap=()=>s.scrollHeight-s.scrollTop-s.clientHeight;
        const until=(test,ms=60000)=>new Promise(resolve=>{
          let frame;
          const timer=setTimeout(()=>{cancelAnimationFrame(frame);resolve()},ms);
          function sample(){if(test()){clearTimeout(timer);resolve()}else frame=requestAnimationFrame(sample)}
          sample();
        });
        const moveTo=value=>{window.koaFollowEnabled=false;s.dispatchEvent(new WheelEvent('wheel',{deltaY:value<s.scrollTop?-1:1,bubbles:true}));s.scrollTop=value;s.dispatchEvent(new Event('scroll'))};
        const root={id:'s1',name:'ko',type:'agent'};
        const view=(node,path,extra={})=>({type:'state',view:{id:node.id,path,type:node.type==='agent'?(path.length===1?'root':'subagent'):node.type},...(node.type==='agent'&&path.length===1?{topics:[],merged:[]}:{}),agents:[],bash:[],compaction:'idle',life:{type:'ready'},aborted:false,name:'t',levels:[],cwd:'/w',home:'/h',statuses:{},queue:{steering:[],followUp:[]},dialogs:[],sessionId:node.type==='agent'&&path.length>1?node.id:'s1',...extra});
        `;
function pushFollow(web: Page, body: string) {
  return webviewJS(web, '(()=>{' + followHelpers + body + ';return true})()');
}
async function assertCaptureWidth(web: Page, name: string, scenario: Scenario) {
        const key = name.startsWith("narrow-") ? name.slice(7) : name
        switch (scenario) {
        case "views":
            const narrow = viewport().width < 750
            const root = key == "subagent-root"
            const expectedPadding = root ? "54px" : (narrow ? "36px" : "40px")
            const padding = await webviewJS(web, "getComputedStyle(document.querySelector('#transcript')).paddingTop")
            equal(padding, expectedPadding, "View padding follows the current width")
            if (root) {
                const hidden = await webviewJS(web, "document.querySelector('#path').hidden")
                equal(hidden, true)
            } else {
                const bar = await webviewJS(web, "(()=>{const row=document.querySelector('#path > .ko-path-row'),box=row.getBoundingClientRect();return Math.abs(box.left)<.5&&Math.abs(box.top)<.5&&Math.abs(box.height-26)<.5&&Math.abs(box.right+document.querySelector('#path-topics').getBoundingClientRect().width-document.querySelector('#transcript').getBoundingClientRect().width)<.5})()")
                equal(bar, true, "The current width keeps the bar bounds and elision priority")
                if (key == "viewbar-overflow") {
                    const elision = await webviewJS(web, "document.querySelector('#path > .ko-path-row > .ko-path-more > button')!==null")
                    equal(elision, true, "The current width collapses middle ancestors without shortening their names")
                }
                if (key == "subagent-child" || key == "subagent-grandchild") {
                    const clear = await webviewJS(web, "(()=>{const first=document.querySelector('#items').firstElementChild;return !first||first.getBoundingClientRect().top>=document.querySelector('#path > .ko-path-row').getBoundingClientRect().bottom})()")
                    equal(clear, true, "The first item clears the view bar at the current width")
                    await assertBarDock(web)
                }
                if (key == "viewbar-menu") {
                    const menu = await webviewJS(web, "(()=>{const menu=document.querySelector('#path > .ko-popup'),box=menu.getBoundingClientRect();return box.top>=0&&box.bottom<=innerHeight&&box.left>=0&&box.right<=innerWidth})()")
                    equal(menu, true, "The view menu fits at the current width")
                }
            }
        break;
        case "agents":
            if (!(["agents-out", "agents-failed", "agents-jobs"].includes(key))) { return }
            const result = await webviewJS(web, "(()=>{const column=document.querySelector('#transcript'),edge=column.getBoundingClientRect().right-parseFloat(getComputedStyle(column).paddingRight),scroll=document.querySelector('#scroll').getBoundingClientRect();return Array.from(document.querySelectorAll('.user time,.transcript-run .ko-time')).every(time=>Math.abs(time.getBoundingClientRect().right-edge)<.5)&&Array.from(document.querySelectorAll('.user')).every(card=>{const r=card.getBoundingClientRect();return Math.abs(r.left-scroll.left)<.5&&Math.abs(r.right-Math.min(scroll.right,720))<.5&&Math.abs(card.querySelector('.t').getBoundingClientRect().left-scroll.left-parseFloat(getComputedStyle(card).paddingLeft))<.5})})()")
            equal(result, true, "Times and wells keep their column edges at the current width")
        break;
        case "userMarkdown":
            if (key == "user-markdown") {
                const markdown = await webviewJS(web, "(()=>{const user=document.querySelector('.user'),plain=Array.from(document.querySelectorAll('.user')).at(-1),assistant=document.querySelector('.assistant .ko-prose'),p=plain.querySelector('.ko-prose p'),u=user.querySelector('.t').getBoundingClientRect(),a=assistant.getBoundingClientRect(),well=plain.getBoundingClientRect(),time=plain.querySelector('time').getBoundingClientRect(),scroll=document.querySelector('#scroll').getBoundingClientRect(),font=parseFloat(getComputedStyle(p).fontSize),editor=getComputedStyle(document.querySelector('.cm-content'));return plain.querySelector('time').textContent==='14:32'&&user.querySelectorAll('ul li').length===2&&user.querySelectorAll('code').length===2&&user.querySelector('b')===null&&user.textContent.includes('<b>raw HTML stays text</b>')&&Math.abs(u.left-a.left)<.1&&Math.abs(u.right-a.right)<.1&&well.left===scroll.left&&well.right===Math.min(scroll.right,720)&&u.left-scroll.left===parseFloat(getComputedStyle(user).paddingLeft)&&getComputedStyle(p).marginTop==='0px'&&getComputedStyle(p).marginBottom==='0px'&&getComputedStyle(plain).paddingTop==='6px'&&getComputedStyle(plain).paddingBottom==='6px'&&Number.isInteger(well.height)&&Math.abs(time.top-p.getBoundingClientRect().top)<.1&&font===12&&parseFloat(editor.fontSize)===12&&Number.isInteger(parseFloat(editor.minHeight))})()")
                equal(markdown, true, "User Markdown geometry follows the current width")
            }

        break;
        case "completion": case "bang":
            const popup = await webviewJS(web, "document.querySelector('.koa-complete')!==null")
            if (popup == true) {
                try { await webviewUntil(web, completionFits); }
                catch (error) { throw new Error(String(error) + ' placement=' + JSON.stringify(await webviewJS(web, `(()=>{const popup=document.querySelector('.koa-complete');return {rect:popup?.getBoundingClientRect(),style:popup?.getAttribute('style'),viewport:[innerWidth,innerHeight]}})()`))); }
            }
        break;
        case "thinkingMarkdown":
            const styles = await webviewJS(web, "(()=>{const think=document.querySelector('.think'),pre=think.querySelector('pre'),heading=think.querySelector('h1'),style=getComputedStyle(think),code=getComputedStyle(pre);return style.maxHeight==='260px'&&style.whiteSpace==='normal'&&code.maxHeight==='none'&&code.overflowY==='hidden'&&code.color===style.color&&getComputedStyle(heading).fontSize===style.fontSize&&pre.getBoundingClientRect().height===57&&code.lineHeight==='19px'&&code.paddingTop==='0px'&&code.paddingBottom==='0px'&&code.borderTopWidth==='0px'&&code.borderBottomWidth==='0px'})()")
            equal(styles, true, "Thinking geometry follows the current width")
        break;
        case "composer":
            const fits = await webviewJS(web, "(()=>{const foot=document.querySelector('.ko-foot-cells'),field=document.querySelector('#field');return foot.scrollWidth<=foot.clientWidth&&foot.getBoundingClientRect().right<=field.getBoundingClientRect().right&&Math.abs(document.querySelector('#dock').getBoundingClientRect().bottom-innerHeight)<.1})()")
            equal(fits, true, "The footer fits its field and bottom edge at the current width")
        break;
        case "transcript": case "dialogs": case "controls": case "exit": case "failed": case "markdown": case "media": case "attachments": case "reveal": case "lightbox": case "questions": case "commands": case "notices": case "latest": case "sessions": case "jobs": case "paths":
            break
        }
    }
async function resizeKoa(web: Page, width: number, height: number) {
        await web.setViewportSize({ width: width, height: height })
        const viewportWidth = Number(viewport().width)
        await webviewUntil(web, `innerWidth===${viewportWidth}`)
        await koaMeasured(web, "#composer")
        await ready(web)
    }
async function settleKoa(web: Page, measured: boolean) {
        if (!(measured)) { return }
        await webviewJS(web, "new Promise((resolve,reject)=>{let previous,stable=0,frame;const timer=setTimeout(()=>{cancelAnimationFrame(frame);reject(Error('Koa capture did not settle'))},5000);function sample(){const cursor=document.querySelector('#prompt .cm-cursor')?.getBoundingClientRect();const state=JSON.stringify([document.querySelector('#scroll').scrollTop,document.querySelector('#dock').getBoundingClientRect().height,cursor?[cursor.x,cursor.y,cursor.width,cursor.height]:null]);stable=koaPendingFrames.size===0&&state===previous?stable+1:0;previous=state;if(stable>=2){clearTimeout(timer);resolve(true)}else frame=requestAnimationFrame(sample)}frame=requestAnimationFrame(sample)})")
    }
async function prepareCapture(name: string, scenario: Scenario, measured: boolean, latestText: string) {
        const web = requireValue(context.browser)
        await webviewJS(web, `(async()=>{${scenario == "reveal" ? "" : "for(let i=0;i<100&&document.querySelector('#items .hold');i++)await new Promise(resolve=>setTimeout(resolve,20));if(document.querySelector('#items .hold'))throw Error('hold deadline');document.getAnimations().filter(animation=>animation.animationName==='grow'&&animation.effect?.target?.closest('#items')).forEach(animation=>animation.finish());document.querySelectorAll('#items .grow').forEach(block=>block.classList.remove('grow'));"}await document.fonts.ready;await new Promise(resolve=>koaPaintFrame(()=>koaPaintFrame(resolve)));return true})()`)
        if (scenario == "dialogs") { await webviewUntil(web, "document.querySelector('.koa-tokens').textContent==='88k / 200k'&&document.querySelector('.koa-percent').textContent==='44%'") }
        const ordered = name == "questions-ordered" || name == "narrow-questions-ordered"
        const aboveBottom = scenario == "jobs" && name.includes("service")
        const top = scenario == "questions" || scenario == "media" || scenario == "lightbox" || scenario == "agents" || scenario == "composer" || scenario == "views"
        const viewportHeight = await webviewJS(web, "innerHeight")
        equal(viewportHeight, viewport().height, `The page fills the native webview at capture ${name}`)
        const viewportWidth = await webviewJS(web, "innerWidth")
        equal(viewportWidth, viewport().width, `The page fills the native webview width at capture ${name}`)
        const scrolledUp = scenario == "latest" || name.endsWith("fresh") // for Latest
        const initialScroll = top || aboveBottom ? "0" : scrolledUp ? "scroll.scrollTop" : "scroll.scrollHeight"
        const stopFollowing = top || aboveBottom
        await webviewJS(web, `(()=>{if(!document.querySelector('.lightbox')&&!document.querySelector('.koa-question')&&!document.querySelector('#exited:not([hidden])')&&document.querySelector('#picker').hidden)window.composer.focus();const scroll=document.querySelector('#scroll');if(${stopFollowing}){window.koaFollowEnabled=false;scroll.dispatchEvent(new WheelEvent('wheel',{deltaY:-1,bubbles:true}));}scroll.scrollTop=${initialScroll};if(${ordered})document.querySelectorAll('.assistant')[1].scrollIntoView({block:'start'});return true})()`)
        await webviewUntil(web, "(()=>{const dock=document.querySelector('#dock'),height=dock.getBoundingClientRect().height;return height>0&&Number.parseFloat(getComputedStyle(document.body).getPropertyValue('--dock-h'))===(dock.parentElement.id==='transcript'?0:height)})()")
        const latestAtTop = top || scenario == "latest" && name.endsWith("new")
        const scrollPosition = latestAtTop ? "0" : scrolledUp ? "scroll.scrollTop" : aboveBottom ? "0" : "scroll.scrollHeight"
        const dispatchScroll = scenario == "latest" || aboveBottom ? "scroll.dispatchEvent(new Event('scroll'));" : ""
        const scrollReady = latestAtTop ? "scroll.scrollTop===0" : scrolledUp ? "true" : aboveBottom ? "scroll.scrollTop===0&&scroll.scrollHeight>scroll.clientHeight" : "scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<1"
        if (scenario == "latest" && name.endsWith("reader")) {
            await webviewJS(web, "(()=>{const scroll=document.querySelector('#scroll'),dock=document.querySelector('#dock'),second=document.querySelector('[data-seq=\"13\"]'),third=document.querySelector('[data-seq=\"14\"]');if(!second||!third)throw Error('Missing latest arrivals');const edge=(second.getBoundingClientRect().top+third.getBoundingClientRect().top)/2;scroll.scrollTop+=edge-dock.getBoundingClientRect().top;scroll.dispatchEvent(new Event('scroll'));return true})()")
        }
        if (scenario == "latest" && name.endsWith("reader")) {
            const measure = "(()=>{const rows=[...document.querySelectorAll('#items>.row')].filter(row=>row.dataset.key!=='new'),at=rows.findIndex(row=>row.dataset.key==='t12.0'),row=rows[at],before=rows[at-1],text=row.querySelector('p').getBoundingClientRect(),unread=document.querySelector('#items>[data-key=\"new\"]');return {key:before.dataset.key,kind:before.className,gap:row.getBoundingClientRect().top-before.getBoundingClientRect().bottom,top:row.getBoundingClientRect().top+document.querySelector('#scroll').scrollTop,text:text.top+document.querySelector('#scroll').scrollTop,line:unread?unread.getBoundingClientRect().height:null,lineMid:unread?(r=>(r.top+r.bottom)/2)(unread.firstElementChild.getBoundingClientRect())+document.querySelector('#scroll').scrollTop:null}})()"
            const shown = await webviewJS<Record<string, unknown>>(web, measure)
            equal(shown.line, 0, 'The new-messages line has no height');
            near(Number(shown.gap), 14, .5, 'The new-messages line leaves the 14 px gap between two rows');
            near(Number(shown.lineMid), Number(shown.top) - 7, 1, 'The new-messages line is centred in the gap');
        }
        const latestLabel = JSON.stringify(latestText)
        const contentReady = scenario == "latest" ? `document.querySelector('.koa-chip-latest')?.getAttribute('aria-label')===${latestLabel}` : scenario == "jobs" ? "document.querySelectorAll('#jobv .ln').length>0&&!document.querySelector('.koa-chip-latest')" : "true"
        await webviewUntil(web, `(()=>{const scroll=document.querySelector('#scroll');if(${ordered}){document.querySelectorAll('.assistant')[1].scrollIntoView({block:'start'});return true}scroll.scrollTop=${scrollPosition};${dispatchScroll}return ${scrollReady}})()&&${contentReady}`)
        if (!top && !scrolledUp) {
            const separated = await webviewJS(web, `(()=>{const dock=document.querySelector('#dock'),items=document.querySelector('#items');
                if(dock.parentElement.id==='transcript')return dock.getBoundingClientRect().bottom<=items.getBoundingClientRect().top;
                const last=items.lastElementChild;return !last||last.getBoundingClientRect().bottom<=dock.getBoundingClientRect().top})()`)
            equal(separated, true, 'The composer does not cover transcript messages')
        }
        if (name.endsWith("queue")) {
            const order = await webviewJS(web, "(()=>{const queue=Array.from(document.querySelectorAll('#items .waiting')).at(-1),attachments=document.querySelector('#attachments'),field=document.querySelector('#field');return queue.getBoundingClientRect().bottom<=(attachments.hidden?field:attachments).getBoundingClientRect().top+.5})()")
            equal(order, true, "The queue precedes the attachment chips or draft")
        }
        await settleKoa(web, measured)
        await assertCaptureWidth(web, name, scenario)
        const columnAligned = await webviewJS(web, "(()=>{const column=document.querySelector('#transcript'),rect=column.getBoundingClientRect(),field=document.querySelector(document.body.classList.contains('jobmode')?'.koa-job-foot':'#field'),box=field.getBoundingClientRect(),style=getComputedStyle(field),edge=box.left+parseFloat(style.borderLeftWidth)+parseFloat(style.paddingLeft);return Math.abs(rect.left)<.5&&rect.width<=720.5&&Math.abs(edge-rect.left-parseFloat(getComputedStyle(column).paddingLeft))<=1.5})()")
        equal(columnAligned, true, "Transcript and composer share the left-aligned column")
        if (name.includes("marks")) {
            const aligned = await webviewJS(web, "(()=>{const times=['.assistant .message-time','.user time','.transcript-run>.ko-run-line .ko-time'].map(selector=>document.querySelector(selector));if(times.some(time=>!time))throw Error('Missing transcript time');const edges=times.map(time=>time.getBoundingClientRect().right);return Math.max(...edges)-Math.min(...edges)<1})()")
            equal(aligned, true, "Reply, user and run times share the text edge")
            await assertMessageTime(web)
        } else if (name == "lines") {
            await assertMessageTime(web)
        }
    }
async function driveComposer(web: Page, phases: string[], stamp: number, capture: (name: string) => Promise<void>, advance: () => Promise<void>) {
        for (const [index, captureName] of phases.entries()) {
            if (index > 0) {
                await webviewJS(web, "(()=>{const picker=document.querySelector('#picker');if(!picker.hidden)picker.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));window.composer.setText('');window.composer.resetCompletion();return true})()")
                await advance()
            }
            const name = captureName.replaceAll("narrow-foot-", "").replaceAll("foot-", "")
        const elapsed = name == "narrow" ? 754 : name == "toast-err" ? 62 : 12
        const offset = name == "toast" ? 60000 : name == "toast-err" ? 120000 : 0
        await webviewJS(web, `(()=>{Date.now=()=>${stamp + offset + 12000};return true})()`)
        if (name != "exited") { await advance() }
        await webviewJS(web, `(()=>{Date.now=()=>${stamp + offset + elapsed * 1000};return true})()`)
        if (name == "toast-err" || name == "narrow") { await advance() }
        if (name == "exited") { await webviewUntil(web, "!document.querySelector('#exited').hidden&&document.querySelector('#field').inert") }
        else if (name == "waiting") { await webviewUntil(web, "document.querySelector('#dialogs .koa-question')!==null&&document.querySelector('#field').inert") }
        else if (["working", "narrow", "toast-err"].includes(name)) {
            await webviewUntil(web, "!!document.querySelector('.koa-chip-work .ko-dots')")
        }
        if (name == "toast") {
            await openWorkedRuns(web);
            await webviewUntil(web, "document.querySelector('#items .step .notice')?.textContent.includes('Switched to claude-sonnet-5-5 · thinking medium')");
        } else if (name == "toast-err") {
            await webviewUntil(web, "document.querySelector('.nrow:has(.ko-notice-error)')?.textContent.includes('extension release: tap checkout is dirty')");
        }
        if (name == "editing") {
            await webviewJS(web, "(()=>{window.composer.setText('Make the sweep keep a start failure');footSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...footState,edit:{pane:'pane_2',editor:'nvim'}})}));return true})()")
            await webviewUntil(web, "document.querySelector('.koa-dock').title==='Editing in nvim'&&document.querySelector('.koa-dock > .ko-band').classList.contains('ko-band-off')&&document.querySelector('#field').inert")
        }
        if (name == "extras") { await webviewUntil(web, "document.querySelectorAll('.ko-foot-cells .koa-extra').length===2") }
        if (name == "picker") {
            await webviewJS(web, "(()=>{document.querySelector('#model').click();return true})()")
            await webviewUntil(web, "!document.querySelector('#picker').hidden")
            await webviewJS(web, "document.querySelector('#picker [role=listbox]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}))")
        }
        const facts = await webviewJS(web, "Math.abs(document.querySelector('#dock').getBoundingClientRect().bottom-innerHeight)<.1")
        equal(facts, true, "The composer stays at the bottom edge")
        await capture(captureName)
        }
        return
    }
async function driveJobs(web: Page, phases: string[], capture: (name: string) => Promise<void>) {
        for (const phase of phases) {
            await webviewJS(web, `(()=>{${pickView(phase === 'job-running' ? 'j7a1' : 'jm4w')}return true})()`);
            let ready: string;
            switch (phase) {
            case "job-running": ready = "document.querySelector('#path > .ko-path-row > .ko-path-crumb > [aria-current=page]')?.textContent==='make-verify'&&document.querySelector('.koa-job-state').textContent==='running'&&document.querySelector('#jobv').textContent.includes('test sidebar_breadcrumb_on_linux ... running')"
            break;
            case "job-service": ready = "document.querySelector('#path > .ko-path-row > .ko-path-crumb > [aria-current=page]')?.textContent==='main-watch'&&document.querySelector('#jobv .svc')?.textContent==='service'&&document.querySelector('.koa-job-state').textContent==='running'&&document.querySelector('#jobv').textContent.includes('Job rows open a log float')&&document.querySelectorAll('#jobv .ln').length===48"
            break;
            default:
                require(false, `No job phase condition for ${phase}`)
                throw Error("CapturePhase")
            }
            await webviewUntil(web, ready)
            if (phase === 'job-running') equal(await webviewJS(web, "document.querySelector('.koa-job-foot').textContent.includes('863 B')"), true, 'The running job foot shows its 863 B output size');
            await capture(phase)
        }
        return
    }
async function driveViews(web: Page, width: number, height: number, bar: boolean, pairedWidths: boolean, capture: (name: string) => Promise<void>, advance: () => Promise<void>) {
        const narrow = width < 750
        const prefix = (narrow ? "narrow-" : "") + (bar ? "viewbar-" : "subagent-")
        type Shape = { hidden: boolean; more: boolean; clipped: boolean; inset: boolean; fits: boolean; cur: number; anc: number[] };
        async function shape(): Promise<Shape> {
            const json = await webviewJS<Shape>(web, "(()=>{const host=document.querySelector('#path'),bar=host.querySelector(':scope > .ko-path-row'),box=bar.getBoundingClientRect();return {hidden:host.hidden,more:!!bar.querySelector(':scope > .ko-path-more'),cur:bar.querySelector(':scope > .ko-path-crumb > [aria-current=page]')?.getBoundingClientRect().width??0,clipped:bar.scrollWidth>bar.clientWidth+1.5,inset:Math.abs(box.left)<.5&&Math.abs(box.top)<.5&&Math.abs(box.height-26)<.5,fits:Math.abs(box.right-document.querySelector('#transcript').getBoundingClientRect().width+document.querySelector('#path-topics').getBoundingClientRect().width)<.5}})()")
            return json;
        }
        async function text(script: string): Promise<string> { return webviewJS<string>(web, script); }
        async function dock() {
            return await text("(()=>{const box=document.querySelector('#dock').getBoundingClientRect();return [box.top,box.bottom,box.height,innerHeight].join()})()")
        }
        async function followed() {
            await webviewUntil(web, "(()=>{const scroll=document.querySelector('#scroll');return scroll.scrollHeight-scroll.scrollTop-scroll.clientHeight<=1})()")
        }
        async function click(selector: string) {
            await webviewUntil(web, `document.querySelector(${JSON.stringify(selector)})!==null`)
            await webviewJS(web, `(()=>{document.querySelector(${JSON.stringify(selector)}).click();return true})()`)
        }
        if (bar) {
            await webviewJS(web, `(()=>{${pickView('00000000-0000-7000-8000-0000000000b7')}return true})()`);
            await webviewUntil(web, "document.querySelectorAll('#path > .ko-path-row > .ko-path-crumb:not(.ko-path-more) > button,#path > .ko-path-row > .ko-path-more > button').length>0&&document.querySelector('#path > .ko-path-row > .ko-path-crumb > [aria-current=page]').textContent==='@final-verification-pass'")
            const roomy = await shape()
            require(roomy.more && !roomy.hidden, "Middle ancestors shorten to one … button first")
            let lastSize = width
            for (const size of [width, 400, 280, 208, width]) {
                const previous = await webviewJS(web, "document.querySelector('#scroll').clientWidth")
                await web.setViewportSize({ width: size, height: 557 })
                if (size != lastSize) { await webviewUntil(web, `document.querySelector('#scroll').clientWidth!==${previous}`) }
                lastSize = size
                await webviewUntil(web, `innerWidth===${Number(size)}`)
                const now = await shape()
                require(now.inset && now.fits, `The path and topic slot fill the content measure at ${Number(size)}pt`)
            }
            await webviewUntil(web, `${koaIdle}`)
            await capture(prefix + "overflow")
            const before = await dock()
            await click("#path > .ko-path-row > .ko-path-more > button")
            await webviewUntil(web, "(()=>{const menu=document.querySelector('#path > .ko-popup');if(!menu)return false;const box=menu.getBoundingClientRect();return menu.querySelectorAll('[role=option]').length>=2&&box.top>=0&&box.bottom<=innerHeight&&box.left>=0&&box.right<=innerWidth})()")
            const after = await dock()
            equal(after, before, "The open menu does not move the dock")
            await capture(prefix + "menu")
            await webviewJS(web, "(()=>{document.querySelectorAll('#path > .ko-popup [role=option]')[1].click();return true})()")
            await webviewUntil(web, "document.querySelectorAll('#path > .ko-path-row > .ko-path-crumb > [aria-current=page]').length===1&&document.querySelector('#path > .ko-path-row > .ko-path-crumb > [aria-current=page]').textContent==='@layout-geometry-checker'&&!document.querySelector('#path > .ko-popup')")
            await capture(prefix + "return")
            return
        }
        async function assertBar(viewed: string, placeholder: string) {
            await webviewUntil(web, `!document.querySelector('#path').hidden&&document.querySelector('#path > .ko-path-row > .ko-path-crumb > [aria-current=page]').textContent===${JSON.stringify(viewed)}&&document.querySelector('#prompt .cm-placeholder')?.textContent!=='Loading…'`)
            await followed()
            const now = await shape()
            require(now.inset && now.fits && !now.clipped, "The bar fits the content measure and leaves room for the topic slot")
            const clear = await webviewJS(web, "(()=>{const first=document.querySelector('#items').firstElementChild;return !first||first.getBoundingClientRect().top>=document.querySelector('#path > .ko-path-row').getBoundingClientRect().bottom})()")
            equal(clear, true, "The first item starts below the bar on a fresh view")
            const padding = await text("getComputedStyle(document.querySelector('#transcript')).paddingTop")
            const currentNarrow = await webviewJS(web, "matchMedia('(max-width:750px)').matches")
            equal(padding, currentNarrow == true ? "36px" : "40px", "The transcript grows 26pt at the top while the bar shows")
            const hint = await text("document.querySelector('#prompt .cm-placeholder')?.textContent??''")
            equal(hint, placeholder, "The composer names the viewed agent")
        }
        await resizeKoa(web, width, height)
        const rootDock = await dock()
        const rootPadding = await text("getComputedStyle(document.querySelector('#transcript')).paddingTop")
        equal(rootPadding, "54px", "The root transcript clears the topic title in both forms")
        const rootBar = await webviewJS(web, "document.querySelector('#path').hidden&&!document.body.classList.contains('viewing')&&document.querySelector('#prompt .cm-placeholder')?.textContent==='Message koa…'")
        equal(rootBar, true, "The root view shows no bar and the composer keeps koa")
        await click(".assistant a.ko-mention")
        await assertBar("@reviewer", "Message @reviewer…")
        await assertBarDock(web)
        await capture(prefix + "child")
        await advance()
        await webviewUntil(web, `${koaWorking}`)
        const steer = await text("document.querySelector('#prompt .cm-placeholder')?.textContent")
        equal(steer, "Steer @reviewer…", "A working agent is steered")
        await capture(prefix + "working")
        await advance()
        await webviewUntil(web, `${koaIdle}`)
        const submitValue = JSON.stringify("/new")
        await webviewJS(web, `koaCall('prompt',{sessionId:document.body.dataset.sessionId,view:document.body.dataset.boundView,text:${submitValue},mode:'prompt',attachments:[],sendId:crypto.randomUUID()}).then(r=>r.status)`)
        await webviewUntil(web, "document.querySelector('.nrow:has(.ko-notice-warning)')?.textContent.includes(\"/new: only in @ko's view\")")
        await capture(prefix + "warning")
        await click(".assistant a.ko-mention")
        await assertBar("@checker", "Message @checker…")
        const path = await text("Array.from(document.querySelectorAll('#path > .ko-path-row > .ko-path-crumb > .ko-path-name')).map(node=>node.textContent).join(' › ')")
        equal(path, "@ko › @reviewer › @checker", "The path runs from the root to the viewed agent")
        await capture(prefix + "grandchild")
        await click("#path > .ko-path-row > .ko-path-back")
        await assertBar("@reviewer", "Message @reviewer…")
        await click("#path > .ko-path-row > .ko-path-crumb:not(.ko-path-more) > button")
        await webviewUntil(web, "document.querySelector('#path').hidden&&!document.body.classList.contains('viewing')&&document.querySelector('#prompt .cm-placeholder')?.textContent==='Message koa…'")
        await followed()
        const backPadding = await text("getComputedStyle(document.querySelector('#transcript')).paddingTop")
        equal(backPadding, "54px", "Returning to the root restores topic title spacing")
        const backDock = await dock()
        equal(backDock, rootDock, "The dock stays where it was")
        await capture(prefix + "root")
        return
    }
async function assertBarDock(web: Page) {
        const unchanged = await webviewJS(web, "(()=>{const bar=document.querySelector('#path'),hidden=bar.hidden,viewing=document.body.classList.contains('viewing'),dock=()=>{const r=document.querySelector('#dock').getBoundingClientRect();return JSON.stringify([r.top,r.bottom,r.height])},before=dock();try{bar.hidden=!hidden;document.body.classList.toggle('viewing',!viewing);return dock()===before}finally{bar.hidden=hidden;document.body.classList.toggle('viewing',viewing)}})()")
        equal(unchanged, true, "The bar does not move the dock within the same view")
    }
async function assertMessageTime(web: Page) {
        const result = await webviewJS(web, `(()=>{
          const times=[...document.querySelectorAll('#items .message-time')];if(!times.length)throw Error('Missing message time');
          return times.every(time=>{
            const stamp=time.getBoundingClientRect(),message=(time.closest('.ko-prose')??time.closest('.t')).getBoundingClientRect(),next=time.nextElementSibling;
            const box=next?.matches('pre,table,hr,.thumbs')?next:null,first=(box??time.parentElement).getBoundingClientRect();
            const baseline=document.createElement('i');baseline.style.cssText='display:inline-block;width:0;height:0';
            time.append(baseline);
            const timeBaseline=baseline.getBoundingClientRect().top;
            const content=box?.querySelector('code,th')??(box?null:time.parentElement);
            const walker=content&&document.createTreeWalker(content,NodeFilter.SHOW_TEXT);
            let text;
            while(text=walker?.nextNode())if(text.textContent.trim()&&!time.contains(text))break;
            if(text)text.before(baseline);
            const baselineMatches=!content||(text&&Math.abs(timeBaseline-baseline.getBoundingClientRect().top)<.5);
            baseline.remove();
            return baselineMatches&&Math.abs(stamp.right-message.right)<.5&&stamp.top<first.bottom&&stamp.bottom>first.top&&(!box||first.right<=stamp.left)&&
              (!box?.matches('.thumbs')||Math.abs(stamp.top-first.top)<.5);
          });
        })()`);
        equal(result, true, "Message times share the first line's baseline at the measure edge and do not overlap a scroll box");
    }
async function testKoaWebviewRevealTail() {
  const web=await scrollPage('dots','RevealTail','',true);
  await web.emulateMedia({reducedMotion:'reduce'});
  for(const appearance of ['light','dark'] as const) {
    await setTheme(appearance);
    const original=Array(80).fill('streaming').join(' '),revised=Array(45).fill('streaming').join(' ');
    await webviewJS(web,'(()=>{'+followHelpers+`push(view(root,[root],{turn:{since:1700000000000,from:0}}));push({type:'reset',epoch:'reveal-${appearance}',more:false,items:[{seq:0,at:0,revision:0,kind:'assistant',final:false,stop:'',error:'',blocks:[{type:'text',text:${JSON.stringify(original)}}]}]});return true})()`);
    await webviewUntil(web,"parseFloat(document.querySelector('.reveal')?.style.maxHeight)>0");
    const ending = () => webviewJS<number>(web, "document.querySelector('#items>[data-key=\"end\"]').getBoundingClientRect().top");
    const originalEnd = await ending();
    await context.pageSnapshot('reveal-landing'+appearance,'testKoaWebviewRevealTail()','#transcript',{top:0,left:0,bottom:0,right:0});
    await webviewJS(web,'(()=>{'+followHelpers+`push({type:'patch',seq:0,baseRevision:0,revision:1,final:false,stop:'',error:'',blocks:[{index:0,block:{type:'text',text:${JSON.stringify(revised)}}}]});return true})()`);
    await webviewUntil(web, `document.querySelector('#items>[data-key="end"]').getBoundingClientRect().top<${originalEnd}-1`);
    await context.pageSnapshot('reveal-revised'+appearance,'testKoaWebviewRevealTail()','#transcript',{top:0,left:0,bottom:0,right:0});
    await webviewJS(web,'(()=>{'+followHelpers+"push({type:'patch',seq:0,baseRevision:1,revision:2,final:true,stop:'stop',error:'',blocks:[]});return true})()");
    await webviewUntil(web,"!document.querySelector('.reveal')");
    requireLess(await ending(), originalEnd, 'The completed reply has no space from the original text');
    await context.pageSnapshot('reveal-complete'+appearance,'testKoaWebviewRevealTail()','#transcript',{top:0,left:0,bottom:0,right:0});
  }
}
async function testKoaWebviewTranscript() {
  const web = await scrollPage('dots', 'Transcript', '', true);
  await web.emulateMedia({ reducedMotion: 'reduce' });
  const at = 1700000000000;
  for (const appearance of ['light', 'dark'] as const) {
    await setTheme(appearance);
    for (const mode of ['main', 'open', 'bang', 'ann', 'odd', 'main-400']) {
      await web.setViewportSize({ width: mode === 'main-400' ? 400 : 960, height: 700 });
      const text = mode === 'ann' ? 'Should I push now, or wait for CI?' : 'The checks pass. The change is ready.\n\n- The transcript keeps its place.\n- The run has no frame.\n\n```ts\nconst ready = true;\n```';
      const block = { type:'tool', id:'check', name:'bash', args:{text:'{"command":"make verify"}'}, started:at, ended:at+2000, state:{type:'done',error:false,result:{text:'All checks pass.\nNo findings.',cut:0,images:[]}} };
      const thinking = {type:'thinking',text:mode === 'odd' ? 'Keep the scroll rule and the current words.' : 'The checks must cover the transcript.\n\n- Keep the scroll rule.\n- Keep the current words.',started:at,ended:at+2000};
      const edit = {...block,id:'edit',name:'edit',args:{text:JSON.stringify({path:'koa/page/page.ts',oldText:'const ready = false;',newText:'const ready = true;'})}};
      const blocks = mode === 'ann' ? [block,{type:'text',text}] : mode === 'odd' ? [thinking,{type:'text',text:'```ts\n' + Array.from({length:20},(_,index)=>'const line' + index + ' = true;').join('\n') + '\n```'}] : [thinking,edit,block,{type:'text',text}];
      const rows = [{seq:0,revision:0,at,kind:'user',final:true,text:'Verify the transcript and tell me what is left',images:[],attachments:[]}, {seq:1,revision:0,at,kind:'assistant',final:true,stop:'stop',error:'',blocks}];
      const extra = mode === 'ann' ? [{seq:2,revision:0,at,kind:'annotations',final:true,reply:{seq:1,block:1},annotations:[{type:'question',kind:'choice',range:[0,text.length],options:[[9,17],[22,33]]}]}] : mode === 'odd' ? [{seq:2,revision:0,at,kind:'failure',final:true,text:{text:'The provider is busy.',cut:0}},{seq:3,revision:0,at,kind:'failure',final:true,text:{text:'The provider refused the request.',cut:0}},{seq:4,revision:0,at,kind:'notice',final:true,customType:'note',from:'koa',text:'Reloaded'},{seq:5,revision:0,at,kind:'notice',final:true,customType:'note',from:'worker',text:'The transcript checks pass.\n\nThe current work is the transcript look.'}] : mode === 'bang' ? [{seq:2,revision:0,at,kind:'bash',final:true,command:'make verify',excludeFromContext:false,result:{output:{text:'All checks pass.\n212 tests passed.',cut:0},exit:0,cancelled:false,truncated:false}}] : [];
      await webviewJS(web, '(()=>{' + followHelpers + `window.composer.setText('');push(view(root,[root]));push({type:'reset',epoch:${JSON.stringify('transcript-'+mode+'-'+appearance)},more:false,items:${JSON.stringify([...rows,...extra])}});return true})()`);
      await webviewJS(web,"new Promise(resolve=>requestAnimationFrame(resolve))");
      await webviewUntil(web, "!!document.querySelector('.user.ko-band')&&!document.querySelector('#presentation')");
      if (mode === 'open') {
        await openWorkedRuns(web);
        await webviewJS(web, "document.querySelectorAll('.step>.ko-run-line[aria-expanded=\"false\"]').forEach(line=>line.click())");
        await webviewUntil(web, "!document.querySelector('.step:not(.no-detail)>.ko-run-line[aria-expanded=false]')");
      }
      if (mode === 'odd') {
        await webviewUntil(web, "document.querySelectorAll('.nrow').length===2&&document.querySelector('#items [data-key=r4] .transcript-run')");
        await openWorkedRuns(web);
        await webviewUntil(web, `Array.from(document.querySelectorAll('#items .step .notice'), node=>node.textContent).join('|')==='Reloaded|The transcript checks pass.'`);
        await webviewJS(web, "document.querySelector('#items .transcript-run .step>.ko-run-line').click()");
        await webviewUntil(web, "(()=>{const more=document.querySelector('.ko-more').getBoundingClientRect(),dock=document.querySelector('#dock').getBoundingClientRect();return more.top>=0&&more.bottom<=dock.top})()");
      }
      if (mode === 'ann') {
        await web.locator('.ko-option').first().click();
        await webviewUntil(web, "document.querySelector('.ko-option[aria-pressed=true]')!==null&&window.composer.text().startsWith('> Should I push now, or wait for CI?')");
      }
      await webviewUntil(web, "document.querySelector('.transcript-run .names.worked .dur')?.textContent==='2s'&&!document.querySelector('.hold,.grow')");
      await context.pageSnapshot(mode + appearance, 'testKoaWebviewTranscript()');
    }
  }
}

async function testKoaWebviewWorkedRun() {
  const web = await scrollPage('dots', 'WorkedRun', '', true);
  await web.emulateMedia({ reducedMotion: 'reduce' });
  await webviewJS(web, '(()=>{Date.now=()=>1700000012000;return true})()');
  for (const appearance of ['light', 'dark'] as const) {
    await setTheme(appearance);
    for (const mode of ['finished', 'failed', 'aborted', 'moment', 'long']) {
      const start = 1700000000000;
      const block = {type:'tool',id:'work',name:'bash',args:{text:'{"command":"make verify"}'},started:start,ended:start+(mode === 'long' || mode === 'aborted' ? 4320000 : 12000),state:{type:'done',error:mode === 'failed',result:{text:'Verification result',cut:0,images:[]}}};
      const item = mode === 'moment' ? {seq:1,revision:0,at:start,kind:'agent',final:true,direction:'in',from:{name:'palette'},text:{text:'No findings',cut:0},inbound:{form:'report'}} : {seq:1,revision:0,at:start,kind:'assistant',final:true,stop:mode === 'aborted' ? 'aborted' : 'stop',error:'',blocks:[block]};
      await webviewJS(web, '(()=>{' + followHelpers + `push(view(root,[root],{}));push({type:'reset',epoch:'worked-${mode}',more:false,items:[{seq:0,revision:0,at:${start},kind:'user',final:true,text:'Check the result',images:[],attachments:[]},${JSON.stringify(item)}]});return true})()`);
      await webviewUntil(web, "!!document.querySelector('#items .transcript-run>.ko-run-line')&&!document.querySelector('#presentation')");
      await webviewJS(web,"new Promise(resolve=>requestAnimationFrame(resolve))");
      const expected = mode === 'moment' ? 'Worked for 1s' : mode === 'aborted' ? 'Worked for 1h 12m · aborted' : mode === 'long' ? 'Worked for 1h 12m' : 'Worked for 12s';
      await webviewUntil(web, `document.querySelector('#items .transcript-run>.ko-run-line').textContent===${JSON.stringify('›' + expected)}&&document.querySelectorAll('#items .ko-dots').length===0`);
      await context.pageSnapshot(mode + appearance, 'testKoaWebviewWorkedRun()');
    }
  }
}
async function watchSentPaint(web: Page, findRow: string) {
  await webviewJS(web, `(()=>{const s=document.querySelector('#scroll'),lead=parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingTop);
    const oldKeys=new Set([...document.querySelectorAll('#items>.waiting')].map(row=>row.dataset.key));
    const frames=window.sentPaint=[];let frame;
    window.stopSentPaint=()=>{cancelAnimationFrame(frame);return frames};
    function sample(){const row=(${findRow});if(row)frames.push([row.offsetParent.getBoundingClientRect().top+parseFloat(row.style.top)-s.getBoundingClientRect().top,lead,s.scrollTop]);
      frame=requestAnimationFrame(sample)}
    frame=requestAnimationFrame(sample);return true})()`);
  return async () => {
    await webviewUntil(web, "window.sentPaint.length>=2");
    const frames = await webviewJS<number[][]>(web, 'window.stopSentPaint()');
    const bad = frames.find(([top, lead]) => Math.abs(top - lead) > 1);
    require(!bad, 'Sent row painted before landing: [top, lead, scrollTop]=' + JSON.stringify(bad));
  };
}
async function testKoaSendSlide() {
  const web = await scrollPage('scroll-follow', 'SendSlide');
  const push = pushFollow.bind(undefined, web);
  const newTopicFaults: string[] = [];
  for (const kind of ['new', 'new-feed', 'new-queued', 'idle', 'working', 'short', 'far', 'reduce', 'wheel', 'reset', 'far-strip',
    'short-strip', 'handled', 'slash', 'new-refused']) {
    await web.emulateMedia({ reducedMotion: kind === 'reduce' ? 'reduce' : 'no-preference' });
    const newTopic = kind.startsWith('new'), child = !newTopic, strip = kind.endsWith('-strip'), far = kind.startsWith('far');
    const queuedTopic = kind === 'new-queued';
    const count = kind.startsWith('short') ? 1 : far ? 160 : 20;
    const text = kind === 'slash' ? '/unknown-slide-check' : 'Slide check: ' + kind;
    const firstSlide = !['slash', 'reduce'].includes(kind);
    const state = child
      ? `view({id:'slide-child',name:'slide',type:'agent'},[root,{id:'slide-child',name:'slide',type:'agent'}],${kind === 'working' ? '{turn:{since:1700000012000,from:0}}' : '{}'})`
      : `view(root,[root],{topics:['aaaaaaaa','bbbbbbbb'].map((id,colour)=>({id,colour,archived:false,at:0})),
        ${queuedTopic ? "turn:{since:1700000012000,from:0,topics:['aaaaaaaa']}," : ''}})`;
    const history = `Array.from({length:${count}},(_,i)=>({kind:'user',seq:i,revision:0,at:1700000012000+i,final:true,text:'History ${kind} '+i,topic:${child ? 'undefined' : "'aaaaaaaa'"},images:[],attachments:[]}))`;
    await push(`push(${state});push({type:'reset',epoch:'slide-${kind}',more:false,items:${history}})`);
    await webviewUntil(web, `document.querySelector('#items').textContent.includes('History ${kind} ${far ? '' : count - 1}')&&` +
      (kind === 'working' ? "!document.querySelector('#field').inert&&!document.querySelector('#work').hidden" : koaIdle));
    const field = '#prompt', editor = web.locator(field + ' .cm-content');
    if (kind === 'slash') await web.route('**/complete', route => route.fulfill({ json: { type: 'prompt', from: 0, to: text.length, options: [] } }));
    await editor.fill(text, { timeout: 5000 });
    if (far) {
      await push('moveTo(200)');
      await webviewUntil(web, "document.querySelector('#scroll').scrollTop===200");
    }
    let sentState = state;
    const handled = kind === 'handled' ? Promise.withResolvers<void>() : undefined;
    await web.route('**/prompt', async route => {
      const { topic, sendId } = route.request().postDataJSON()[0];
      if (handled) await deadline('Release the handled send', 5, handled.promise);
      else await webviewUntil(web, '!!window.firstSendPaint');
      if (kind === 'slash' || kind === 'handled') { await route.fulfill({ json: { disposition: 'handled', action: { type: 'none' } } }); return; }
      if (kind === 'new-refused') { await route.fulfill({ status: 409, json: { error: 'Test refusal' } }); return; }
      if (newTopic) sentState = `({...${state},topics:[...${state}.topics,{id:${JSON.stringify(topic)},colour:2,archived:false,at:1700000012020}]})`;
      if (queuedTopic) {
        const prompt = JSON.stringify({ id: sendId, text, topic, attachments: [] });
        sentState = `({...${sentState},queue:{steering:[${prompt}],followUp:[]}})`;
        await route.fulfill({ json: { disposition: 'queued' } });
        await push(`push(${sentState})`);
        return;
      }
      if (kind === 'new') {
        await route.fulfill({ json: { disposition: 'started' } });
        await webviewUntil(web, 'window.promptAnswered');
      }
      const item = JSON.stringify({ kind: 'user', seq: count, revision: 0, at: 1700000012020, final: true, text, topic, sendId, images: [], attachments: [] });
      if (kind === 'reset') await push(`push({type:'reset',epoch:'slide-rebuilt',more:false,items:[...${history},${item}]})`);
      else {
        if (kind === 'working') await webviewUntil(web, 'window.slideFrames.length>=2');
        await push(`${newTopic ? `push(${sentState});` : ''}push({type:'item',item:${item}})`);
      }
      if (kind === 'new') return;
      if (kind === 'new-feed') await webviewJS(web, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))');
      else await webviewUntil(web, 'window.slideFrames.length>=2');
      await route.fulfill({ json: { disposition: kind === 'working' ? 'queued' : 'started' } });
    }, { times: 1 });
    const old = await webviewJS<{ scroll: number; field?: number }>(web, `(()=>{
      const s=document.querySelector('#scroll'),list=document.querySelector('#items'),field=${JSON.stringify(field)},text=${JSON.stringify(text)};
      const close=()=>document.querySelector(field)?.closest('#items>.row');
      const frames=window.slideFrames=[];let frame,timer;
      window.stripSlide=undefined;
      window.slideFinished=window.emptyNewTopic=window.promptAnswered=false;
      window.firstSendPaint=undefined;
      document.addEventListener('keydown',()=>requestAnimationFrame(()=>setTimeout(()=>{
        const row=[...list.children].find(r=>r.matches('.user,.waiting')&&r.textContent.includes(text));
        const editor=document.querySelector(field+' .cm-content')?.cloneNode(true);
        editor?.querySelectorAll('.cm-placeholder').forEach(el=>el.remove());
        window.firstSendPaint={row:!!row,slide:[...list.getAnimations(),...(row?.getAnimations()??[])].some(animation=>animation.playState==='running'),empty:!editor?.textContent,
          selection:document.querySelector('#dock').dataset.selection,earlier:!document.querySelector('#older').hidden};
      },0)),{capture:true,once:true});
      if(${kind === 'new'}){
        const fetchPrompt=window.fetch;
        window.fetch=async(url,options)=>{
          const response=await fetchPrompt(url,options);
          if(url==='/@rpc/koa-api/prompt'){
            window.fetch=fetchPrompt;
            const json=response.json.bind(response);
            response.json=async()=>{const body=await json();setTimeout(()=>{window.promptAnswered=true},0);return body};
          }
          return response;
        };
      }
      let firstAnimation;
      const box=el=>el?.getBoundingClientRect();
      const rowBox=row=>row&&[parseFloat(row.style.top),box(row).top,box(row).bottom,box(list).top];
      const chrome=()=>['#path-bar', '.ko-topics-line', '.koa-chip-latest', '#dock .koa-chip-work', '#dock'].map(sel=>{const el=document.querySelector(sel),r=box(el);return r&&[r.x,r.y,r.width,r.height]});
      window.stopSlide=()=>{cancelAnimationFrame(frame);clearTimeout(timer);return frames};
      const next=()=>{frame=requestAnimationFrame(()=>{timer=setTimeout(sample,0)})};
      function sample(){
        const row=[...list.children].find(r=>r.matches('.user,.waiting')&&r.textContent.includes(text));
        const selection=document.querySelector('#dock').dataset.selection;
        if(${newTopic}&&selection==='topic'&&!row)window.emptyNewTopic=true;
        if(row){
          const before=row.previousElementSibling, stack=['.koa-chips:has(.koa-chip-work,.koa-chip-latest)','#dock'].map(sel=>box(document.querySelector(sel))).filter(r=>r?.height>0);
          const draft=document.querySelector(field+' .cm-content')?.cloneNode(true);
          draft?.querySelectorAll('.cm-placeholder').forEach(el=>el.remove());
          const animations=${newTopic}?[...list.getAnimations(),...row.getAnimations()]:list.getAnimations(),animation=animations[0];
          if(animation&&!firstAnimation){
            firstAnimation=animation;
            animation.finished.then(()=>{window.slideFinished=true},()=>{window.slideFinished=true});
          }
          const title=document.querySelector('#topics>.ko-topics-line');
          frames.push({scroll:s.scrollTop,underline:title&&getComputedStyle(title,'::after').opacity,height:s.clientHeight,row:rowBox(row),before:rowBox(before),
            seq:row.dataset.seq, rect:[box(row).x,box(row).width,box(row).height],
            firstTop:Math.min(...[...list.children].filter(r=>box(r).bottom>box(s).top).map(r=>box(r).top)),
            edge:Math.min(...stack.map(r=>r.top)),reply:box(close())?.top,draft:draft?.textContent??'',chrome:chrome(),
            selection,lead:parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingTop),
            clock:animation&&animation===firstAnimation,waiting:row.classList.contains('waiting'),
            marker:list.hasAttribute('data-send-slide'),currentTime:animation?.currentTime,playState:animation?.playState,count:animations.length,
            left:parseFloat(getComputedStyle(list).getPropertyValue('--send-slide-left'))});
          if(${strip}&&frames.length>=2&&animation){
            animation.pause();window.stripSlide={animation,duration:animation.effect.getComputedTiming().duration,row};return;
          }
          if(${kind === 'wheel'}&&frames.length===2){
            s.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,bubbles:true}));s.scrollTop-=100;
          }
        }
        next();
      }
      next();
      return {scroll:s.scrollTop,field:box(close())?.top};
    })()`);
    let landed: { top: number; latest: boolean; room: number } | undefined;
    try {
      await editor.press('Enter', { timeout: 5000 });
      await webviewUntil(web, '!!window.firstSendPaint');
      const firstPaint = await webviewJS<{ row: boolean; slide: boolean; empty: boolean; selection?: string; earlier: boolean }>(web, 'window.firstSendPaint');
      equal([firstPaint.row, firstPaint.slide, firstPaint.empty], [kind !== 'slash', firstSlide, kind !== 'slash'], kind + ': first painted frame');
      if (newTopic) equal([firstPaint.selection, firstPaint.earlier], ['topic', false], kind + ': switches without earlier history');
      if (handled) {
        landed = await webviewJS(web, `({top:document.querySelector('#scroll').scrollTop,latest:!!document.querySelector('.koa-chip-latest'),room:document.querySelector('#room').getBoundingClientRect().height})`);
        require(landed && landed.room > 0, 'the local row makes room before the answer');
      }
    } finally { handled?.resolve(); }
    if (kind === 'slash') { await webviewUntil(web, 'window.composer.text()===""'); await webviewJS(web, 'window.stopSlide()'); continue; }
    if (landed) {
      await webviewUntil(web, `!document.querySelector('#items').textContent.includes(${JSON.stringify(text)})`);
      const after = await webviewJS<number[][]>(web, `(async()=>{const scroll=document.querySelector('#scroll'),frames=[];
        for(let i=0;i<3;i++)await new Promise(resolve=>requestAnimationFrame(()=>{
          frames.push([scroll.scrollTop,scroll.scrollHeight-scroll.clientHeight,document.querySelector('#room').getBoundingClientRect().height,
            Number(!!document.querySelector('.koa-chip-latest')),document.querySelectorAll('.new-messages').length,
            document.querySelector('#items').getAnimations().length,+!!window.composer.text()]);resolve();
        }));return frames;})()`);
      for (const [top, end, room, latest, unread, animation, draft] of after) {
        near(top, Math.min(landed.top, end), 1, 'a handled send clamps the landed position');
        equal([room, latest, unread, animation, draft], [0, +landed.latest, 0, 0, 0], 'a handled send removes only the local row and its room');
      }
      await webviewJS(web, 'window.stopSlide()'); continue;
    }
    if (kind === 'new-refused') {
      await webviewUntil(web, `window.composer.text()===${JSON.stringify(text)}&&document.querySelector('#dock').dataset.selection==='topic'` +
        `&&!document.querySelector('#items').textContent.includes(${JSON.stringify(text)})`);
      await webviewJS(web, 'window.stopSlide()'); continue;
    }
    if (strip) {
      await webviewUntil(web, '!!window.stripSlide');
      const images: Record<'light' | 'dark', Pixels[]> = { light: [], dark: [] };
      const tops: number[] = [];
      for (const part of [0, 0.5, 1]) {
        tops.push(await webviewJS<number>(web, `(async()=>{const {animation,duration,row}=window.stripSlide;
          await animation.ready;animation.currentTime=duration*${part};return row.getBoundingClientRect().top})()`));
        for (const theme of ['light', 'dark'] as const) {
          await setTheme(theme);
          images[theme].push(decode(await web.screenshot({ scale: 'css', timeout: 5000 })));
        }
      }
      require(tops[0] > tops[1] + 1 && tops[1] > tops[2] + 1, kind + ': distinct first, middle and last frames');
      for (const theme of ['light', 'dark'] as const) {
        const frames = images[theme], { width, height } = frames[0], columns = frames.length;
        const rgba = Buffer.alloc(columns * width * height * 4);
        for (const [column, frame] of frames.entries()) for (let y = 0; y < height; y++) {
          frame.rgba.copy(rgba, (y * columns + column) * width * 4, y * width * 4, (y + 1) * width * 4);
        }
        writeAsset(join(context.root, `build/koa-visual/output/send-slide-${kind}-${theme}.png`), encode({ width: width * columns, height, rgba }));
      }
      await setTheme('light');
      await push('push({type:"reset",epoch:"strip-end",more:false,items:[]})');
      continue;
    }
    const settled = kind === 'reduce' ? 'window.slideFrames.length>=3'
      : kind === 'reset' ? `window.slideFrames.some(frame=>frame.seq==='${count}'&&!frame.marker)`
      : 'window.slideFinished&&window.slideFrames.some(frame=>frame.marker&&frame.count>0)&&window.slideFrames.at(-1)?.marker===false&&window.slideFrames.at(-1).count===0&&window.slideFrames.at(-1).left===0';
    await webviewUntil(web, settled + (newTopic ? "&&window.slideFrames.at(-1).selection==='topic'" : ''));
    const frames = await webviewJS<{ scroll: number; underline?: string; height: number; row: number[]; before?: number[]; seq?: string; rect: number[];
      firstTop: number; edge: number; reply?: number; draft: string; chrome: unknown[];
      selection?: string; lead: number; clock?: boolean; waiting: boolean; left: number;
      marker: boolean; currentTime?: number; playState?: string; count: number }[]>(web, 'window.stopSlide()');
    const first = frames[0], last = requireValue(frames.at(-1)), offset = ([top, painted, , origin]: number[]) => painted - origin - top;
    const distance = offset(first.row);
    equal(first.draft, '', kind + ': the first frame clears the submitting editor');
    if (kind === 'reset') {
      for (const frame of frames.filter(frame => frame.seq === String(count))) near(offset(frame.row), 0, 1, 'reset does not restart the slide');
      continue;
    }
    if (kind === 'idle' || kind === 'new' || kind === 'new-feed') {
      const delivered = requireValue(frames.find(frame => frame.seq === String(count)));
      equal(first.seq, undefined, kind + ': starts with the local user row');
      for (const [i, edge] of first.rect.entries()) near(delivered.rect[i], edge, .5, kind + ': replacement keeps the row rect');
      near(delivered.row[0], first.row[0], .5, kind + ': replacement keeps the row layout top');
      if (newTopic) equal([delivered.scroll, delivered.underline, first.underline], [first.scroll, '0', '0'], kind + ': no title underline at the top');
    }
    if (kind === 'working') {
      const delivered = requireValue(frames.find(frame => !frame.waiting));
      equal(first.waiting, true, 'working: starts with the waiting row');
      equal(delivered.clock, true, 'working: delivery keeps the same animation');
      near(offset(delivered.row), distance * delivered.left, 1, 'working: delivery keeps the painted offset');
    }
    if (newTopic) {
      try {
        equal(first.selection, 'topic', kind + ': first paint is in the new topic');
        equal(await webviewJS(web, 'window.emptyNewTopic'), false, kind + ': no frame shows an empty new topic');
        equal(first.waiting, queuedTopic, kind + ': switch paints the sent row');
        require(first.row[1] < last.row[1] - 8, kind + ': starts near the Inbox composer and moves down to the landing');
        const runningAt = frames.findIndex(frame => frame.marker && frame.count === 1);
        require(runningAt !== -1 && frames.slice(runningAt + 1).some(frame => !frame.marker && frame.count === 0), kind + ': a frame without animation follows a running frame');
        if (kind === 'new-feed') context.log('SendSlide new-feed:', { edge: first.edge, distance, runningAt, frameCount: frames.length, lastCount: last.count, lastMarker: last.marker });
        let moved = false;
        for (const [i, frame] of frames.entries()) {
          equal(frame.selection, 'topic', kind + ': selection stays put');
          near(frame.scroll, first.scroll, 1, kind + ': scroll stays landed');
          near(frame.row[0], first.row[0], 1, kind + ': layout stays landed');
          require(frame.count <= 1 && (!frame.count || frame.clock && frame.playState === 'running'), kind + ': only one running animation');
          if (frame.currentTime !== undefined && i) require(frame.currentTime >= (frames[i - 1].currentTime ?? 0), kind + ': the clock never restarts');
          if (i) require(frame.row[1] >= frames[i - 1].row[1] - 1, kind + ': painted row moves down');
          if (moved) require(frame.row[1] > first.row[1] + 1, kind + ': never repeats the start');
          moved ||= frame.row[1] > first.row[1] + 1;
        }
        near(offset(last.row), 0, 1, kind + ': tail finishes at its landed top');
      } catch (error) { newTopicFaults.push(String(error)); }
      if (queuedTopic) require(!newTopicFaults.length, newTopicFaults.join('; '));
      continue;
    }
    near(first.row[0] + first.row[3], first.lead, 1, kind + ': sent row lands at the lead');
    for (const [i, frame] of frames.entries()) {
      near(frame.scroll, kind === 'wheel' && i >= 2 ? Math.max(0, first.scroll - 100) : first.scroll, 1, kind + ': landed scroll position');
      near(frame.row[0], last.row[0], 1, kind + ': final table top');
      if (frame.before && last.before) near(frame.before[0], last.before[0], 1, kind + ': previous row keeps its table top');
      if (kind !== 'wheel' || i < 2) equal(JSON.stringify(frame.chrome), JSON.stringify(first.chrome), kind + ': stationary chrome');
    }
    if (kind === 'reduce') {
      for (const frame of frames) {
        near(offset(frame.row), 0, 1, kind + ': no offset');
        if (frame.before) near(offset(frame.before), 0, 1, kind + ': no earlier row offset');
      }
      continue;
    }
    require(distance > 12, kind + ': first frame needs a slide: ' + JSON.stringify({ old, first, last }));
    near(first.row[2], first.edge, 1, kind + ': starts above the sending editor');
    if (kind !== 'new' && !queuedTopic) {
      const glide = Math.min(distance, first.scroll - old.scroll);
      near(offset(requireValue(first.before)), glide, 1, kind + ': previous row glides');
      if (kind === 'far') {
        require(first.scroll - old.scroll > 5 * first.height, 'far: cuts across the history');
        require(first.firstTop <= 1, 'far: rows cover the top of the view');
        for (const frame of frames) if (frame.before) near(offset(frame.before), offset(frame.row), 1, 'far: no seam between the two parts');
      }
    }
    if (kind === 'wheel') near(offset(frames[2].row), 0, 1, 'wheel ends the slide in the next frame');
    else {
      const end = requireValue(frames.find(frame => frame.left === 0));
      near(offset(end.row), 0, 1, kind + ': tail finishes at its landed top');
      if (end.before) near(offset(end.before), 0, 1, kind + ': glide finishes at its landed top');
    }
    for (const [i, frame] of frames.entries()) {
      if (kind === 'wheel' && i >= 2) break;
      if (i) require(frame.row[1] <= frames[i - 1].row[1] + 1, kind + ': painted row moves down');
      const previous = frames[i - 1]?.before;
      if (frame.before && previous) require(frame.before[1] <= previous[1] + 1, kind + ': previous row moves down');
    }
  }
}
async function testKoaWebviewPending() {
  const web = await scrollPage('dots', 'Pending');
  await web.emulateMedia({ reducedMotion: 'reduce' });
  const at = 1700000012000;
  const note = (seq: number, text: string, topic?: string) => ({ seq, at, revision: 0, kind: 'assistant', final: true, stop: 'stop', error: '',
    blocks: [{ type: 'text', text }], topic });
  const user = (seq: number, text: string, sendId?: string, topic?: string) => ({ seq, at, revision: 0, kind: 'user', final: true, text, sendId, topic,
    images: [], attachments: [] });
  const prompt = (id: string, text: string, topic?: string) => ({ id, text, attachments: [], topic });
  const push = pushFollow.bind(undefined, web);
  const child = (body: string) => push("const child={id:'pending-child',name:'review',type:'agent'};" + body);
  const state = (steering: readonly object[] = [], bash: object[] = []) => `push(view(child,[root,child],{queue:{steering:${JSON.stringify(steering)},followUp:[]},
    turn:{since:${at},from:99},bash:${JSON.stringify(bash)}}))`;
  const item = (row: object) => `push({type:'item',item:${JSON.stringify(row)}})`;
  const reset = (key: string, rows: object[]) => `push({type:'reset',epoch:'pending-${key}',more:false,items:${JSON.stringify(rows)}})`;
  const box = (key: string) => web.locator('#items > [data-key="' + key + '"]');
  const rect = async (key: string) => {
    const current = await box(key).boundingBox();
    if (!current) throw Error('Missing row ' + key);
    return current;
  };
  const still = async (key: string, before: Awaited<ReturnType<typeof rect>>) => {
    const after = await rect(key);
    for (const field of ['x', 'y', 'width', 'height'] as const) near(after[field], before[field], .5, key + ' keeps ' + field);
  };
  const stable = () => webviewJS(web, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))');
  const capture = async (name: string) => {
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(theme);
      await stable();
      await context.pageSnapshot(name + '-' + theme, 'testKoaWebviewPending()');
    }
  };
  const adjacent = async (above: string, below: string) => {
    const first = await rect(above), second = await rect(below);
    const gap = second.y - first.y - first.height;
    if (gap < -.5 || gap > 20) throw Error(above + ' and ' + below + ' have a gap of ' + gap);
  };
  await web.route('**/prompt', route => route.fulfill({ json: { disposition: 'queued' } }));
  const atLead = (key: string) => `(()=>{const row=document.querySelector('#items>[data-key="${key}"]'),s=document.querySelector('#scroll'),
    lead=parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingTop);
    return row&&Math.abs(row.getBoundingClientRect().top-s.getBoundingClientRect().top-lead)<=1})()`;
  const submit = async (text: string) => {
    const request = web.waitForRequest(req => new URL(req.url()).pathname === '/@rpc/koa-api/prompt');
    const check = await watchSentPaint(web, `[...document.querySelectorAll('#items>.waiting')]
      .find(row=>!oldKeys.has(row.dataset.key))`);
    const editor = web.locator('#prompt .cm-content');
    await editor.fill(text);
    await editor.press('Enter');
    const id: unknown = (await request).postDataJSON()[0].sendId;
    if (typeof id !== 'string') throw Error('Missing local send id');
    await check();
    await webviewUntil(web, atLead('s' + id));
    await stable();
    return id;
  };
  const delivery = async (id: string, keys: string[], deliver: () => Promise<unknown>) => {
    const before = await Promise.all(keys.map(rect));
    await deliver();
    await box('s' + id).locator('time').waitFor();
    await stable();
    for (const [i, key] of keys.entries()) await still(key, before[i]);
  };

  await child(state() + ';' + reset('tall', [
    note(0, 'The tests check the session, the pane and the status report.\n\n'.repeat(18)), user(1, 'Review the patch.'), note(2, 'I checked the change.'),
  ]));
  await box('t2.0').waitFor();
  const firstText = 'Also update the protocol.', middleText = 'Check the **changelog**, too.', lastText = 'Then run the tests.';
  const first = await submit(firstText), middle = await submit(middleText), last = await submit(lastText);
  const working = [prompt(first, firstText), prompt(middle, middleText), prompt(last, lastText)];
  const firstKey = 's' + first, middleKey = 's' + middle, lastKey = 's' + last;
  await child(state(working));
  await capture('waiting');
  await child(state(working, [{ id: 'check', command: 'make test', phase: 'running', started: at, output: { text: '', cut: 0 } }]));
  const workChip = web.locator('.koa-chip-work');
  await workChip.click();
  await webviewUntil(web, "document.querySelector('.koa-chip-steps')?.textContent.includes('make test')");
  await workChip.click();
  await web.mouse.move(0, 0);
  await capture('working');
  await workChip.click();
  await webviewUntil(web, "document.querySelector('.koa-chip-steps')?.textContent.includes('make test')");
  await child(state(working));
  await webviewUntil(web, "!document.querySelector('.koa-chip-steps')");
  await web.mouse.move(0, 0);
  await child(item(note(3, 'One more finding: the test needs a duplicate send.')));
  await box('t3.0').waitFor();
  await stable();
  await adjacent(lastKey, 't3.0');
  await capture('output');
  await box(lastKey).hover();
  await capture('hover');
  await web.mouse.move(0, 0);
  await delivery(first, ['t2.0', firstKey, middleKey, lastKey, 't3.0', 'end'], () => child(item(user(4, firstText, first))));
  await child(state(working.slice(1)));
  await capture('before-removal');
  const old = await rect(firstKey), removed = await rect(middleKey), next = await rect(lastKey), end = await rect('end');
  await child(state(working.slice(2)));
  await box(middleKey).waitFor({ state: 'detached' });
  await stable();
  await adjacent(firstKey, lastKey);
  near((await rect(firstKey)).y, old.y + next.y - removed.y, 1, 'Removing a row above the send keeps its anchor');
  await still(lastKey, next);
  await still('end', end);
  await capture('after-removal');

  await child(state() + ';' + reset('short', [user(0, 'Review the patch.')]));
  await box('u0').waitFor();
  await stable();
  const short = await submit(firstText), shortKey = 's' + short;
  await child(state([prompt(short, firstText)]));
   await adjacent('u0', shortKey);
  await capture('short-waiting');
  await child(item(note(1, 'I checked the change.')));
  await box('t1.0').waitFor();
  await stable();
  await adjacent(shortKey, 't1.0');
  await capture('short-output');
  await delivery(short, ['u0', shortKey, 't1.0', 'end'], () => child(item(user(2, firstText, short)) + ';' + state()));
  await adjacent('u0', shortKey);
  await capture('short-delivered');
  const second = await submit(lastText), secondKey = 's' + second;
  await child(state([prompt(second, lastText)]) + ';' + item(note(3, 'The regression test is ready.')));
  await box('t3.0').waitFor();
  await stable();
  await adjacent(shortKey, 't1.0');
  await adjacent('t1.0', secondKey);
  await adjacent(secondKey, 't3.0');
  await capture('interleaved');

  await web.unroute('**/prompt');
}

async function testKoaWebviewLogin() {
  const web = await scrollPage('dots', 'Login');
  await web.setViewportSize({ width: 760, height: 420 });
  const providers = ['Amazon Bedrock · amazon-bedrock', 'Ant Ling · ant-ling', 'Anthropic · anthropic ✓', 'Azure · azure', 'Baseten · baseten', 'Cerebras · cerebras', 'Cloudflare AI Gateway · cloudflare-ai-gateway', 'Cloudflare Workers AI · cloudflare-workers-ai', 'DeepSeek · deepseek', 'Fireworks · fireworks', 'GitHub Copilot · github-copilot ✓', 'Google · google', 'Google AI Ultra plan · google-ai-ultra', 'Google Vertex AI · google-vertex', 'Groq · groq', 'Hugging Face · huggingface', 'Kimi For Coding · kimi-coding', 'Meta · meta', 'MiniMax · minimax', 'MiniMax CN · minimax-cn', 'Mistral · mistral', 'Moonshot AI · moonshotai', 'Moonshot AI CN · moonshotai-cn', 'NVIDIA · nvidia', 'OpenAI · openai ✓', 'OpenAI Codex · openai-codex', 'OpenCode Go · opencode-go', 'OpenCode Zen · opencode', 'OpenRouter · openrouter', 'Qwen Token Plan Individual · qwen-token-plan-individual', 'Qwen Token Plan Individual CN · qwen-token-plan-individual-cn', 'Qwen Token Plan Team · qwen-token-plan', 'Qwen Token Plan Team CN · qwen-token-plan-cn', 'Radius · radius', 'Together · together', 'TypeSafe · typesafe', 'Vercel AI Gateway · vercel-ai-gateway', 'xAI · xai', 'Xiaomi · xiaomi', 'Xiaomi Token Plan AMS · xiaomi-token-plan-ams', 'Xiaomi Token Plan CN · xiaomi-token-plan-cn', 'Xiaomi Token Plan SGP · xiaomi-token-plan-sgp', 'Z.AI · zai', 'Z.AI Coding CN · zai-coding-cn'];
  const url = 'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A53692%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference&code_challenge=Zk3v&state=q8yT';
  let count = 0;
  const show = async (dialog: object) => {
    await pushFollow(web, `push(view(root,[root],{dialogs:[${JSON.stringify({ id: `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`, ...dialog })}]}))`);
    await webviewUntil(web, "!!document.querySelector('#dialogs .koa-question')");
  };
  const capture = async (name: string) => {
    for (const appearance of ['light', 'dark'] as const) {
      await setTheme(appearance);
      await context.pageSnapshot(`${name}-${appearance}`, 'testKoaWebviewLogin()', '#dock', { top: 0, right: 0, bottom: 0, left: 0 });   // the scroll position behind it is not the subject
    }
  };
  const height = () => web.locator('#dialogs').evaluate(node => node.getBoundingClientRect().height);
  const field = web.locator('#dialogs input'), rows = web.locator('#dialogs .ko-row'), list = { method: 'search', title: 'Log in to a provider', options: providers };
  const markedInView = () => web.locator('#dialogs .ko-list').evaluate(node => {
    const box = node.getBoundingClientRect(), row = node.querySelector('[aria-selected=true]')?.getBoundingClientRect();
    return !!row && row.top >= box.top - .5 && row.bottom <= box.bottom + .5;
  });
  await show(list);
  equal(await rows.count(), providers.length);
  await capture('list');
  const full = await height();
  near(await web.locator('#dialogs .ko-list').evaluate(node => node.getBoundingClientRect().height / (node.querySelector('.ko-row')?.getBoundingClientRect().height ?? 1)), 8, .1, 'The list shows eight rows');
  for (let step = 0; step < 12; step++) await web.keyboard.press('ArrowDown');
  equal(await markedInView(), true, 'The marked row stays in view');
  await rows.nth(11).click();
  equal(await field.evaluate(node => node === document.activeElement), true, 'A click on a row leaves the focus in the field');
  await web.keyboard.type('openai');
  equal(await rows.count(), 2);
  near(await height(), full, .5, 'The dock keeps its height while the user types');
  await capture('search');
  await web.keyboard.type('4');
  equal([await field.inputValue(), await rows.count()], ['openai4', 0]);
  near(await height(), full, .5, 'The dock keeps its height without a match');
  await show({ method: 'select', title: 'Select a snapshot', options: providers });
  for (let step = 0; step < 12; step++) await web.keyboard.press('ArrowDown');
  equal(await markedInView(), true, 'The marked row of a select stays in view');
  await show({ method: 'select', title: 'Select authentication method for Anthropic:', options: ['Sign in with an account', 'Sign in with an API key'] });
  await capture('method');
  await show({ method: 'paste', title: 'Log in to Anthropic', url, message: 'Complete login in your browser, or paste the authorization code / redirect URL here:', placeholder: 'http://localhost:53692/callback' });
  equal([await field.getAttribute('autocomplete'), await field.getAttribute('spellcheck')], ['off', 'false']);
  await capture('paste');
  await show({ method: 'secret', title: 'Enter OpenAI API key' });
  await field.fill('sk-proj-example-of-a-key');
  const attributes = ['type', 'autocomplete', 'spellcheck', 'autocorrect', 'autocapitalize'];
  equal(await field.evaluate((node, names) => names.map(name => node.getAttribute(name)), attributes), ['password', 'one-time-code', 'false', 'off', 'off']);
  await capture('key');
  await show({ method: 'browser', title: 'Log in to GitHub Copilot', url: 'https://github.com/login/device', message: 'Open the page and enter this code.', code: '8F43-6FCF' });
  await capture('device');
  await show({ method: 'wait', title: 'Log in to Anthropic', message: 'Waiting for Anthropic…' });
  await capture('wait');
  await web.setViewportSize({ width: 400, height: 420 });
  await show(list);
  await capture('narrow-list');
  await show({ method: 'paste', title: 'Log in to Anthropic', url, message: 'Complete login in your browser, or paste the authorization code / redirect URL here:', placeholder: 'http://localhost:53692/callback' });
  await capture('narrow-paste');
}
async function testKoaWebviewWorkLine() {
  const web = await scrollPage('dots', 'WorkLine', '', false, "(()=>{const timer=window.setTimeout;window.setTimeout=(fn,...args)=>{if(/^clock[0-9]*$/.test(fn.name)){window.workClock=fn;return 0}return timer(fn,...args)}})();");
  await web.emulateMedia({ reducedMotion: 'reduce' });
  const now = 1700000012000, start = now - 62000, at = (offset: number) => start + offset;
  const done = (id: string, name: string, args: object, from: number, to: number, error = false, text = 'ok') => ({ type: 'tool', id, name, args: { text: JSON.stringify(args) }, started: at(from), ended: at(to), state: { type: 'done', error, result: { text, cut: 0, images: [] } } });
  const running = (id: string, command: string, from: number) => ({ type: 'tool', id, name: 'bash', args: { text: JSON.stringify({ command }) }, started: at(from), state: { type: 'running' } });
  const item = (seq: number, blocks: object[], extra: object = {}) => ({ seq, revision: 0, at: at(seq), kind: 'assistant', final: true, stop: 'toolUse', error: '', blocks, ...extra });
  const items = [
    { seq: 0, revision: 0, at: at(-600000), kind: 'user', final: true, text: 'Make ko kill-server refuse while clients are attached.', images: [], attachments: [] },
    item(1, [{ type: 'thinking', text: 'Find the stop path', started: at(-599000), ended: at(-597000) }, done('b0', 'bash', { command: 'make build' }, -597000, -541000)]),
    item(2, [{ type: 'text', text: 'Earlier context of the session.\n\n'.repeat(16) + 'The stop now waits for the clients. `stop::begin` refuses while a client is attached, unless the request has `force`.' }], { stop: 'stop' }),
    { seq: 3, revision: 0, at: start, kind: 'user', final: true, text: 'Run the e2e suite and fix what fails.', images: [], attachments: [] },
    item(4, [{ type: 'thinking', text: 'The suite needs a build first', started: at(0), ended: at(3000) }, done('b1', 'bash', { command: 'make build' }, 3000, 44000), done('r1', 'read', { path: 'ko_e2e/src/stop.rs' }, 44000, 45000), done('b2', 'bash', { command: 'make e2e E2E=stop_' }, 45000, 57000, true, 'test stop_refuses ... FAILED')]),
    item(5, [done('e1', 'edit', { path: 'ko_server/src/stop.rs', oldText: 'a', newText: 'b' }, 57000, 58000)]),
    item(6, [running('b3', 'make e2e E2E=stop_ --nocapture', 58000), running('b4', 'make lint', 58000), running('b5', 'make verify', 58000)], { final: false, stop: '' }),
  ];
  const workingTopic = { id: fixtureTopic, name: 'Server shutdown compatibility and verification', colour: 2, archived: false, at: start };
  const state = (extra: object = {}) => `push(view(root,[root],${JSON.stringify({ topics: [workingTopic], turn: { since: start, from: 3, topics: [fixtureTopic] }, ...extra })}))`;
  const push = pushFollow.bind(undefined, web);
  const frames = (count = 3) => webviewJS(web, `new Promise(resolve=>{let left=${count};const step=()=>--left<=0?resolve(true):requestAnimationFrame(step);requestAnimationFrame(step)})`);
  const tops = () => webviewJS<Record<string, number>>(web, "Object.fromEntries([...document.querySelectorAll('#items>.row')].map(row=>[row.dataset.key,Math.round(row.getBoundingClientRect().top*100)/100]))");
  const height = (key: string) => webviewJS<number>(web, `document.querySelector('#items>[data-key="${key}"]')?.getBoundingClientRect().height??-1`);
  await push(`${state()};push({type:'reset',epoch:'work-line',more:false,items:${JSON.stringify(items)}})`);
  await web.setViewportSize({ width: 760, height: 420 });
  const chip = web.locator('.koa-chip-work'), latest = web.locator('.koa-chip-latest'), popup = web.getByRole('dialog', { name: 'Work steps' });
  const latestShown = "!!document.querySelector('.koa-chip-latest')";
  const open = "!!document.querySelector('.koa-chip-steps')";
  const closedReady = "!!document.querySelector('.koa-chip-work')&&!document.querySelector('.koa-chip-steps')";
  const timeInk = () => web.evaluate(() => {
    const time = document.querySelector('.koa-chip-time'), pill = time?.closest('.koa-chip-work');
    if (!time || !pill) return undefined;
    const probe = document.createElement('span');
    pill.append(probe);
    const expanded = pill.getAttribute('aria-expanded') === 'true';
    probe.style.color = expanded ? 'var(--ko-fg)' : 'var(--secondary)';
    const ink = { expanded, hover: pill.matches(':hover'), time: getComputedStyle(time).color, expected: getComputedStyle(probe).color };
    probe.remove();
    return ink;
  });
  const capture = async (name: string, ready: string) => {
    for (const appearance of ['light', 'dark'] as const) {
      await setTheme(appearance);
      await webviewUntil(web, ready + "&&!document.querySelector('#presentation')");
      const before = await timeInk();
      if (before && !before.expanded) {
        const { width, height } = viewport();
        await web.mouse.move(width - 1, height - 1);
      }
      await frames(2);
      const ink = await timeInk();
      if (ink) {
        if (!ink.expanded) equal(ink.hover, false, `${name}: the closed chip is at rest`);
        equal(ink.time, ink.expected, `${name}: the time uses the chip's ink`);
      }
      if (name === 'latest' && before) context.log(`WorkLine ${appearance}: time ink before moving the pointer`, before);
      await context.pageSnapshot(name + '-' + appearance, 'testKoaWebviewWorkLine()');
    }
  };
  const endGap = () => webviewJS<number>(web, "(()=>{const rows=[...document.querySelectorAll('#items>.row')].filter(row=>row.id!=='tail-slot'&&row.getBoundingClientRect().height>0),last=rows.reduce((a,b)=>a.getBoundingClientRect().bottom>b.getBoundingClientRect().bottom?a:b);return document.querySelector('.koa-dock > .ko-band').getBoundingClientRect().top-last.getBoundingClientRect().bottom})()");
  const edge = () => web.locator('.koa-dock-edge').evaluate(node => {
    const style = getComputedStyle(node, '::after');
    return [style.opacity, style.height, style.transitionDuration];
  });
  const extent = () => web.evaluate(() => {
    const scroll = document.querySelector('#scroll'), dock = document.querySelector('.koa-dock');
    return [scroll?.clientHeight, scroll?.scrollTop, dock?.getBoundingClientRect().top];
  });
  await webviewUntil(web, closedReady + "&&!document.querySelector('.koa-chip-latest')");
  await capture('closed', closedReady);
  const closed = await web.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect() ?? new DOMRect();
    const row = box('.koa-chip-work'), line = box('.koa-chips'), slot = box('#tail-slot');
    return { height: row.height, above: row.top - line.top, below: line.bottom - row.bottom, slot: slot.height,
      left: box('.koa-chip-work .ko-dots').left, draft: box('#prompt .cm-line').left,
      right: box('.koa-dock .ko-foot-cell:last-child').right, slotBottom: slot.bottom, lineBottom: line.bottom };
  });
  equal([closed.height, closed.above, closed.below, closed.slot], [22, 6, 6, 34], 'The 22px chip has two 6px gaps in the permanent reserve');
  near(closed.slotBottom, closed.lineBottom, .5, 'The slot meets the band');
  near(closed.left, closed.draft, .5, 'Dots start on the draft text edge');
  equal(await web.locator('#work').evaluate(node => getComputedStyle(node).webkitUserSelect), 'none');
  equal(await edge(), ['0', '17px', '0s'], 'The reversed edge is off at the end and does not animate in Reduce Motion');
  const before = await extent();
  await web.locator('#prompt .cm-content').focus();
  await chip.click();
  await webviewUntil(web, "document.querySelectorAll('.koa-work-step').length===8");
  equal(await chip.getAttribute('aria-expanded'), 'true');
  equal(await web.evaluate(() => document.activeElement?.classList.contains('cm-content')), true, 'Opening steps keeps composer focus');
  const closedBox = await chip.boundingBox(), popupBox = await popup.boundingBox();
  require(closedBox && popupBox);
  near(popupBox.x, closedBox.x, .5, 'The chip and popup share a left edge');
  near(closedBox.y - popupBox.y - popupBox.height, 4, .5, 'The popup has the shared popup gap');
  near(popupBox.height, 186, .5, 'Eight 22px rows plus padding and border');
  equal(await extent(), before, 'Opening steps does not move the chat or dock');
  await capture('open', open);
  const mark = await popup.locator('.koa-work-step').last().elementHandle();
  await webviewJS(web, `(()=>{Date.now=()=>${now + 1000};window.workClock();return true})()`);
  await webviewUntil(web, "document.querySelector('.koa-chip-work')?.getAttribute('aria-label')?.endsWith(', 1m 3s')");
  equal(await mark?.evaluate(node => node === document.querySelector('.koa-work-step:last-child')), true, 'A clock tick keeps the step nodes');
  await mark?.dispose();
  await webviewJS(web, `(()=>{Date.now=()=>${now};window.workClock();return true})()`);
  const aborts: string[] = [];
  web.on('request', request => { if (/\/(abort|stop)$/.test(new URL(request.url()).pathname)) aborts.push(request.url()); });
  await web.route('**/complete', route => route.fulfill({ json: { type: 'prompt', from: 0, to: 3,
    options: [{ kind: 'command', source: 'builtin', label: '/reload', insert: '/reload', matched: [0, 1, 2] }] } }));
  await web.keyboard.insertText('/re');
  await webviewUntil(web, open + "&&window.composer.text()==='/re'&&!!document.querySelector('.koa-complete')");
  await web.keyboard.press('Escape');
  await webviewUntil(web, closedReady + "&&!!document.querySelector('.koa-complete')");
  equal(await webviewJS(web, 'window.composer.text()'), '/re', 'Escape keeps the draft and completion');
  equal(aborts, [], 'Escape does not abort or stop work');
  await webviewJS(web, "(()=>{window.composer.setText('');return true})()");
  await web.unroute('**/complete');
  await push('moveTo(0)');
  await webviewUntil(web, latestShown);
  await capture('latest', latestShown);
  const reviewTopic = { id: B, name: 'Release checklist', colour: 1, archived: false, at: start };
  const joined = { id: 'cccccccc', name: 'Follow-up', colour: 3, archived: true, at: start };
  await push(state({ topics: [workingTopic, reviewTopic, joined], turn: { since: start, from: 3, topics: [fixtureTopic, B, joined.id] } }));
  await webviewUntil(web, "document.querySelector('.koa-chip-more')?.textContent==='+1'");
  equal(await web.locator('.koa-chip-topic').allTextContents(), [workingTopic.name, reviewTopic.name]);
  await push(state({ topics: [workingTopic, reviewTopic], turn: { since: start, from: 3, topics: [fixtureTopic, B] } }));
  await capture('two-topics', latestShown + "&&document.querySelectorAll('.koa-chip-topic').length===2&&!document.querySelector('.koa-chip-more')");
  await push(state());
  await webviewUntil(web, "document.querySelectorAll('.koa-chip-topic').length===1");
  equal(await edge(), ['1', '17px', '0s']);
  for (const [width, shown] of [[301, true], [299, false]] as const) {
    await web.setViewportSize({ width, height: 420 });
    await webviewUntil(web, `innerWidth===${width}&&${latestShown}`);
    const labels = await chip.evaluate(node => {
      const topics = node.querySelector('.koa-chip-topics'), name = node.querySelector('.koa-chip-topic');
      return { shown: !!topics && getComputedStyle(topics).display !== 'none', cut: !!name && name.scrollWidth > name.clientWidth };
    });
    equal(labels.shown, shown, 'Topic visibility uses the 300 design px threshold');
    if (shown) equal(labels.cut, true, 'Available space cuts the name, not the time or Latest');
    await capture(shown ? 'threshold-above' : 'threshold-below', latestShown);
  }
  await web.setViewportSize({ width: 760, height: 420 });
  const hit = await web.evaluate(() => {
    const left = document.querySelector('.koa-chip-work')?.getBoundingClientRect(), right = document.querySelector('.koa-chip-latest')?.getBoundingClientRect();
    if (!left || !right) return;
    return { gap: document.elementFromPoint((left.right + right.left) / 2, left.top + left.height / 2)?.closest('#scroll')?.id,
      right: document.querySelector('.koa-chip-latest > :last-child')?.getBoundingClientRect().right };
  });
  equal(hit?.gap, 'scroll', 'The space between the chips passes the pointer through');
  near(hit?.right ?? 0, closed.right, .5, 'Latest ink ends on the right text edge');
  await chip.click();
  await latest.click();
  await webviewUntil(web, closedReady + "&&!document.querySelector('.koa-chip-latest')");
  equal(await edge(), ['0', '17px', '0s']);
  const moreSteps = [
    ...Array.from({ length: 7 }, (_, index) => done('step-' + index, 'read', { path: 'verification/' + index + '/one-long-file-to-review.txt' }, 58000 + 100 * index, 58100 + 100 * index)),
    running('last', 'make verify final', 60000),
  ];
  const more = [...items.slice(0, -1), item(6, moreSteps, { final: false, stop: '' })];
  await push(`push({type:'reset',epoch:'work-many',more:false,items:${JSON.stringify(more)}})`);
  await chip.click();
  await webviewUntil(web, "document.querySelectorAll('.koa-work-step').length===13");
  const newestVisible = () => popup.evaluate(node => {
    const row = node.querySelector('.koa-work-step:last-child')?.getBoundingClientRect(), box = node.querySelector('.koa-work-viewport')?.getBoundingClientRect();
    return !!row && !!box && row.bottom <= box.bottom && row.top >= box.top;
  });
  equal(await newestVisible(), true, 'A long list opens on its newest step');
  const longAgent = 'verification-review-agent-with-a-name-that-is-sixty-four-bytes!!';
  const review = { ...running('review', 'check transcript', 60500), agent: { direction: 'out', to: { name: longAgent }, text: { text: 'Check the transcript', cut: 0 }, call: { tool: 'message', mode: 'message' } } };
  const reviewing = [...moreSteps, review];
  await push(`push({type:'item',item:${JSON.stringify(item(6, reviewing, { revision: 1, final: false, stop: '' }))}})`);
  const stepCount = "document.querySelectorAll('.koa-work-step').length===14";
  await webviewUntil(web, stepCount);
  equal(await newestVisible(), true, 'Appending a step keeps the newest row visible while following');
  await web.setViewportSize({ width: 299, height: 420 });
  equal(await popup.evaluate(node => {
    const row = node.querySelector('.koa-work-step:last-child'), name = row?.querySelector('.koa-work-name');
    const dots = row?.querySelector('.ko-dots')?.getBoundingClientRect(), box = node.getBoundingClientRect();
    return !!name && name.scrollWidth > name.clientWidth && !!dots && dots.width > 0 && dots.right <= box.right;
  }), true, 'A long agent name cuts before the live dots');
  const narrowChip = await chip.boundingBox(), narrowPopup = await popup.boundingBox();
  require(narrowChip && narrowPopup);
  near(narrowPopup.x, narrowChip.x, .5, 'The narrow popup shares the chip’s left edge');
  near(299 - narrowPopup.x - narrowPopup.width, 8, .5, 'The narrow popup keeps the shared right inset');
  await web.setViewportSize({ width: 760, height: 420 });
  await popup.hover();
  await web.mouse.wheel(0, -70);
  const scrolled = "document.querySelector('.koa-work-viewport')?.scrollTop<0";
  await capture('scrolled', stepCount + '&&' + scrolled);
  const clip = await popup.evaluate(node => {
    const box = node.getBoundingClientRect(), scroll = node.querySelector('.koa-work-viewport')?.getBoundingClientRect();
    const x = box.left + box.width / 2;
    return { top: (scroll?.top ?? 0) - box.top, bottom: box.bottom - (scroll?.bottom ?? 0),
      leaked: [box.top + 2, box.bottom - 2].some(y => document.elementFromPoint(x, y)?.closest('.koa-work-step')) };
  });
  equal(clip, { top: 5, bottom: 5, leaked: false }, 'The popup clips steps inside its border and fixed padding');
  const relativeTop = () => popup.evaluate(node => (node.querySelector('.koa-work-step')?.getBoundingClientRect().top ?? 0) - node.getBoundingClientRect().top);
  const beforeAppend = await relativeTop();
  const expanded = item(6, [...reviewing, running('newest', 'make verify newest', 61000)], { revision: 2, final: false, stop: '' });
  await push(`push({type:'item',item:${JSON.stringify(expanded)}})`);
  await webviewUntil(web, "document.querySelectorAll('.koa-work-step').length===15&&" + scrolled);
  near(await relativeTop(), beforeAppend, .5, 'New steps leave the popup reader on the same row');
  const update = { type: 'patch', seq: 6, baseRevision: 2, revision: 3, final: false, stop: '', error: '', blocks: [
    { index: reviewing.length, block: running('newest', 'make verify revised', 61000) },
  ] };
  await push(`push(${JSON.stringify(update)})`);
  await webviewUntil(web, "document.querySelector('.koa-work-step:last-child .koa-work-summary')?.textContent==='make verify revised'");
  await web.mouse.wheel(0, -1000);
  await webviewUntil(web, `(()=>{const port=document.querySelector('.koa-work-viewport'),oldest=port?.querySelector('.koa-work-step')?.getBoundingClientRect(),box=port?.getBoundingClientRect();return !!oldest&&!!box&&oldest.top>=box.top&&oldest.bottom<=box.bottom})()`);
  await push('moveTo(0)');
  await webviewUntil(web, latestShown + '&&' + open);
  const question = { id: '00000000-0000-4000-8000-000000000009', method: 'confirm', title: 'Continue verification?', message: 'A check failed.' };
  await push(state({ dialogs: [question] }));
  await capture('question', latestShown + "&&!!document.querySelector('.koa-question')&&!document.querySelector('.koa-chip-work,.koa-chip-steps')");
  equal(await edge(), ['1', '17px', '0s']);
  await push(`${state()};push({type:'reset',epoch:'work-line',more:false,items:${JSON.stringify(items)}})`);
  await webviewUntil(web, closedReady);
  if (await latest.count()) await latest.click();
  await setTheme('light');
  await push(state({ edit: { pane: 'editor', editor: 'nvim' } }));
  await webviewUntil(web, "!!document.querySelector('.koa-dock > .ko-band-off')");
  await chip.click();
  equal(await popup.count(), 0, 'The external editor owns clicks in the dock');
  await push(state());
  await webviewUntil(web, "!document.querySelector('.koa-dock > .ko-band-off')");
  const ended = items.map(value => value.seq === 6 ? item(6, [done('b3', 'bash', { command: 'make e2e E2E=stop_ --nocapture' }, 58000, 60000), done('b4', 'bash', { command: 'make lint' }, 58000, 60000), done('b5', 'bash', { command: 'make verify' }, 58000, 61000)], { stop: 'stop' }) : value);
  await push(`push({type:'item',item:${JSON.stringify(ended[6])}});push(view(root,[root]))`);
  await webviewUntil(web, "!!document.querySelector('#items [data-key=\"r4\"]')&&document.querySelector('#work').hidden");
  await frames();
  const chat = await web.evaluate(() => {
    const run = document.querySelector('#items [data-key="r4"] .transcript-run > .ko-run-line');
    const worked = run?.querySelector('.worked'), user = document.querySelector('#items [data-key="u3"]');
    const text = user?.querySelector('.ko-prose p'), time = user?.querySelector('.ko-time');
    if (!worked || !text || !time) throw Error('Missing transcript alignment sample');
    return { worked: worked.getBoundingClientRect().left, text: text.getBoundingClientRect().left, time: time.getBoundingClientRect().right };
  });
  near(chat.worked, closed.left, .5, 'Worked for starts at the text edge');
  near(chat.text, closed.left, .5, 'Chat text starts at the text edge');
  near(chat.time, closed.right, .5, 'Chat times end at the right text edge');
  context.log(`WorkLine transcript: ${JSON.stringify(chat)}`);
  const collapsed = await height('r4'), folded = web.locator('#items [data-key="r4"] .transcript-run>.ko-run-line');
  const priorText = await folded.textContent();
  await push(`push({type:'item',item:{seq:7,revision:0,at:${at(62000)},final:true,kind:'agent',direction:'in',from:{name:'reviewer'},text:{text:'No findings',cut:0},inbound:{form:'report'}}})`);
  await webviewUntil(web, `document.querySelector('#items [data-key="r4"] .ko-run-line')?.textContent!==${JSON.stringify(priorText)}`);
  equal(await web.locator('#items [data-key="r4"] .step').count(), 0, 'A collapsed run has no steps');
  equal(await height('r4'), collapsed, 'A collapsed run row that gains a step keeps its height');
  await folded.click();
  await webviewUntil(web, "document.querySelectorAll('#items [data-key=\"r4\"] .step').length===9");
  await folded.click();
  const verify = (id: string) => running(id, 'make verify', 70000), prose = Array.from({ length: 24 }, (_, index) => 'Paragraph ' + index + ' of the long reply that the reader reads below the open run.').join('\n\n');
  const parallel = item(9, [{ type: 'thinking', text: 'Run both checks', started: at(69000), ended: at(70000) }, verify('p1'), { ...verify('p2'), id: 'p2', args: { text: JSON.stringify({ command: 'make lint' }) } }, { type: 'text', text: 'Both checks run while I read the log.' }]);
  await push(`${state({ turn: { since: at(70000), from: 8, topics: [fixtureTopic] } })};push({type:'item',item:{seq:8,revision:0,at:${at(70000)},kind:'user',final:true,text:'Check the parallel case.',images:[],attachments:[]}});push({type:'item',item:${JSON.stringify(parallel)}});push({type:'item',item:${JSON.stringify(item(10, [{ type: 'text', text: prose }], { stop: 'stop' }))}})`);
  await webviewUntil(web, "!!document.querySelector('#items [data-key=\"r9\"]')&&!!document.querySelector('#items [data-key=\"t10.0\"]')");
  await web.locator('#items [data-key="r9"] .transcript-run>.ko-run-line').click();
  for (const index of [1, 2]) await web.locator('#items [data-key="r9"] .step>.ko-run-line').nth(index).click();
  await frames();
  const result = (id: string, command: string) => ({ ...done(id, 'bash', { command }, 70000, 80000, false, Array.from({ length: 30 }, (_, index) => 'line ' + index).join('\n')) });
  const grow = async (blocks: object[], revision: number, key: string, label: string) => {
    const before = (await tops())[key], size = await height('r9');
    await push(`push({type:'item',item:${JSON.stringify({ ...parallel, revision, blocks })}})`);
    await webviewUntil(web, `[...document.querySelectorAll('#items [data-key="r9"] .ko-run-output')].filter(pre=>pre.textContent.includes('line 29')).length===${revision}`);
    await frames(4);
    requireLess(size, await height('r9'), 'The open run grows');
    near((await tops())[key], before, 1, label);
  };
  await push("moveTo(document.querySelector('#items [data-key=\"t10.0\"]').offsetTop+document.querySelector('#items').offsetTop+document.querySelector('#transcript').offsetTop+20)");
  await frames(4);
  await grow([parallel.blocks[0], result('p1', 'make verify'), parallel.blocks[2], parallel.blocks[3]], 1, 't10.0', 'An open run that grows above the reader keeps the read row in place');
  await push("moveTo(document.querySelector('#items [data-key=\"u8\"]').offsetTop+document.querySelector('#items').offsetTop+document.querySelector('#transcript').offsetTop-40)");
  await frames(4);
  await grow([parallel.blocks[0], result('p1', 'make verify'), result('p2', 'make lint'), parallel.blocks[3]], 2, 'u8', 'An open run that grows below the reader keeps the read row in place');
  const fence = Array.from({ length: 30 }, (_, index) => 'fence line ' + index);
  await push(`${state({ turn: { since: at(90000), from: 11, topics: [fixtureTopic] } })};document.querySelector('.koa-chip-latest')?.click();push({type:'item',item:${JSON.stringify(item(11, [{ type: 'text', text: 'The log:\n\n```\n' }], { final: false, stop: '' }))}})`);
  for (let index = 0; index < fence.length; index++) {
    await push(`push({type:'patch',seq:11,baseRevision:${index},revision:${index + 1},final:false,stop:'',error:'',blocks:[{index:0,suffix:${JSON.stringify(fence[index] + '\n')}}]})`);
    await frames(2);
  }
  await webviewUntil(web, `document.querySelector('#items [data-key="t11.0"] pre')?.textContent.trimEnd().endsWith(${JSON.stringify(fence.at(-1))})`);
  await webviewJS(web, `new Promise((resolve,reject)=>{
    const row=document.querySelector('#items [data-key="t11.0"]');
    let previous='',stable=0,frame;
    const timer=setTimeout(()=>{cancelAnimationFrame(frame);reject(Error('The streaming fence did not settle'))},5000);
    function sample(){
      const reveal=row.querySelector('.reveal:not(.dormant)'),height=reveal?.getBoundingClientRect().height;
      const geometry=JSON.stringify([height,row.getBoundingClientRect().height,document.querySelector('#scroll').scrollTop]);
      stable=height>0&&geometry===previous?stable+1:0;previous=geometry;
      if(stable>=2){clearTimeout(timer);resolve(true)}else frame=requestAnimationFrame(sample);
    }
    frame=requestAnimationFrame(sample);
  })`);
  const streamed = await height('t11.0'), lines = await webviewJS<number>(web, "parseFloat(getComputedStyle(document.querySelector('#items')).getPropertyValue('--lh-code'))||parseFloat(getComputedStyle(document.querySelector('#items pre')).lineHeight)");
  requireLessEqual(await webviewJS<number>(web, "(()=>{const pre=document.querySelector('#items [data-key=\"t11.0\"] pre');const wrapper=pre.closest('.reveal');return Math.min(pre.getBoundingClientRect().height,wrapper?wrapper.getBoundingClientRect().height:Infinity)})()"), 15 * lines + 24, 'A streaming fence shows at most 15 lines');
  const revision = fence.length + 1, shorter = { type: 'text', text: 'The log:\n\n```\none\ntwo\n```\n' };
  const topInItems = () => webviewJS<number>(web, "parseFloat(document.querySelector('#items>[data-key=\"end\"]').style.top)");
  const endBefore = await topInItems();
  await push(`push({type:'patch',seq:11,baseRevision:${revision-1},revision:${revision},final:false,stop:'',error:'',blocks:[{index:0,block:${JSON.stringify(shorter)}}]})`);
  await webviewUntil(web, "document.querySelector('#items [data-key=\"t11.0\"] pre')?.textContent.trim()==='one\\ntwo'");
  await frames(2);
  const revised = await height('t11.0'), endRevised = await topInItems();
  requireLess(revised, streamed, 'A revised block loses its old height');
  near(endBefore - endRevised, streamed - revised, .5, 'The row under the revised block moves up by the same amount');
  await push(`push({type:'patch',seq:11,baseRevision:${revision},revision:${revision+1},final:true,stop:'stop',error:'',blocks:[]})`);
  await webviewUntil(web, "!document.querySelector('#items [data-key=\"t11.0\"] .reveal')");
  near(await topInItems(), endRevised, .5, 'The completed block keeps its natural size');
  const card = { id: 'bang', command: 'git status --short\nmore', excludeFromContext: false, started: now - 4000, phase: 'running', output: { text: '', cut: 0 } };
  const base = items.slice(0, 4);
  await push(`push(view(root,[root],${JSON.stringify({ bash: [card] })}));push({type:'reset',epoch:'work-running',more:false,items:${JSON.stringify(base.slice(0, 3))}})`);
  await capture('running', closedReady + "&&document.querySelector('.koa-chip-time')?.textContent==='4s'");
  await chip.click();
  await webviewUntil(web, "document.querySelector('.koa-work-summary')?.textContent==='git status --short'");
  near(await endGap(), 34, .5, 'Running: the last row ends 34 px above the band');
  const runningSlot = await height('end');
  const dockExtent = () => webviewJS(web, "[document.querySelector('.koa-dock > .ko-band').getBoundingClientRect().height,document.querySelector('#scroll').clientHeight]");
  const workingExtent = await dockExtent();
  await push(`push(view(root,[root]))`);
  await webviewUntil(web, "document.querySelector('#work').hidden");
  await frames(3);
  near(await endGap(), 34, .5, 'Idle: the last row still ends 34 px above the band');
  equal(await height('end'), runningSlot, 'The slot height is the same with and without work');
  equal(await dockExtent(), workingExtent, 'Hiding the work line does not resize the band or the scroller');
  await capture('idle', "document.querySelector('#work').hidden");
  await push('moveTo(0)');
  await capture('idle-latest', latestShown + "&&document.querySelector('#work').hidden");
  await latest.click();
  await setTheme('light');
  await push(`push(view(root,[root],${JSON.stringify({ turn: { since: start, from: 3, topics: [fixtureTopic] }, bash: [{ ...card, started: at(57500) }] })}));push({type:'reset',epoch:'work-mixed',more:false,items:${JSON.stringify([...items.slice(0, 5), item(5, [done('e1', 'edit', { path: 'ko_server/src/stop.rs', oldText: 'a', newText: 'b' }, 57000, 58000)])])}})`);
  await chip.click();
  await capture('mixed', "document.querySelectorAll('.koa-work-step').length===6&&document.querySelector('.koa-chip-steps').textContent.includes('!git status --short')");
  await chip.click();
  await web.setViewportSize({ width: 400, height: 420 });
  await push(`${state({ compaction: 'running', turn: { since: at(59000), from: 3, topics: [] } })};push({type:'reset',epoch:'work-compaction',more:false,items:${JSON.stringify([...items.slice(0, 3)])}})`);
  await capture('compaction', "document.querySelector('.koa-chip-word')?.textContent==='compacting'");
  await web.setViewportSize({ width: 760, height: 420 });
  const late = (state: 'running' | 'done') => item(4, [{ type: 'thinking', text: 'The suite needs a build first', started: at(0), ended: at(3000) }, state === 'running' ? running('l1', 'make e2e', 3000) : done('l1', 'bash', { command: 'make e2e' }, 3000, 50000)], state === 'running' ? { final: false, stop: '' } : {}), post = item(5, [{ type: 'text', text: 'The suite runs; meanwhile the stop path is clear.' }], { stop: 'stop' });
  await push(`push(view(root,[root],${JSON.stringify({ turn: { since: start, from: 3, topics: [fixtureTopic] } })}));push({type:'reset',epoch:'work-late',more:false,items:${JSON.stringify([...base, late('running'), post])}})`);
  await chip.click();
  await capture('late-before', "!!document.querySelector('#items [data-key=\"r4\"]')&&document.querySelector('.koa-work-step:last-child .ko-dots')");
  const lateHeight = await height('r4'), lateTops = await tops();
  await push(`push({type:'item',item:${JSON.stringify({ ...late('done'), revision: 1 })}})`);
  await capture('late-after', "!document.querySelector('.koa-chip-steps')&&document.querySelector('#items [data-key=\"r4\"] .ko-run-line')?.getAttribute('aria-expanded')==='false'");
  equal(await height('r4'), lateHeight, 'A late step joins the collapsed row: its height stays');
  equal(JSON.stringify(await tops()), JSON.stringify(lateTops), 'A late step joins: no row moves');
  await folded.click();
  await webviewUntil(web, "document.querySelectorAll('#items [data-key=\"r4\"] .step').length===2");
  await folded.click();
  await webviewJS(web, "(()=>{window.koaFocused=false;window.dispatchEvent(new Event('blur'));return true})()");
  await push(`push(view(root,[root]));push({type:'reset',epoch:'work-unread',more:false,items:[]})`);
  await frames(3);
  await push(`push({type:'item',item:${JSON.stringify(item(0, [{ type: 'text', text: 'A reply that arrived while the pane was away.' }], { stop: 'stop', post: { call: 'unread-first' } }))}});push({type:'unread',epoch:'work-unread',topics:[{topic:${fixtureTopicJSON},at:${at(-1)},count:1,first:0,newest:${at(0)}}]})`);
  await capture('unread-first', "!!document.querySelector('#items .ko-unread')");
  const first = await webviewJS<{ height: number; middle: number; top: number; row: number }>(web, "(()=>{const unread=document.querySelector('#items>[data-key=\"new\"]'),line=unread.firstElementChild.getBoundingClientRect(),items=document.querySelector('#items').getBoundingClientRect(),row=document.querySelector('#items>[data-key=\"t0.0\"]').getBoundingClientRect();return {height:unread.getBoundingClientRect().height,middle:(line.top+line.bottom)/2,top:items.top,row:row.top}})()");
  equal(first.height, 0, 'The first-row new-messages line has no height');
  equal(await webviewJS(web, "[document.querySelector('#scroll').scrollTop,document.querySelector('#topics').classList.contains('ko-topics-scrolled')].join()"), '0,false', 'A chat at its top shows no title rule');
  near(first.row, first.top, .5, 'The first row stays at the top of the items');
  near(first.middle, first.top - 7, 1, 'The first-row line is centred in the top padding');
  const alias = 'aaaaaaaa', target = 'bbbbbbbb';
  const postStep = { type: 'tool', id: 'post', name: 'post_message', args: { text: JSON.stringify({ topic: alias }), cut: 0 }, started: at(61000),
    post: { type: 'name', name: alias }, state: { type: 'running' } };
  const topics = [{ id: target, name: 'Protocol', colour: 1, archived: false }];
  const posted = [{ ...items[3], seq: 0, topic: target }, item(1, [postStep], { final: false, stop: '' })];
  await push(`push(view(root,[root],{topics:${JSON.stringify(topics)},merged:${JSON.stringify([[alias, target]])},turn:{since:${start},from:0,topics:[${JSON.stringify(target)}]}}));push({type:'reset',epoch:'work-post',more:false,items:${JSON.stringify(posted)}})`);
  const narrow = web.locator(topicPopupButton);
  if (await narrow.count()) await narrow.click({ timeout: 5000 });
  await web.locator('#topics .ko-topic', { hasText: 'Protocol' }).click({ timeout: 5000 });
  await chip.click();
  await capture('post', "document.querySelector('.koa-chip-steps .koa-work-summary')?.textContent==='Protocol'");
  await push(`const child={id:'pending-child',name:'review',type:'agent'};
    push(view(child,[root,child],{turn:{since:${start},from:3}}));
    push({type:'reset',epoch:'work-subagent',more:false,items:${JSON.stringify(items)}})`);
  await webviewUntil(web, closedReady + "&&!document.querySelector('.koa-chip-topics')&&document.querySelector('#path [aria-current=page]')?.textContent==='@review'");
  await chip.click();
  await capture('subagent', "document.querySelector('.koa-work-step:last-child .koa-work-summary')?.textContent==='make verify'");
  await chip.click();
  await web.setViewportSize({ width: 400, height: 420 });
  await capture('topicless', closedReady + "&&!document.querySelector('.koa-chip-topics')");
}
async function testKoaWebviewQuoteSelection() {
  const web = await scrollPage("scroll-follow", "QuoteSelection");
  await web.locator('#items .assistant pre').waitFor();
  await assertMessageTime(web);
  await context.pageSnapshot('reply-fence-first-light', 'testKoaWebviewQuoteSelection()', '.assistant:has(pre)', {top: 6, right: 6, bottom: 6, left: 6});
  const heights = await webviewJS(web, `(()=>[...document.querySelectorAll('.user,.assistant .ko-prose')].slice(0,2).map(message=>{
    const before=message.getBoundingClientRect(),clone=message.cloneNode(true);
    clone.style.cssText='position:absolute;visibility:hidden;width:'+before.width+'px';
    message.after(clone);
    try{clone.querySelector('.message-time').remove();return Math.abs(before.height-clone.getBoundingClientRect().height)<.5}finally{clone.remove()}
  }))()`);
  equal(heights, [true,true], 'A time does not add a line to the user or assistant prose');
  const quoted = await webviewJS<string>(web, `(() => {
    window.composer.setText('');
    window.composer.focus();
    const node = document.querySelector('#items .assistant p');
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const text = selection.toString();
    if(text.includes(node.querySelector('.message-time').textContent))throw Error('The quote includes the message time');
    if (!document.querySelector('#prompt').contains(document.activeElement)) throw Error('Composer lost focus before quote');
    window.__koQuoteSelection();
    return text;
  })()`);
  const caret = await webviewJS(web, `(() => {
    const selection = window.getSelection(), prompt = document.querySelector('#prompt');
    const range = selection.rangeCount === 1 ? selection.getRangeAt(0) : null;
    const tail = range?.cloneRange();
    if (tail) { tail.selectNodeContents(prompt); tail.setStart(range.endContainer, range.endOffset); }
    return { ranges: selection.rangeCount, collapsed: range?.collapsed ?? false, inside: !!range && prompt.contains(range.startContainer), atEnd: !!tail && tail.toString() === '' };
  })()`);
  equal(caret, { ranges: 1, collapsed: true, inside: true, atEnd: true }, 'The quote leaves one collapsed caret at the composer end');
  await web.keyboard.type('SENTINEL');
  equal(await webviewJS(web, 'window.composer.text()'), `> ${quoted}\n\nSENTINEL`);
  await web.setViewportSize({width: 448, height: 557});
  const draft = 'Start here\n> Quoted text\n> \n> - > This nested quote wraps through several lines so the selection has to stay to the right of both quote bars, even on continuation lines.\nEnd here';
  await webviewJS(web, `window.composer.setText(${JSON.stringify(draft)}, {anchor: 0, head: ${draft.length}})`);
  await webviewUntil(web, "document.querySelectorAll('#prompt .ko-draft-selection .cm-selectionBackground').length>=5");
  const geometry = await webviewJS<{line: number[]; text: number[][]; marks: number[][]}[]>(web, `(()=>{
    const marks=[...document.querySelectorAll('#prompt .ko-draft-selection .cm-selectionBackground')].map(mark=>mark.getBoundingClientRect());
    return [...document.querySelectorAll('#prompt .cm-quote-line')].map(line=>{
      const box=line.getBoundingClientRect(),range=document.createRange(),walk=document.createTreeWalker(line,NodeFilter.SHOW_TEXT),text=[];
      let leaf;while(leaf=walk.nextNode()){range.selectNodeContents(leaf);text.push(...[...range.getClientRects()].filter(rect=>rect.width>0));}
      const selected=marks.filter(mark=>mark.top<box.bottom-.5&&mark.bottom>box.top+.5);
      const rect=({left,top,right,bottom})=>[left,top,right,bottom];
      return {line:rect(box),text:text.map(rect),marks:selected.map(rect)};
    });
  })()`);
  require(geometry.length === 3 && new Set(geometry[2].text.map(rect => rect[1])).size >= 3, 'The nested quote wraps to at least three lines');
  require(geometry.every(({line, text, marks}) => {
    if (!marks.length || marks.some(mark => mark[0] < line[0] - .5)) return false;
    const last = text.at(-1);
    if (!last) return marks.length === 1 && Math.abs(marks[0][0] - line[0]) < .5 && Math.abs(marks[0][2] - line[0] - 2) < .5;
    return text.every(([left, top, right, bottom]) => marks.some(mark => mark[0] <= left + .5 && mark[2] >= right - .5 && mark[1] < bottom && mark[3] > top)) &&
      Math.abs(Math.max(...marks.filter(mark => mark[3] >= last[3] - .5).map(mark => mark[2])) - last[2]) < .5;
  }), 'Quote selection geometry: ' + JSON.stringify(geometry));
  const copied = await webviewJS(web, `(()=>{
    const transfer=new DataTransfer();
    document.querySelector('#prompt .cm-content').dispatchEvent(new ClipboardEvent('copy',{clipboardData:transfer,bubbles:true,cancelable:true}));
    return transfer.getData('text/plain');
  })()`);
  equal(copied, draft, 'Copy preserves quote markers and spaces');
  for (const theme of ['light', 'dark'] as const) {
    await context.setTheme(theme);
    await context.pageSnapshot('draft-selection-' + theme, 'testKoaWebviewQuoteSelection()', '#prompt', {top: 6, right: 6, bottom: 6, left: 6});
  }
  const thumb = await image(browser, 120, 80, 0x2f6fd6, 0x8b3fc9, 'Attachment');
  await web.route(url => url.pathname.endsWith('/@rpc/koa-files/attachment') && JSON.parse(url.searchParams.get('a') ?? '[]')[0]?.id === 'quote-image', route => route.fulfill({ contentType: 'image/png', body: thumb }));
  const prompts = [
    {id: 'files', text: '', attachments: [{kind: 'file', id: 'notes', name: 'notes.md', path: '/work/notes.md', size: 12}]},
    {id: 'thumbnail', text: '', attachments: [{kind: 'image', id: 'quote-image', name: 'image.png', path: '/work/image.png', size: thumb.length,
      mimeType: 'image/png', width: 120, height: 80}]},
  ];
  const waiting = {queue: {steering: prompts, followUp: []}};
  const delivered = prompts.map(({id, ...prompt}, seq) => ({...prompt, kind: 'user', seq, at: 1700000012000, final: true, revision: 0, sendId: id, images: []}));
  const push = pushFollow.bind(undefined, web);
  await webviewJS(web, "window.composer.setText('')");
  await push(`push({type:'reset',epoch:'attachment-only',more:false,items:[]});push(view(root,[root],${JSON.stringify(waiting)}))`);
  await webviewUntil(web, "document.querySelectorAll('#items .waiting').length===2&&!!document.querySelector('.waiting .thumb img')");
  await assertMessageTime(web);
  const rows = `(()=>[...document.querySelectorAll('#items .user')].map(row=>{
    const content=row.querySelector('.paths,.thumbs'),band=row.getBoundingClientRect(),top=content.getBoundingClientRect().top;
    if(row.querySelector('.ko-prose')||Math.abs(top-band.top-parseFloat(getComputedStyle(row).paddingTop))>=.5)throw Error('An attachment-only row has space above its content');
    return band.height;
  }))()`;
  const before = await webviewJS(web, rows);
  await push(`${delivered.map(item => `push({type:'item',item:${JSON.stringify(item)}})`).join(';')};push(view(root,[root]))`);
  await webviewUntil(web, "document.querySelectorAll('#items .user time').length===2&&!document.querySelector('#items .waiting')");
  await assertMessageTime(web);
  equal(await webviewJS(web, rows), before, 'Delivery keeps the file-only and thumbnail-only row heights');
  await webviewJS(web, "document.querySelector('.user .thumb img').decode().then(()=>true)");
  for (const theme of ['light', 'dark'] as const) {
    await context.setTheme(theme);
    await context.pageSnapshot('attachment-only-' + theme, 'testKoaWebviewQuoteSelection()', '#items', {top: 6, right: 6, bottom: 6, left: 6});
  }
}
async function testKoaWebviewViewSwitchAtomic() {
        const web = await scrollPage('views', 'ViewSwitchAtomic')
        await web.locator('#items a[data-view]').click();
        await webviewUntil(web, "!document.querySelector('#path').hidden&&document.querySelector('#items').textContent.includes('Reader row')");
        await webviewJS(web, `(()=>{window.koaFollowEnabled=false;const s=document.querySelector('#scroll');s.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,bubbles:true}));s.scrollTop=1000;s.dispatchEvent(new Event('scroll'));return true})()`)
        await webviewJS(web, `new Promise((resolve,reject)=>{let previous,stable=0;const end=performance.now()+5000;function sample(){const s=document.querySelector('#scroll'),rows=[...document.querySelectorAll('#items>[data-seq]')];const row=rows.find(row=>row.getBoundingClientRect().bottom>0);const current=JSON.stringify([s.scrollTop,row?.dataset.seq,row?.getBoundingClientRect().top]);stable=current===previous?stable+1:0;previous=current;if(stable===4){window.atomicAnchor={row:row.dataset.seq,top:row.getBoundingClientRect().top};resolve()}else if(performance.now()>end)reject(Error('Reader anchor did not settle'));else requestAnimationFrame(sample)}requestAnimationFrame(sample)})`)
        await web.locator('#path > .ko-path-row > .ko-path-back').click()
        await webviewUntil(web, "document.querySelector('#path').hidden&&document.querySelector('#items').textContent.includes('Review the sidebar')&&" + koaIdle)
        await webviewJS(web, `(()=>{
          window.atomicFrames=[];window.atomicSampling=true;
          window.atomicSample=()=>{const root=document;const s=root.querySelector('#scroll'),dock=root.querySelector('#dock'),bar=root.querySelector('#path');const row=[...root.querySelectorAll('#items>[data-seq]')].find(row=>{const r=row.getBoundingClientRect();return r.bottom>0&&r.top<dock.getBoundingClientRect().top});return {scope:root.querySelector('[data-session-id]')?.getAttribute('data-session-id')??document.body.dataset.sessionId,row:row?.getAttribute('data-seq'),top:row?.getBoundingClientRect().top,bar:[bar.hidden,bar.getBoundingClientRect().height],dock:[dock.getBoundingClientRect().top,dock.getBoundingClientRect().height],text:row?.textContent}};
          window.atomicBefore=atomicSample();function frame(){atomicFrames.push(atomicSample());if(atomicSampling)requestAnimationFrame(frame)}requestAnimationFrame(frame);document.querySelector('#items a[data-view="00000000-0000-7000-8000-0000000000a1"]').click();return true})()`)
        await webviewUntil(web, "document.querySelector('#items').inert")
        await webviewJS(web, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
        const held = await webviewJS(web, "atomicFrames.every(frame=>JSON.stringify(frame)===JSON.stringify(atomicBefore))")
        if (!held) context.log('ViewSwitchAtomic held', await webviewJS(web, "JSON.stringify({before:atomicBefore,frames:atomicFrames.slice(0,3)})"))
        await webviewJS(web, "fetch('/replay/release',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'atomic-history'})}).then(r=>r.status)")
        equal(held, true, 'The held history keeps the complete old presentation')
        await webviewJS(web, `new Promise((resolve,reject)=>{const end=performance.now()+5000;function sample(){if(!document.querySelector('#items').inert&&!document.querySelector('#path').hidden)resolve();else if(performance.now()>end)reject(Error('Switch commit deadline'));else requestAnimationFrame(sample)}sample()})`)
        await webviewJS(web, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{atomicSampling=false;resolve()})))")
        const result = await webviewJS(web, `(()=>{const changed=atomicFrames.filter(frame=>frame.scope!==atomicBefore.scope);let changes=0,previous=atomicBefore.scope;for(const frame of atomicFrames){if(frame.scope!==previous)changes++;previous=frame.scope}return changes===1&&changed.length>0&&changed.every(frame=>frame.row===atomicAnchor.row&&Math.abs(frame.top-atomicAnchor.top)<=1)})()`)
        equal(result, true, 'Exactly one nonempty presentation change keeps the saved reader offset '+JSON.stringify(await webviewJS(web, '({anchor:atomicAnchor,before:atomicBefore,frames:atomicFrames.filter(frame=>frame.scope!==atomicBefore.scope)})')))
    }
async function testKoaWebviewReloadKeepsView() {
        const web = await scrollPage("scroll-follow", "ReloadKeepsView")
        await web.emulateMedia({ reducedMotion: "reduce" });
        await webviewJS(web, "(async()=>{" + followHelpers + "await until(()=>gap()<=1);moveTo(400);await until(()=>Math.abs(s.scrollTop-400)<=1);window.composer.setText('draft after reload');return true})()")
        await webviewUntil(web, "!!document.querySelector('#items>[data-seq=\"0\"]')&&" + koaIdle)
        const before = await webviewJS<number>(web, "document.querySelector('#items>[data-seq=\"0\"]').getBoundingClientRect().top")
        await Promise.all([
            web.waitForEvent('load'),
            webviewJS(web, "scrollSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'reload'})}))"),
        ])
        await webviewUntil(web, "window.composer&&window.composer.text()==='draft after reload'&&Math.abs((document.querySelector('#items>[data-seq=\"0\"]')?.getBoundingClientRect().top??Infinity)-(" + before + "))<=1&&" + koaIdle)
        const after = await webviewJS<number>(web, "document.querySelector('#items>[data-seq=\"0\"]').getBoundingClientRect().top")
        near(after, before, 1, "Reload keeps the reader row offset")
    }
async function testKoaWebviewSendFollows() {
  const web = await scrollPage('scroll-follow', 'SendFollows');
  const lead = (seq: number) => `(()=>{const s=document.querySelector('#scroll'),row=document.querySelector('#items>[data-seq="${seq}"]'),
    inset=parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingTop);
    return row&&Math.abs(row.getBoundingClientRect().top-s.getBoundingClientRect().top-inset)<1})()`;
  const capture = async (name: string, ready: string) => {
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(theme);
      await webviewUntil(web, ready + '&&' + koaIdle);
      await context.pageSnapshot(name + '-' + theme, 'testKoaWebviewSendFollows()');
    }
  };
  const submit = async (text: string) => {
    await webviewJS(web, `(()=>{window.composer.setText(${JSON.stringify(text)});window.composer.focus();return true})()`);
    await web.keyboard.press('Enter');
    await webviewUntil(web, "window.composer.text()===''&&" + koaIdle);
    await advanceReplay(web);
  };
  const check = await watchSentPaint(web, 'document.querySelector("#items>[data-seq=\\"2\\"]")');
  await web.route('**/prompt', async route => {
    const response = await route.fetch();
    await advanceReplay(web);
    await webviewUntil(web, "window.sentPaint.length>=2");
    await route.fulfill({ response });
  }, { times: 1 });
  await webviewJS(web, "(()=>{window.composer.setText('Show the next turn here.');window.composer.focus();return true})()");
  await web.keyboard.press('Enter');
  await webviewUntil(web, "window.composer.text()===''&&" + koaIdle);
  await check();
  await capture('sent', lead(2) + "&&parseFloat(document.querySelector('#room').style.height)>100");
  await advanceReplay(web);
  await capture('output', lead(2) + "&&document.querySelector('#items>[data-seq=\"3\"]')&&parseFloat(document.querySelector('#room').style.height)>0");
  await advanceReplay(web);
  await webviewUntil(web, lead(2) + "&&!!document.querySelector('.koa-chip-latest')");
  await advanceReplay(web);
  await webviewUntil(web, "document.querySelector('#items').textContent.includes('Short history.')&&" + koaIdle);
  await submit('A short turn.');
  await capture('short', lead(1) + "&&parseFloat(document.querySelector('#room').style.height)>100");
  const second = await watchSentPaint(web, '[...document.querySelectorAll("#items>.user")].find(row=>row.textContent.includes("One more turn."))');
  const position = () => webviewJS<number[]>(web, "[document.querySelector('#scroll').scrollTop,document.querySelector('#room').getBoundingClientRect().height]");
  const before = await position();
  await webviewJS(web, "window.composer.setText('One more turn.')");
  await web.keyboard.press('Enter');
  await webviewUntil(web, "window.composer.text()===''&&" + koaIdle);
  await second();
  const landed = await position();
  require(landed[0] > before[0] && landed[1] > 100, 'The local row lands and makes room before the feed row');
  await advanceReplay(web);
  await webviewUntil(web, '!!document.querySelector(\'#items>[data-seq="2"]\')');
  equal(await position(), landed, 'The feed row keeps the landed scroll position and room');
  await advanceReplay(web);
  const run = '#items>[data-seq="3"] .transcript-run', header = run + '>.ko-run-line';
  await web.locator(header + '[aria-expanded="false"]').waitFor();
  await webviewUntil(web, "!document.querySelector('#items').hasAttribute('data-send-slide')");
  equal(await webviewJS(web, lead(2)), true, 'The short reply keeps the sent row at the lead');
  const sample = `()=>({sent:document.querySelector('#items>[data-seq="2"]').getBoundingClientRect().top,
    header:document.querySelector(${JSON.stringify(header)}).getBoundingClientRect().top,
    room:document.querySelector('#room').getBoundingClientRect().height})`;
  const onFrame = () => webviewJS<{ sent: number; header: number; room: number }>(web,
    `new Promise(resolve=>requestAnimationFrame(()=>resolve((${sample})())))`);
  const toggle = async (open: boolean) => {
    await web.locator(header).click();
    await web.locator(header + `[aria-expanded="${open}"]`).waitFor();
    await web.locator(run + ' .step').waitFor({ state: open ? 'visible' : 'hidden' });
    return onFrame();
  };
  const folded = await onFrame();
  require(folded.room > 0, 'The short reply leaves send room');
  const expanded = await toggle(true);
  const change = JSON.stringify({ folded, expanded });
  near(expanded.sent, folded.sent, 1, 'Expanding work keeps the sent row: ' + change);
  near(expanded.header, folded.header, 1, 'Expanding work keeps the header: ' + change);
  require(expanded.room > 0 && expanded.room < folded.room, 'Expanding work uses part of the send room: ' + change);
  await toggle(false);
  const viewport = web.viewportSize();
  require(viewport, 'The fixture has a fixed viewport');
  const { width, height } = viewport;
  const shrink = Math.ceil(expanded.room), scrollHeight = "document.querySelector('#scroll').clientHeight";
  const resizedHeight = await webviewJS<number>(web, scrollHeight) - shrink;
  await webviewJS(web, `(()=>{
    const scroller=document.querySelector('#scroll');
    const observer=new ResizeObserver(()=>{
      if(scroller.clientHeight!==${resizedHeight})return;
      observer.disconnect();requestAnimationFrame(()=>{window.sendResizeRendered=true});
    });
    observer.observe(scroller);
  })()`);
  await web.setViewportSize({ width, height: height - shrink });
  await webviewUntil(web, 'window.sendResizeRendered===true');
  equal(await webviewJS(web, lead(2)), true, 'Resize keeps the sent row at the lead');
  const tight = await onFrame();
  require(tight.room > 0, 'The collapsed header leaves room in the resized view');
  const filled = await toggle(true);
  const boundary = JSON.stringify({ tight, filled });
  equal(filled.room, 0, 'Expanding work fills the remaining room: ' + boundary);
  near(filled.sent, tight.sent, 1, 'Filling the room keeps the sent row: ' + boundary);
  near(filled.header, tight.header, 1, 'Filling the room keeps the header: ' + boundary);
  const restored = await toggle(false);
  near(restored.sent, tight.sent, 1, 'Collapsing work keeps the sent row');
  near(restored.room, tight.room, 1, 'Collapsing work restores the send room');
  const frames = await webviewJS<number[]>(web, '(async()=>{' + followHelpers + `
    pick('paint-job');await until(()=>!document.querySelector('#jobv').hidden,3000);
    const heights=[];for(let n=0;n<4;n++)heights.push(await new Promise(resolve=>requestAnimationFrame(()=>resolve(
      document.querySelector('#jobv').hidden?null:document.querySelector('#room').getBoundingClientRect().height))));
    return heights.filter(height=>height!==null);
  })()`);
  require(frames.length>0&&frames.every(height=>height===0), 'Job inherited the chat room: '+JSON.stringify(frames));
}
async function testKoaWebviewScrollbarJumpMountsHistory() {
        const web = await scrollPage( "scroll-follow", "testKoaWebviewScrollbarJumpMountsHistory")
        const result = await webviewJS<{ atEnd: number; rows: number; usable: boolean; top: number; start: number; viewport: number }>(web, "(async()=>{" + followHelpers + `          const sentence='The quick brown fox jumps over the lazy dog and keeps running across the field. ';
          const history=Array.from({length:1600},(_,i)=>({kind:'assistant',seq:i,revision:0,at:Date.now(),final:true,blocks:[{type:'text',text:'Row '+i+' '+sentence.repeat(4)}],stop:'stop',error:''}));
          const diagnostics=()=>{const list=document.querySelector('#items'),font=getComputedStyle(list);return{viewport:[innerWidth,innerHeight,devicePixelRatio],scroll:[s.scrollHeight,s.scrollTop,s.clientHeight],rows:list.querySelectorAll(':scope > [data-seq]').length,estimatedRowHeight:parseFloat(font.lineHeight),font:{family:font.fontFamily,size:font.fontSize,lineHeight:font.lineHeight},ko:window.ko}};
          push(view(root,[root]));push({type:'reset',epoch:'jump',more:false,items:history});
          await until(()=>gap()<=1&&document.querySelector('#items [data-seq="1599"]'));
          await new Promise((resolve,reject)=>{let previous='',stable=0,frame;const timer=setTimeout(()=>{cancelAnimationFrame(frame);reject(Error('History geometry did not settle: '+previous+' gap='+(s.scrollHeight-s.scrollTop-s.clientHeight)+' diagnostics='+JSON.stringify(diagnostics())))},5000);function sample(){const current=JSON.stringify([s.scrollHeight,s.scrollTop,s.clientHeight,document.querySelector('#items').getBoundingClientRect().height]);stable=current===previous&&s.scrollTop>20*s.clientHeight&&gap()<=1?stable+1:0;previous=current;if(stable>=2){clearTimeout(timer);resolve()}else frame=requestAnimationFrame(sample)}frame=requestAnimationFrame(sample)});
          const rows=()=>document.querySelectorAll('#items > [data-seq]').length;
          const usable=()=>{const box=s.getBoundingClientRect(),limit=dock.getBoundingClientRect().top;return [...document.querySelectorAll('#items > [data-seq]')].some(row=>{const rect=row.getBoundingClientRect();return rect.height>0&&rect.bottom>box.top&&rect.top<limit&&[...row.querySelector('p')?.childNodes??[]].filter(node=>node.nodeName!=='TIME').map(node=>node.textContent).join('').startsWith('Row ')})};
          const start=s.scrollTop,viewport=s.clientHeight,atEnd=rows();
          moveTo(Math.max(0,start-40*viewport));
          await until(()=>usable()&&s.scrollTop<start-20*viewport,20000);
          return {atEnd,rows:rows(),usable:usable(),start,top:s.scrollTop,viewport,diagnostics:diagnostics()};
        })()
        `, 60)
        context.log(result)
        requireLess(result.atEnd, 60, JSON.stringify(result))
        requireLess(result.rows, 60, JSON.stringify(result))
        equal(result.usable, true, JSON.stringify(result))
        requireLess(result.top, result.start - 20 * result.viewport, JSON.stringify(result))
    }
async function testKoaWebviewPaintRestore() {
  const selection = { type: 'topic', topic: 'bbbbbbbb' }, anchor = { key: 'u6', seq: 6, offset: -20 };
  const memory = { topics: [['s1', selection]], scroll: { positions: [{ scope: { type: 'root', view: 's1', sessionId: 's1', selection },
    anchor, epoch: 'paint-restore' }] } };
  const setup = `history.replaceState(${JSON.stringify(memory)},'');
    Object.defineProperty(document.fonts,'ready',{configurable:true,value:new Promise(()=>{})});
    window.restoreFrames=[];let frame;const originalFetch=window.fetch;
    const historyGate=Promise.withResolvers();window.releaseHistory=historyGate.resolve;
    window.restoreRequests=[];
    window.fetch=async(path,options)=>{const {pathname}=new URL(path,location.href);window.restoreRequests.push(pathname);
      if(pathname==='/@rpc/koa-api/rows')await historyGate.promise;return originalFetch(path,options)};
    function sample(){const items=document.querySelector('#items'),s=document.querySelector('#scroll'),target=document.querySelector('#items>[data-key="u6"]');
      if(items?.querySelector('[data-seq]')&&getComputedStyle(items).visibility!=='hidden')restoreFrames.push([document.querySelector('#transcript').dataset.topicColour,
        target?target.getBoundingClientRect().top-s.getBoundingClientRect().top:null]);frame=requestAnimationFrame(sample)}
    window.stopRestoreFrames=()=>{cancelAnimationFrame(frame);return restoreFrames};frame=requestAnimationFrame(sample)`;
  const web = await context.start(browser, 'scroll-follow', 'PaintRestore', replayRoot(), { width: 1080, height: 620 }, [paneFocus, setup]);
  await webviewUntil(web, 'restoreRequests.includes("/@rpc/koa-api/rows")');
  await webviewJS(web, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  equal(await webviewJS(web, 'restoreRequests.includes("/view")'), false, 'The topic restores without a view request');
  equal(await webviewJS(web, 'JSON.stringify(restoreFrames)'), '[]', 'No message paints before its anchor loads');
  await webviewJS(web, 'releaseHistory()');
  await webviewUntil(web, 'restoreFrames.length>=2');
  const frames = await webviewJS<[string, number | null][]>(web, 'stopRestoreFrames()');
  require(frames.every(([topic, top]) => topic === '1' && top !== null && Math.abs(top - anchor.offset) <= 1),
    'Only the requested topic at its saved anchor may paint: ' + JSON.stringify(frames));
}
async function testKoaWebviewPaintAtomic() {
  const web = await scrollPage('scroll-follow', 'PaintAtomic', '', false, visualApp());
  await web.setViewportSize({ width: 1080, height: 620 });
  const faults = await webviewJS<string[]>(web, '(async()=>{' + followHelpers + `
    const faults=[],frames=async sample=>{const values=[];for(let n=0;n<5;n++)values.push(await new Promise(resolve=>requestAnimationFrame(()=>resolve(sample()))));return values};
    const check=(name,samples,bad,ready=()=>true)=>{if(samples.some(bad)||!samples.some(ready))faults.push(name+': '+JSON.stringify(samples))};
    const a='aaaaaaaa',b='bbbbbbbb',topics=[{id:a,record:'topic/aaaaaaaa',name:'Alpha',colour:0,archived:false},{id:b,record:'topic/bbbbbbbb',name:'Beta',colour:1,archived:false}];
    const choose=colour=>void window.koaPick(colour==='all'?'':topics[Number(colour)].record);
    const rows=Array.from({length:64},(_,seq)=>({kind:'user',seq,revision:0,at:1,final:true,topic:seq>=42?b:a,text:'Row '+seq,images:[],attachments:[]}));
    const reset=more=>push({type:'reset',epoch:'paint-audit',items:rows,more});
    push(view(root,[root],{topics}));reset(false);await frames(gap);choose('0');
    await frames(gap);document.querySelector('.koa-chip-latest')?.click();await frames(gap);
    choose('all');
    check('Inbox switches the composer into the transcript at the top',await frames(()=>[document.querySelector('#dock').dataset.selection,s.scrollTop,document.querySelector('#dock').parentElement.id]),
      x=>x[0]==='all'&&(x[1]!==0||x[2]!=='transcript'),x=>x[0]==='all');
    choose('0');await frames(gap);document.querySelector('.koa-chip-latest')?.click();await frames(gap);
    reset(true);
    check('earlier control while following',await frames(()=>[document.querySelector('#older').hidden,gap()]),x=>!x[0]&&x[1]>1,x=>!x[0]);
    reset(false);
    check('earlier control removal',await frames(()=>[document.querySelector('#older').hidden,gap()]),x=>x[0]&&x[1]>1,x=>x[0]);
    choose('all');await frames(gap);
    const reply=document.querySelector('[data-key="reply:aaaaaaaa"]');
    const next=reply?.nextElementSibling;
    if(!reply||!next)throw Error('Reply geometry fixture did not mount');
    const space=()=>next.getBoundingClientRect().top-reply.getBoundingClientRect().bottom;
    const before=space(), height=reply.getBoundingClientRect().height;
    reply.firstElementChild.style.minHeight='95px';
    check('reply resize',await frames(()=>[space(),reply.getBoundingClientRect().height]),x=>Math.abs(x[0]-before)>1,x=>x[1]>height+1);
    choose('0');await frames(gap);document.querySelector('.koa-chip-latest')?.click();await frames(gap);
    const old=getComputedStyle(document.querySelector('#items')).fontSize;
    let release;Object.defineProperty(document.fonts,'ready',{configurable:true,value:new Promise(resolve=>release=resolve)});
    document.documentElement.style.setProperty('--ko-font-size','17px');dispatchEvent(new Event('ko-theme'));
    check('font before readiness',await frames(()=>getComputedStyle(document.querySelector('#items')).fontSize),x=>x!==old);
    release();const committed=await frames(()=>[getComputedStyle(document.querySelector('#items')).fontSize,gap()]);delete document.fonts.ready;
    if(committed.at(-1)[0]===old)faults.push('Ready font never committed: '+JSON.stringify(committed));
    check('font commit placement',committed,x=>x[0]!==old&&x[1]>1);
    const offset=key=>document.querySelector('#items>[data-key="'+key+'"]')?.getBoundingClientRect().top??null;
    choose('1');await frames(gap);moveTo(30);await frames(gap);
    const shortOffset=offset('u42');
    choose('0');await frames(gap);document.querySelector('.koa-chip-latest')?.click();await frames(gap);
    choose('1');
    check('shorter destination saved position',await frames(()=>[document.querySelector('#transcript').dataset.topicColour,offset('u42')]),
      x=>x[0]==='1'&&(x[1]===null||Math.abs(x[1]-shortOffset)>1),x=>x[0]==='1'&&x[1]!==null);
    return faults;
  })()`);
  equal(faults, [], 'Only complete layout states can paint');
}
async function testKoaWebviewExplicitRowExtents() {
        const web = await scrollPage("scroll-follow", "ExplicitRowExtents")
        await web.emulateMedia({ reducedMotion: 'reduce' })
        await webviewJS(web, "(async()=>{" + followHelpers + `
          window.extentReads=[];window.observedRows=[];
          const observe=ResizeObserver.prototype.observe;ResizeObserver.prototype.observe=function(target,...args){if(target.matches('[data-seq]')||target.closest('#items>[data-seq]'))observedRows.push(target.outerHTML.slice(0,120));return observe.call(this,target,...args)};
          const bounds=Element.prototype.getBoundingClientRect;
          Element.prototype.getBoundingClientRect=function(){if(this.parentElement?.id==='items'&&this.dataset.seq!==undefined&&new Error().stack.includes('measure'))extentReads.push(Number(this.dataset.seq));return bounds.call(this)};
          window.extentRows=Array.from({length:80},(_,seq)=>({kind:'assistant',seq,revision:0,at:1700000000000,final:seq!==77,blocks:[{type:'text',text:'Row '+seq+' '+Array(seq===79?12:1).fill('A stable reader paragraph. '.repeat(12)).join('\\n\\n')}],stop:'stop',error:''}));
          push(view(root,[root]));push({type:'reset',epoch:'extents',more:false,items:extentRows});
          window.extentFrames=async()=>{for(let i=0;i<6;i++)await new Promise(requestAnimationFrame)};
          await extentFrames();document.querySelector('.koa-chip-latest')?.click();
          await until(()=>document.querySelector('#items>[data-seq="79"]')&&gap()<=1,5000);
          if(!document.querySelector('#items>[data-seq="79"]'))throw Error('Tail not mounted '+JSON.stringify({top:s.scrollTop,height:s.scrollHeight,rows:[...document.querySelectorAll('#items>[data-seq]')].map(row=>row.dataset.seq)}));
          await extentFrames();moveTo(s.scrollTop-120);await extentFrames();window.extentReads=[];
          await extentFrames();window.idleExtentReads=extentReads.slice();
          moveTo(s.scrollTop-12);await extentFrames();window.scrollExtentReads=extentReads.slice();
          window.extentAnchor=document.querySelector('#items>[data-seq="78"]');window.extentOffset=()=>extentAnchor.getBoundingClientRect().top-s.getBoundingClientRect().top;
          moveTo(s.scrollTop+extentOffset());await extentFrames();moveTo(s.scrollTop+2);await extentFrames();
          const viewportTop=s.getBoundingClientRect().top,previous=document.querySelector('#items>[data-seq="77"]').getBoundingClientRect(),reader=extentAnchor.getBoundingClientRect();
          if(previous.bottom>viewportTop-1||reader.top>viewportTop||reader.bottom<=viewportTop)throw Error('Reader setup bounds '+JSON.stringify({previousBottom:previous.bottom,top:viewportTop,readerTop:reader.top,readerBottom:reader.bottom}));
          window.extentBefore=extentOffset();window.extentReads=[];
          push({type:'item',item:{...extentRows[77],revision:1,final:true,blocks:[{type:'text',text:extentRows[77].blocks[0].text+'\\n\\nAn added paragraph above the reader.'}]}});
          window.mutationFrame=await new Promise(resolve=>requestAnimationFrame(()=>resolve(extentOffset())));
          await until(()=>document.querySelector('#items>[data-seq="77"]')?.textContent.includes('An added paragraph'),3000);if(!document.querySelector('#items>[data-seq="77"]')?.textContent.includes('An added paragraph'))throw Error('Revision missing '+JSON.stringify({rows:[...document.querySelectorAll('#items>[data-seq]')].map(row=>[row.dataset.seq,row.textContent.slice(0,100)])}));await extentFrames();
          window.extentAfter=extentOffset();return true;
        })()`)
        const result = await webviewJS<{ idle:number[]; scroll:number[]; observed:string[]; revision:number[]; before:number; after:number; frame:number }>(web, "({idle:idleExtentReads,scroll:scrollExtentReads,observed:observedRows,revision:extentReads,before:extentBefore,after:extentAfter,frame:mutationFrame})")
        context.log('ExplicitRowExtents', JSON.stringify(result))
        near(result.frame, result.before, 1, 'Mutation frame keeps reader anchor before ResizeObserver delivery')
        near(result.after, result.before, 1, 'Revision above reader keeps anchor')
        equal(result.observed.length, 0, 'Rows and their contents have no resize observation')
        equal(result.idle.length, 0, 'Idle does not measure complete rows')
        equal(result.scroll.length, 0, 'Plain scrolling does not measure complete rows')
        equal(result.revision.includes(77), true, 'Revision measures its owner')
        await webviewJS(web, '(()=>{window.extentReads=[];return true})()')
        await web.setViewportSize({ width: 590, height: 557 })
        await webviewUntil(web, 'extentReads.length>0')
        const width = await webviewJS<boolean>(web, '[...document.querySelectorAll("#items>[data-seq]")].every(row=>extentReads.includes(Number(row.dataset.seq)))')
        equal(width, true, 'Width change measures mounted rows')
        const jobFrames = await webviewJS<number>(web, '(async()=>{' + followHelpers + `
          if(koaTickRequests===0)throw Error('Frame counter did not see page layout');
          pick('extent-job');
          await until(()=>!document.querySelector('#presentation')&&!document.querySelector('#jobv').hidden,3000);
          if(document.querySelector('#presentation')||document.querySelector('#jobv').hidden)throw Error('Idle job view did not commit');
          await extentFrames();const requested=koaTickRequests;await extentFrames();return koaTickRequests-requested;
        })()`)
        equal(jobFrames, 0, 'Idle job view stops requesting frames')
    }
async function testKoaWebviewReaderImageRemount() {
        const web = await scrollPage("scroll-follow", "ReaderImageRemount")
        let release = () => {}
        const gate = new Promise<void>(resolve => { release = resolve })
        await web.route(url => url.pathname.endsWith('/@rpc/koa-files/image') && JSON.parse(url.searchParams.get('a') ?? '[]')[1]?.startsWith('reserved-'), async route => {
            await gate
            const dimensions = requireValue(route.request().url().match(/reserved-(\d+)-(\d+)/))
            await route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${dimensions[1]}" height="${dimensions[2]}"><rect width="100%" height="100%" fill="red"/></svg>` })
        })
        try {
            await webviewJS(web, "(async()=>{" + followHelpers + `
              const reservationItems=[{kind:'user',seq:0,revision:0,at:1700000000000,final:true,text:'Image row',attachments:[],images:[...[[1200,500],[100,400],[32,24],[800,800]].map(([width,height])=>({id:'reserved-'+width+'-'+height,revision:0,bytes:1,mimeType:'image/svg+xml',width,height})),{id:'reserved-60-40-unknown',revision:0,bytes:1,mimeType:'image/svg+xml'}]},{kind:'assistant',seq:1,revision:0,at:1700000000000,final:true,blocks:[{type:'text',text:'Reader anchor'}],stop:'stop',error:''}];
              push(view(root,[root]));push({type:'reset',epoch:'reservation',more:false,items:reservationItems});
              await until(()=>document.querySelectorAll('.thumb img').length===5);
              window.reservedRow=document.querySelector('#items>[data-seq="0"]');
              window.readerAnchor=document.querySelector('#items>[data-seq="1"]');
              window.reservation=()=>({height:reservedRow.getBoundingClientRect().height,anchor:readerAnchor.getBoundingClientRect().top});
              window.boxes=()=>[...reservedRow.querySelectorAll('img')].map(image=>{const r=image.getBoundingClientRect();return [r.width,r.height]});
              window.reservedBoxes=[];
              for(const large of [false,true]){reservedRow.querySelector('.thumbs').classList.toggle('large',large);reservedBoxes.push(boxes())}
              reservedRow.querySelector('.thumbs').classList.remove('large');
              const unknown=reservedRow.querySelector('.thumb:last-child').getBoundingClientRect();if(unknown.width!==120||unknown.height!==80)throw Error('Unknown reservation '+unknown.width+'x'+unknown.height);
              const original=reservation(),image=reservedRow.querySelector('img');image.dispatchEvent(new Event('error'));const failed=reservation();if(failed.height!==original.height)throw Error('Failure changed row height');if(image.closest('.thumb').title!=='Image unavailable'||image.closest('.thumb').getAttribute('role')!=='img')throw Error('Failure semantics missing');
              push({type:'reset',epoch:'retry',more:false,items:reservationItems.map(item=>item.kind==='user'?{...item,revision:1,images:item.images.map(image=>({...image,revision:1}))}:item)});
              await until(()=>document.querySelector('.thumb img')?.src&&JSON.parse(new URL(document.querySelector('.thumb img').src).searchParams.get('a'))[2].revision===1);window.reservedRow=document.querySelector('#items>[data-seq="0"]');window.readerAnchor=document.querySelector('#items>[data-seq="1"]');if(reservation().height!==original.height)throw Error('Retry changed row height');
              window.beforeRemount=reservation();const replacement=reservedRow.cloneNode(true);reservedRow.replaceWith(replacement);window.reservedRow=replacement;window.afterRemount=reservation();return true;
            })()`)
            release()
            await webviewJS(web, "Promise.all([...reservedRow.querySelectorAll('img')].map(image=>image.decode())).then(()=>true)")
            const result = await webviewJS<{ before: {height:number;anchor:number}; remount: {height:number;anchor:number}; decoded: {height:number;anchor:number}; reserved: number[][][]; loaded: number[][][] }>(web, "(()=>{const unknown=reservedRow.querySelector('.thumb:last-child').getBoundingClientRect();if(unknown.width!==120||unknown.height!==80)throw Error('Loaded unknown size changed');const decoded=reservation(),loaded=[];for(const large of [false,true]){reservedRow.querySelector('.thumbs').classList.toggle('large',large);loaded.push(boxes())}return {before:beforeRemount,remount:afterRemount,decoded,reserved:reservedBoxes,loaded}})()")
            near(result.remount.height, result.before.height, 0.5, 'Remount keeps row height')
            near(result.remount.anchor, result.before.anchor, 0.5, 'Remount keeps reader anchor')
            near(result.decoded.height, result.before.height, 0.5, 'Decode keeps row height')
            near(result.decoded.anchor, result.before.anchor, 0.5, 'Decode keeps reader anchor')
            for (let limit = 0; limit < 2; limit++) for (let shape = 0; shape < 4; shape++) for (let axis = 0; axis < 2; axis++) {
                near(result.loaded[limit][shape][axis], result.reserved[limit][shape][axis], 0.5, `Reserved image box ${limit}/${shape}/${axis}`)
            }
        } finally { release() }
    }
async function testKoaWebviewRhythm() {
        const web = await scrollPage( "rhythm", "testKoaWebviewRhythm")
        await webviewUntil(web, "document.querySelector('#items>[data-seq=\"0\"] ul')!==null&&document.querySelector('#items>[data-seq=\"14\"] p')!==null")
        const initial = await webviewJS<Record<string, number>>(web, "(()=>{const row=n=>document.querySelector('#items>[data-seq=\"'+n+'\"]'),node=(n,selector)=>document.querySelector('#items>[data-seq=\"'+n+'\"] '+selector),gap=(a,b)=>b.getBoundingClientRect().top-a.getBoundingClientRect().bottom,inside=document.querySelectorAll('#items>[data-seq=\"10\"] .msg.ko-prose');return {'list to run':gap(node(0,'ul'),node(1,'.transcript-run')),'run through follower to prose':gap(node(1,'.transcript-run'),node(3,'.msg.ko-prose')),'prose to run':gap(node(3,'.msg.ko-prose'),node(4,'.transcript-run')),'run to user':gap(node(6,'.transcript-run'),row(7)),'prose to prose':gap(node(8,'.msg.ko-prose'),node(9,'.msg.ko-prose')),'section prose to run':gap(inside[0],node(10,'.transcript-run')),'section run to prose':gap(node(10,'.transcript-run'),inside[1]),'section list to run':gap(node(11,'ul'),node(11,'.transcript-run')),'notice to prose':gap(node(13,'.nrow'),node(14,'.msg.ko-prose'))}})()")
        for (const [name, gap] of Object.entries(initial)) { near(gap, 14, 0.5, name) }
        const notices = await webviewJS(web, "(()=>{const a=document.querySelector('#items>[data-seq=\"12\"] .nrow').getBoundingClientRect(),b=document.querySelector('#items>[data-seq=\"13\"] .nrow').getBoundingClientRect();return b.top-a.bottom})()")
        near(requireValue(Number(notices)), 2, 0.5, "Consecutive notice lines")

    }
async function koaBangCompletion(web: Page, width: number, pairedWidths: boolean, capture: (name: string) => Promise<void>) {
            const prefix = width < 750 ? "narrow-" : ""
            await webviewJS(web, "(()=>{window.tabFetch=window.fetch;window.tabRequests=0;window.tabResolve=null;window.tabKind='list';window.fetch=(url,options)=>{if(url!='/@rpc/koa-api/complete')return tabFetch(url,options);tabRequests++;const q=JSON.parse(options.body)[0],from=q.text.lastIndexOf(' ')+1;let result={type:'shell',from,to:q.text.length,common:'verify',more:0,options:['verify','verify-app','verify-linux','verify-rs','verify-ts'].map(label=>({label,insert:label+' ',cursor:label.length+1}))};if(tabKind==='none')result.options=[];if(tabKind==='cap'){result.common='/usr/bin/';result.more=184;result.options=['2to3-','AssetCacheLocatorUtil','AssetCacheManagerUtil','AssetCacheTetheratorUtil','DeRez','GetFileInfo','IOAccelMemory','IOMPSCompiler','ResMerger','Rez','SafeEjectGPU','SetFile','SplitForks'].map(label=>({label,insert:'/usr/bin/'+label+' ',cursor:10+label.length}))}return tabKind==='pending'?new Promise(resolve=>{window.tabResolve=()=>resolve({ok:true,status:200,json:async()=>result})}):Promise.resolve({ok:true,status:200,json:async()=>result})};window.tabKey=key=>document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key,code:key==='Tab'?'Tab':key,bubbles:true,cancelable:true}));window.composer.setText('!make ver');tabKey('Tab');return true})()")
            await webviewUntil(web, "document.querySelector('.koa-complete.sh')!==null&&window.composer.text()==='!make verify'")
            const geometry = await webviewJS<CompletionGeometry>(web, completionAtToken);
            near(geometry.label, geometry.token.left, 1, 'Shell completion text starts at the token: ' + JSON.stringify(geometry));
            near(geometry.token.top - geometry.popup.bottom, geometry.gap, 1, 'Shell completion clears the token line: ' + JSON.stringify(geometry));
            await capture(prefix + "bang-tab")
            await webviewJS(web, "(()=>{const dock=document.querySelector('#dock');dock.style.top='0';dock.style.bottom='auto';dispatchEvent(new Event('resize'));return true})()");
            await webviewUntil(web, "!!document.querySelector('.koa-complete.sh.cm-tooltip-below')");
            const below = await webviewJS<CompletionGeometry>(web, completionAtToken);
            near(below.popup.top-below.token.bottom, below.gap, 1, 'Shell completion flips under its token line');
            await webviewJS(web, "(()=>{const dock=document.querySelector('#dock');dock.style.top='';dock.style.bottom='';window.composer.setText('!make '+'target '.repeat(8)+'ver');tabKey('Tab');dispatchEvent(new Event('resize'));return true})()");
            await webviewUntil(web, "!!document.querySelector('.koa-complete.sh')&&window.composer.text().endsWith('verify')");
            const shellWide = await webviewJS<CompletionGeometry>(web, completionAtToken), driving = requireValue(web.viewportSize());
            await web.setViewportSize({ width: 448, height: driving.height });
            await webviewUntil(web, `(()=>{const value=${completionAtToken};return value.token&&Math.abs(value.token.left-${shellWide.token.left})>10&&Math.abs(value.label-value.token.left)<1})()`);
            const shellWrapped = await webviewJS<CompletionGeometry>(web, completionAtToken);
            near(shellWrapped.token.top-shellWrapped.popup.bottom, shellWrapped.gap, 1, 'Shell completion moves with a wrapped token');
            await web.setViewportSize(driving);
            const resetClosed = await webviewJS(web, "(()=>{window.composer.resetCompletion();return !document.querySelector('.koa-complete')})()")
            equal(resetClosed, true, "Session reset closes the real editor completion")
            await webviewJS(web, "(()=>{window.composer.setText('!make ver');tabKey('Tab');return true})()")
            await webviewUntil(web, "document.querySelector('.koa-complete.sh')!==null")
            const typedClosed = await webviewJS(web, "(()=>{window.composer.insert('x');return !document.querySelector('.koa-complete')})()")
            equal(typedClosed, true, "Typing closes completion without a nested editor update")
            await webviewJS(web, "(()=>{window.composer.setText('!make ver');window.tabRequests=0;tabKey('Tab');return true})()")
            await webviewUntil(web, "document.querySelector('.koa-complete.sh')!==null")
            await webviewJS(web, "(()=>{tabKey('Tab');return true})()")
            const moved = await webviewJS(web, "document.querySelector('.koa-complete li[aria-selected]')?.textContent==='verify-app'&&tabRequests===1")
            equal(moved, true)
            await webviewJS(web, "(()=>{tabKey('Enter');return true})()")
            const accepted = await webviewJS(web, "window.composer.text()==='!make verify-app '&&!document.querySelector('.koa-complete')")
            equal(accepted, true)
            await webviewJS(web, "(()=>{tabKey('Escape');window.tabKind='cap';window.composer.setText('!ls /usr/bin/');tabKey('Tab');return true})()")
            await webviewUntil(web, "document.querySelector('.koa-complete .more')!==null")
            await webviewJS(web, "(()=>{const list=document.querySelector('.koa-complete ul');list.scrollTop=list.scrollHeight;return true})()")
            await webviewUntil(web, completionFits);
            await capture(prefix + "bang-tab-cap")
            for (const currentWidth of (pairedWidths ? [width, 448] : [width])) {
                await web.setViewportSize({ width: currentWidth, height: 217 })
                await webviewUntil(web, "(()=>{const popup=document.querySelector('.koa-complete')?.getBoundingClientRect(),list=document.querySelector('.koa-complete ul');return innerHeight<250&&!!popup&&popup.top>=0&&popup.bottom<=innerHeight&&list.scrollHeight>list.clientHeight})()")
            }
            await web.setViewportSize({ width: width, height: 217 })
            await koaMeasured(web, "#composer")
            await webviewJS(web, "(()=>{tabKey('Escape');window.tabKind='none';window.composer.setText('!make checkz');window.tabTimeout=window.setTimeout;window.setTimeout=(fn,ms,...args)=>ms===1500?(window.tabNone=fn,0):tabTimeout(fn,ms,...args);tabKey('Tab');return true})()")
            await webviewUntil(web, "document.querySelector('.koa-complete.empty')?.textContent==='no completions'")
            await capture(prefix + "bang-tab-none")
            await webviewJS(web, "(()=>{window.setTimeout=window.tabTimeout;tabNone();return true})()")
            await webviewUntil(web, "document.querySelector('#field').classList.contains('ko-draft-code')&&!document.querySelector('.koa-complete')")
            await webviewJS(web, "(()=>{window.tabKind='pending';window.composer.setText('!git checkout kido-');tabKey('Tab');tabKey('Tab');return true})()")
            await webviewUntil(web, "document.querySelector('#prompt .ko-dots')!==null&&!document.querySelector('.koa-complete')")
            await capture(prefix + "bang-tab-pending")
            await webviewJS(web, "(()=>{window.composer.setText('!git checkout other');tabResolve();return true})()")
            await webviewUntil(web, "document.querySelector('#field').classList.contains('ko-draft-code')&&document.querySelector('#prompt .ko-dots')===null&&!document.querySelector('.koa-complete')")
            const stale = await webviewJS(web, "window.composer.text()==='!git checkout other'&&tabRequests===4")
            equal(stale, true)
    }
async function driveNoticeList(web: Page, width: number, height: number, now: number, capture: (name: string) => Promise<void>) {
  const push = pushFollow.bind(undefined, web);
  const note = (id: number, text: string, level?: 'warning' | 'error', source = 'koa') => ({ id, at: now - (10 - id) * 180_000, source, text: { text, cut: 0 }, ...(level ? { level } : {}) });
  const mcp = note(0, 'Reconnected to MCP server linear.');
  const pi = note(1, 'koa does not load the extensions of this project for pi: guard, tool, user. If one is a guard, it does not guard koa. To use one in koa, write it as .koa/extensions/NAME.ts.', 'warning');
  const models = note(2, 'models.json error: Unexpected token } in JSON at position 412', 'error');
  const compacted = note(3, 'compacted · The user works on the spring-load of window rows in the sidebar', undefined, 'compaction');
  const listed = (epoch: string, notices: object[], reset = true) => push(`push(${JSON.stringify({ type: 'notices', epoch, reset, read: 0, gone: [], notices })})`);
  const state = (turn?: object) => push(`push({...window.koaFixtureState,turn:${turn ? JSON.stringify(turn) : 'undefined'}})`);
  const items = Array.from({ length: 12 }, (_, turn) => 2 * turn).flatMap(seq => [
    { seq, revision: 0, at: now - 70000 + seq, kind: 'user', final: true, text: 'Does the release build still pass with it?', images: [], attachments: [] },
    { seq: seq + 1, revision: 0, at: now - 65000 + seq, kind: 'assistant', final: true, stop: 'stop', error: '', blocks: [{ type: 'text', text: 'The floating sidebar used the same timer, so the fix covers it. I added one case to the test: a drag that enters the floating card from the terminal and rests on a window row.' }] },
  ]);
  const chip = web.locator('.koa-chip-notices');
  // No capture shows a hover.
  const shot = async (name: string) => { await web.mouse.move(width - 1, height - 1); await capture(name); };
  const attribute = (selector: string, name: string) => webviewJS<string | null>(web, `document.querySelector(${JSON.stringify(selector)})?.getAttribute(${JSON.stringify(name)})??null`);
  const boxes = () => webviewJS<number[]>(web, "(()=>{const rows=[...document.querySelectorAll('#items>.row')].filter(row=>row.id!=='tail-slot'&&row.getBoundingClientRect().height>0);return [document.querySelector('.koa-dock > .ko-band'),rows.at(-1)].flatMap(node=>{const box=node.getBoundingClientRect();return [box.left,box.top,box.width,box.height]})})()");
  const inside = () => webviewJS<boolean>(web, "[...document.querySelectorAll('.koa-chip-fresh,.koa-chip-notices,.koa-notices-list .ko-popup')].every(node=>{const box=node.getBoundingClientRect();return box.left>=0&&box.right<=innerWidth&&box.top>=0&&box.bottom<=innerHeight})");
  await webviewJS(web, "(()=>{window.koaFocused=false;for(const style of document.querySelectorAll('style'))if(style.textContent.startsWith('.koa-chip-latest{display:none'))style.remove();return true})()");
  await push(`push({type:'reset',epoch:'notice-list',more:false,items:${JSON.stringify(items)}})`);
  await state({ since: now - 62000, from: 0, topics: [fixtureTopic] });
  await push('moveTo(0)');
  await webviewUntil(web, "!!document.querySelector('.koa-chip-latest')&&!!document.querySelector('.koa-chip-work')&&!document.querySelector('#presentation')");

  const before = await boxes();
  await listed('list', [mcp, pi, models], false);
  await webviewUntil(web, "document.querySelectorAll('.koa-chip-fresh').length===3");
  equal(await boxes(), before, 'Fresh chips do not move the composer or a row');
  require(await inside(), 'The fresh chips are in the pane');
  require((await attribute('.koa-level-error.koa-chip-fresh', 'aria-label'))?.startsWith('Error: ') === true, 'The fresh chip names its level');
  require((await attribute('.koa-chip-notices', 'aria-label')) === '3 new notices, error', 'The small chip names its level');
  require(await webviewJS(web, "(()=>{const chip=document.querySelector('.koa-fresh');chip.dataset.leaving='true';const out=getComputedStyle(chip.firstElementChild).pointerEvents==='none'&&getComputedStyle(chip).transitionDuration==='0.16s';delete chip.dataset.leaving;return out})()"), 'A chip that fades out takes no click');
  await shot('fresh');
  await resizeKoa(web, 448, height);
  await webviewUntil(web, "document.querySelectorAll('.koa-chip-fresh').length===3");
  require(await inside(), 'The narrow fresh chips are in the pane');
  equal(await webviewJS(web, "(()=>{const text=document.querySelector('.koa-level-warning .koa-fresh-text');return text.scrollWidth>text.clientWidth})()"), true, 'A long fresh notice is cut');
  await resizeKoa(web, width, height);

  const all = [note(-6, 'This session was imported on 12/24/2026, 6:02:11 PM.'), note(-5, '@worker is stopped. It did not end its turn.', undefined, '@worker'),
    note(-4, 'Sign-in failed: the server refused the code.', 'error'), note(-3, 'The observer did not finish.', 'warning', 'observational-memory-with-a-very-long-name'),
    note(-2, 'compacted · The user works on the drag targets', undefined, 'compaction'), note(-1, 'Reconnected to MCP server docs.'), mcp, pi, models, compacted];
  await state();
  await push('moveTo(s.scrollHeight)');
  await webviewUntil(web, "!document.querySelector('.koa-chip-latest')");
  await listed('full', all);
  await chip.click();
  await webviewUntil(web, "document.querySelectorAll('.koa-msg').length===10&&!document.querySelector('.koa-chip-fresh')");
  const rows = await webviewJS<{ popup: number; last: number; source: boolean; scrolls: boolean }>(web, "(()=>{const popup=document.querySelector('.koa-notices-list .ko-popup'),view=popup.querySelector('.koa-notices-viewport'),box=view.getBoundingClientRect(),last=view.querySelector('.koa-msg:last-child').getBoundingClientRect(),source=[...view.querySelectorAll('.koa-msg-source')].find(node=>node.textContent.startsWith('observational-memory'));return {popup:popup.getBoundingClientRect().height,last:last.bottom-box.bottom,source:source.scrollWidth>source.clientWidth&&getComputedStyle(source).textOverflow==='ellipsis',scrolls:view.scrollHeight>view.clientHeight}})()");
  near(rows.popup, 186, .5, 'Eight rows of 22px plus padding and border');
  near(rows.last, 0, 1, 'The newest notice is in view');
  require(rows.source && rows.scrolls, 'A long source is cut and the list scrolls: ' + JSON.stringify(rows));
  require(await inside(), 'The list is in the pane');
  require(await webviewJS(web, "[...document.querySelectorAll('.koa-msg')].every(row=>row.getAttribute('role')==='button'&&row.getAttribute('aria-expanded')==='false'&&!row.hasAttribute('tabindex'))"), 'A row is a button that Tab does not reach');
  require((await attribute('.koa-msg.koa-level-error', 'aria-label'))?.startsWith('Error: ') === true, 'A row names its level');
  await resizeKoa(web, 448, height);
  require(await webviewJS(web, "[...document.querySelectorAll('.koa-msg')].every(row=>row.querySelector('.koa-msg-text').getBoundingClientRect().width>=(row.clientWidth-parseFloat(getComputedStyle(row).paddingLeft)-parseFloat(getComputedStyle(row).paddingRight))/2-1)"), 'The text keeps half of its row');
  await resizeKoa(web, width, height);
  const read = (epoch: string) => push(`push(${JSON.stringify({ type: 'notices', epoch, reset: false, read: 4, gone: [], notices: [] })})`);
  await read('full');
  await webviewUntil(web, "document.querySelector('.koa-chip-notices').textContent===''");
  near(await webviewJS(web, "document.querySelector('.koa-notices-list .ko-popup').getBoundingClientRect().right-document.querySelector('.koa-chip-notices').getBoundingClientRect().right"), 0, .5, 'The list ends at the right edge of its chip');
  await shot('list');
  await resizeKoa(web, 448, height);
  require(await inside(), 'The narrow list is in the pane');
  const edges = await webviewJS<number[]>(web, "(()=>{const box=document.querySelector('.koa-notices-list .ko-popup').getBoundingClientRect();return [box.left,innerWidth-box.right]})()");
  near(edges[0], 8, .5, 'Narrow list, left edge');
  near(edges[1], 8, .5, 'Narrow list, right edge');
  await resizeKoa(web, width, height);
  await web.locator('.koa-msg', { hasText: 'does not load the extensions' }).click();
  await webviewUntil(web, "!!document.querySelector('.koa-msg[data-open]')");
  await shot('list-open');
  await resizeKoa(web, width, 240);
  await webviewUntil(web, "(()=>{const box=document.querySelector('.koa-notices-list .ko-popup').getBoundingClientRect();return box.height<186&&box.top>=0&&box.bottom<=document.querySelector('.koa-dock').getBoundingClientRect().top})()");
  await shot('short-list');
  await resizeKoa(web, width, height);
  await chip.click();
  await webviewUntil(web, "!document.querySelector('.koa-notices-list')");

  await listed('warning', [mcp, pi]);
  await webviewUntil(web, "!!document.querySelector('.koa-chip-notices .ko-dot-waiting')&&!document.querySelector('.koa-chip-fresh')");
  await shot('chip-warning');
  await listed('neutral', [compacted]);
  await webviewUntil(web, "!!document.querySelector('.koa-chip-notices')&&!document.querySelector('.koa-chip-notices .ko-dot-waiting')");
  await shot('chip-neutral');
  await web.keyboard.press('Meta+Shift+N');
  await webviewUntil(web, "!!document.querySelector('#floor .koa-chip-notices')&&!!document.querySelector('#transcript > #dock')");
  await shot('inbox-chip');
  await chip.click();
  await webviewUntil(web, "!!document.querySelector('#floor .koa-notices-list')");
  require(await inside(), 'The list of the Inbox is in the pane');
  await chip.click();
  await webviewUntil(web, "!document.querySelector('.koa-notices-list')");
  await web.keyboard.press('Control+Tab');
  await webviewUntil(web, "!!document.querySelector('#dock .koa-chip-notices')");

  await listed('held', [{ ...note(0, 'The list of files is long', 'warning'), text: { text: 'The list of files is long', cut: 120 } }], false);
  await web.locator('.koa-chip-fresh').click();
  await webviewUntil(web, "!!document.querySelector('.koa-msg[data-open]')");
  require(await webviewJS(web, "document.querySelector('.koa-msg[data-open]').textContent.includes('120 bytes omitted')"), 'An open row says how much is cut');
  await chip.click();
  await webviewUntil(web, "!document.querySelector('.koa-notices-list')");
  await listed('held', [note(1, 'The pointer rests here', 'warning')], false);
  await web.locator('.koa-chip-fresh').last().hover();
  await web.keyboard.press('Meta+Shift+N');
  await webviewUntil(web, "!!document.querySelector('#floor .koa-chip-notices')");
  await push(`push(${JSON.stringify({ type: 'notices', epoch: 'held', reset: false, read: 0, gone: [], notices: [note(2, 'A notice after the move', 'warning')] })})`);
  await webviewJS(web, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
  require(await webviewJS(web, "[...document.querySelectorAll('.koa-chip-fresh')].some(node=>node.textContent==='A notice after the move')"), 'A host that moves leaves no hold');
  await web.keyboard.press('Control+Tab');
  await webviewUntil(web, "!!document.querySelector('#dock .koa-chip-notices')");
  await push(`const top=window.koaFixtureState,{topics,merged,...common}=top;push({...common,sessionId:'pending-child',view:{id:'pending-child',type:'subagent',path:[...top.view.path,{id:'pending-child',name:'worker',type:'agent'}]}});push({type:'reset',epoch:'child',more:false,items:${JSON.stringify(items)}})`);
  await listed('child', [note(0, 'The child needs a sign-in.', 'warning')]);
  await webviewUntil(web, "!!document.querySelector('#path .ko-path-crumb')&&!!document.querySelector('.koa-chip-notices .ko-dot-waiting')");
  await shot('child-chip');
}
async function koaWebview(key: string, width: number, height: number, scenario: Scenario = "transcript", pairedWidths = false, phases: string[] = []) {
        const captures = fixture.captures
        const state = phases[0] ?? ""
        const composerState = state.replaceAll("narrow-foot-", "").replaceAll("foot-", "")
        const assets = replayRoot()
        const home = join(assets, "home")
        const cwd = join(home, "Workspace/kido")
        const attachmentPaths = { shot: join(home, "Desktop/Screenshot 2026-11-10 at 09.11.42.png"), diagram: join(home, "Desktop/diagram.png"), notes: join(home, "Desktop/notes.md"), source: join(cwd, "app/App/SidebarRow.swift") }
        mkdirSync(cwd, { recursive: true })
        const completionCaptures = phases[0] == "bang-tab"
        let mediaClock: boolean;
        switch (scenario) {
        case "commands": case "sessions": case "media": case "attachments": case "lightbox": case "agents": case "composer": case "views": mediaClock = true
        break;
        default: mediaClock = completionCaptures
        }
        const stamp = Date.parse(mediaClock ? "2026-11-10T09:12:00-08:00" : "2026-11-08T14:32:00-08:00")
        let measured: boolean;
        switch (scenario) {
        case "commands": case "sessions": case "questions": case "completion": case "attachments": case "userMarkdown": case "thinkingMarkdown": case "exit": case "lightbox": case "paths": measured = true
        break;
        default: measured = completionCaptures
        }
        const measurementClock = `window.koaPaintFrame=requestAnimationFrame.bind(window);const ClockDate=Date;window.Date=class extends ClockDate{constructor(...args){super(...(args.length?args:[${stamp + 12000}]))}static now(){return ${stamp + 12000}}};`
        let initialScript = measurementClock
        // The fresh notice chips stay: the capture does not race their time.
        if (scenario === 'notices') initialScript += fixtureStateSource + "(()=>{const timer=window.setTimeout;window.setTimeout=(fn,...args)=>fn.name==='noticeEnd'?0:timer(fn,...args)})();";
        
        if (measured) {
            initialScript = measurementClock + "window.koaPendingFrames=new Set();window.requestAnimationFrame=callback=>{const id=setTimeout(()=>{koaPendingFrames.delete(id);callback(performance.now())},0);koaPendingFrames.add(id);return id};window.cancelAnimationFrame=id=>{koaPendingFrames.delete(id);clearTimeout(id)};"
        }
        if (scenario == "reveal") {
            initialScript = measurementClock + "window.koaFollowEnabled=true;Object.defineProperty(document,'hidden',{value:false});window.koaClock=0;window.koaFrames=new Map();window.koaFrame=0;performance.now=()=>koaClock;window.requestAnimationFrame=callback=>{koaFrames.set(++koaFrame,callback);return koaFrame};window.cancelAnimationFrame=id=>koaFrames.delete(id);const nativeTimeout=window.setTimeout,nativeClear=window.clearTimeout;window.koaTimers=new Map();window.setTimeout=(callback,ms,...args)=>{if(!(ms>=1000&&ms<=1500))return nativeTimeout(callback,ms,...args);const id=-(++koaFrame);koaTimers.set(id,{at:koaClock+ms,callback});return id};window.clearTimeout=id=>{koaTimers.delete(id);nativeClear(id)};window.koaStep=ms=>{koaClock+=ms;for(const [id,timer] of [...koaTimers])if(timer.at<=koaClock){koaTimers.delete(id);timer.callback()}for(const [id,callback] of [...koaFrames]){koaFrames.delete(id);callback(koaClock)}};"
        }
        if (phases.includes("foot-responsive") || phases.includes("foot-editing") || phases.includes("narrow-foot-editing")) {
            initialScript = initialScript + "const FootSource=EventSource;window.EventSource=class extends FootSource{constructor(...args){super(...args);window.footSource=this;this.addEventListener('message',event=>{const record=JSON.parse(event.data);if(record.type==='state')window.footState=record})}};"
        }
        initialScript += followingChecks + followingTick;
        let initial = initialScript
        initial = paneFocus + (scenario == "latest" || scenario == "jobs" ? "" : hideLatest) + initial

        for (const [name, text] of [["ko_server/src/sweep.rs", Array(212).fill("    row").join(`
`)], ["scripts/release.sh", `#!/bin/sh
echo release
`], ["Makefile", Array(388).fill("    target").join(`
`)], ["notes.md", `notes
`]]) writeAsset(join(assets, name), text);
        if (scenario === "media" || scenario === "lightbox") {
          for (const [name, w, h, a, b] of [["shot",1440,900,0x2f6fd6,0x8b3fc9],["diagram",800,800,0xe0742d,0xc42a5b],["sidebar",1200,500,0x1f9d7a,0x1f6fa6]] satisfies [string,number,number,number,number][]) writeAsset(join(assets, name + ".png"), await image(browser,w,h,a,b,`${name === "shot" ? "screenshot" : name} ${w}×${h}`));
        }
        if (scenario === "attachments") {
          for (const [path,w,h,a,b,length] of [[attachmentPaths.shot,1440,900,0x2f6fd6,0x8b3fc9,2516582],[attachmentPaths.diagram,800,800,0xe0742d,0xc42a5b,310*1024]] satisfies [string,number,number,number,number,number][]) {
            const bytes=await image(browser,w,h,a,b,`${w === 1440 ? "screenshot" : "diagram"} ${w}×${h}`); writeAsset(path, Buffer.concat([bytes,Buffer.alloc(Math.max(0,length-bytes.length))]));
          }
          writeAsset(attachmentPaths.notes, Buffer.alloc(8192,32)); writeAsset(attachmentPaths.source,`row
`); writeAsset(join(assets,"shot.png"),readFileSync(attachmentPaths.shot));
        }
        await context.start(browser, scenario, key, assets, { width, height }, [initial])



        const web = requireValue(context.browser)

        async function release(name: string) {
            const status = await webviewJS(web, `fetch('/replay/release',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:${JSON.stringify(name)}})}).then(r=>r.status)`)
            equal(status, 200, `release ${name}`)
        }
        let latestText = ""
        async function capture(name: string) { await captureFrames(name, undefined) }
        async function captureFrames(name: string, afterLight: (() => Promise<void>) | undefined) {
            if (pairedWidths && name.startsWith("narrow-")) { return }
            const drivingSize = viewport()
            const reopenPathMenu = async () => {
                if (scenario !== 'views' || !name.endsWith('viewbar-menu')) return;
                await webviewJS(web, "(()=>{if(!document.querySelector('#path > .ko-popup'))document.querySelector('#path > .ko-path-row > .ko-path-more > button').click();return true})()");
                await webviewUntil(web, "document.querySelector('#path > .ko-popup')?.getBoundingClientRect().height>0");
            };
            const requested: { name: string; width: number }[] = []
            if (captures[name] != undefined) { requested.push({ name, width: drivingSize.width }) }
            const narrowName = "narrow-" + name
            const paired = pairedWidths && (scenario != "jobs" || name == "job-running")
            if (paired && captures[narrowName] != undefined) { requested.push({ name: narrowName, width: 448 }) }
            for (const target of requested) {

                if (viewport().width != target.width) {
                    await resizeKoa(web, target.width, drivingSize.height)
                }
                await reopenPathMenu();
                await captureAtWidth(target.name, target.name == name ? afterLight : undefined)
            }
            if (requested.length === 0) { await afterLight?.() }
            if ((viewport().width !== drivingSize.width || viewport().height !== drivingSize.height)) {
                await resizeKoa(web, drivingSize.width, drivingSize.height)
                await settleKoa(web, measured)
            }
            await reopenPathMenu();
        }
        async function captureAtWidth(name: string, afterLight: (() => Promise<void>) | undefined) {
            await prepareCapture( name, scenario, measured, latestText)
            await afterLight?.()
            await ready(web)
            const mode = captures[name];
            if (mode === "geometry") { context.captured.add(name); return; }
            if (!mode) return;
            if (mode != "dark") { await takeKoaSnapshot( name, "-light", scenario) }
            if (!(mode != "light")) { return }
            await setTheme("dark")
            await webviewUntil(web, "getComputedStyle(document.body).getPropertyValue('--ko-appearance').trim()==='dark'")
            await settleKoa(web, measured)
            await takeKoaSnapshot( name, "-dark", scenario)
            await setTheme("light")
            await webviewUntil(web, "getComputedStyle(document.body).getPropertyValue('--ko-appearance').trim()==='light'")
        }
        const advance = () => advanceReplay(web);
        if (scenario == "failed" || (scenario == "composer" && composerState == "exited")) {
            await webviewUntil(web, "!document.querySelector('#exited').hidden&&document.querySelector('#exited pre').textContent.length>0")
        } else if (key === 'StartupResume') {
            await webviewUntil(web, "!document.querySelector('#sessions').hidden&&!!document.querySelector('#sessions .ko-dots')")
        } else {
            const idle = `${koaIdle}&&document.querySelector('#model').textContent==='claude-opus-5-5'`;
            const reveal = scenario === 'reveal';
            await webviewUntil(web, reveal ? `(koaStep(0),${idle})` : idle, 10, reveal ? 16 : 'raf')
        }
        await webviewJS(web, `(()=>{const NativeDate=Date;window.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:[${stamp + 12000}]))}static now(){return ${stamp + 12000}}};const style=document.createElement('style');style.textContent='.caret,.dot.on,.koa-fresh,.cm-cursorLayer${scenario == "reveal" ? "" : ",.grow"}{animation:none!important}${scenario == "reveal" ? ".grow{animation-play-state:paused!important;animation-delay:-110ms!important}" : ""}.info .ko-run-mark{transition:none!important}#transcript{transform:none!important}';document.head.append(style);return true})()`)
        if (scenario == "reveal") {
            await webviewJS(web, "(()=>{koaStep(0);return true})()")
            await webviewUntil(web, "document.querySelector('.ko-more')?.textContent==='Show 5 more lines'")
            const history = await webviewJS(web, "document.querySelector('.assistant pre').classList.contains('folded')&&!document.querySelector('.grow,.ko-dots')")
            equal(history, true, "A history fence is folded and nothing is revealed")
            await capture("reveal-fold")
            const opened = await webviewJS(web, "(()=>{window.koaFollowEnabled=false;const pre=document.querySelector('.assistant pre'),before=pre.getBoundingClientRect().height;document.querySelector('.ko-more').click();return !document.querySelector('.ko-more')&&!pre.classList.contains('folded')&&pre.getBoundingClientRect().height>before})()")
            equal(opened, true, "A click expands the fence in place")
            await webviewJS(web,"(()=>{const scroll=document.querySelector('#scroll');scroll.dispatchEvent(new WheelEvent('wheel',{deltaY:1,bubbles:true}));scroll.scrollTop=scroll.scrollHeight;scroll.dispatchEvent(new Event('scroll'));koaStep(0);window.koaFollowEnabled=true;return true})()");
            await advance(); await advance()
            await webviewUntil(web, "(koaStep(0), document.querySelector('.ko-dots')&&document.querySelectorAll('.assistant')[1]?.querySelector('.reveal pre'))", 10, 16)
            await koaMeasured(web, ".hold,.reveal>*")
            await webviewJS(web, "(()=>{koaStep(16);return true})()")
            await webviewUntil(web, "document.querySelectorAll('.assistant')[1].querySelector('.reveal').style.maxHeight!=='0px'")
            const measured = await webviewJS<{ clip: number; height: number; rects: number[][] }>(web, "(()=>{const reveal=document.querySelectorAll('.assistant')[1].querySelector('.reveal'),code=reveal.querySelector('pre code'),range=document.createRange();range.selectNodeContents(code);const top=reveal.getBoundingClientRect().top;return {clip:parseFloat(reveal.style.maxHeight),height:reveal.getBoundingClientRect().height,rects:[...range.getClientRects()].map(rect=>[rect.top-top,rect.bottom-top,rect.width]).reduce((lines,rect)=>{const line=lines.at(-1);if(line&&(rect[0]+rect[1])/2<line[1]){line[1]=Math.max(line[1],rect[1])}else{lines.push(rect)}return lines},[])}})()")
            const { clip, height, rects } = measured
            requireGreaterEqual(rects.length, 3, JSON.stringify(measured))
            requireGreaterEqual(clip, rects[1][1] - 0.5, `The clip shows the second line: ${measured}`)
            requireLessEqual(clip, rects[2][0] + 0.5, `The clip stops before the third line: ${measured}`)
            near(height, clip, 1, `The wrapper is as tall as its clip: ${measured}`)
            return
        }
        if (scenario == "thinkingMarkdown") {
            await webviewUntil(web, "document.querySelector('.transcript-run>.ko-run-line')!==null")
            await webviewJS(web, "(()=>{document.querySelector('.transcript-run>.ko-run-line').click();document.querySelector('.step>.ko-run-line').click();return true})()")
            await webviewUntil(web, "document.querySelector('.think h1')!==null&&document.querySelector('.think strong')!==null&&document.querySelector('.think ul')!==null&&document.querySelector('.think pre code')!==null")
            const styles = await webviewJS(web, "(()=>{const think=document.querySelector('.think'),pre=think.querySelector('pre'),heading=think.querySelector('h1'),style=getComputedStyle(think),code=getComputedStyle(pre);return style.maxHeight==='260px'&&style.whiteSpace==='normal'&&code.maxHeight==='none'&&code.overflowY==='hidden'&&code.color===style.color&&getComputedStyle(heading).fontSize===style.fontSize&&pre.getBoundingClientRect().height===57&&code.lineHeight==='19px'&&code.paddingTop==='0px'&&code.paddingBottom==='0px'&&code.borderTopWidth==='0px'&&code.borderBottomWidth==='0px'})()")
            if (!styles) context.log('ThinkingMarkdown geometry', await webviewJS(web, "(()=>{const think=document.querySelector('.think'),pre=think.querySelector('pre');return {cap:getComputedStyle(think).maxHeight,whiteSpace:getComputedStyle(think).whiteSpace,preHeight:pre.getBoundingClientRect().height,preMax:getComputedStyle(pre).maxHeight,overflowY:getComputedStyle(pre).overflowY,headingSize:getComputedStyle(think.querySelector('h1')).fontSize,textSize:getComputedStyle(think).fontSize}})()"));
            equal(styles, true, "Thinking uses one vertical scroller and compact code and headings")
            await capture(width < 750 ? "narrow-thinking-markdown" : "thinking-markdown")
            return
        }
        if (scenario == "failed") {
            await capture("exited")
            await capture("narrow-exited")
            return
        }
        const idleHint = await webviewJS(web, "document.querySelector('#hint .ko-dots')===null")
        equal(idleHint, true)
        if (scenario == "bang" && completionCaptures) {
            await koaBangCompletion(web, width, pairedWidths, capture)
            return
        }
        const checkWorkCommand = async (command: string) => {
            const chip = web.locator('.koa-chip-work');
            await chip.click();
            await webviewUntil(web, `document.querySelector('.koa-chip-steps')?.textContent.includes(${JSON.stringify(command)})`);
            await chip.click();
        };
        if (scenario == "bang") {

                const prefix = width < 750 ? "narrow-" : ""
                async function resize(height: number) { await web.setViewportSize({ width, height }); }
                await webviewJS(web, "(()=>{window.composer.setText('!make checks DRY=1');return true})()")
                await capture(prefix + "bang")
                await webviewJS(web, "(()=>{window.composer.setText('!!git status --short');return true})()")
                await capture(prefix + "bang2")
                await resize(297)
                await webviewJS(web, "(()=>{window.composer.setText('');const transfer=new DataTransfer();transfer.items.add(new File([new Uint8Array(8192)],'notes.md'));document.querySelector('.cm-content').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:transfer}));return true})()")
                await webviewUntil(web, "document.querySelectorAll('.ko-chip').length===1&&document.querySelectorAll('.koa-chip-uploading').length===0")
                await webviewJS(web, "(()=>{window.composer.setText('!make checks DRY=1');return true})()")
                await capture(prefix + "bang-attachments")
                await webviewJS(web, "(()=>{const transfer=new DataTransfer();transfer.items.add(new File(['x'],'other.md'));document.querySelector('.cm-content').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));return true})()")
                await webviewUntil(web, "document.querySelector('.attach-notice').textContent==='a command takes no attachments'&&!document.querySelector('.attach-notice').hidden")

                await webviewJS(web, "(()=>{document.querySelector('.ko-chip-remove').click();window.composer.setText('');return true})()")
                await resize(557)
                await advance()
                await webviewUntil(web, "document.querySelectorAll('.cmdrun').length===5")
                await capture(prefix + "bang-runs")
                await resize(327)
                for (const [name, command] of [["done", "make checks DRY=1"], ["error", "make verify STAGES=unit"], ["cancelled", "make e2e"], ["truncated", "find . -type f"], ["quiet", "git status --short"]]) {
                    await advance()
                    await webviewUntil(web, `document.querySelectorAll('.cmdrun').length===1&&document.querySelector('.cmdrun .ko-run-command')?.textContent===${JSON.stringify(command)}`)
                    await capture(prefix + "bang-" + name)
                }
                await advance()
                await webviewUntil(web, "document.querySelectorAll('.cmdrun').length===0")
                await resize(217)
                await webviewJS(web, "koaCall('prompt',{sessionId:document.body.dataset.sessionId,topic:" + fixtureTopicJSON + ",text:'!make verify STAGES=unit',mode:'prompt',attachments:[],sendId:crypto.randomUUID()}).then(r=>r.json())")
                await checkWorkCommand('make verify STAGES=unit');
                equal(await web.locator('.cmdrun .live').count(), 0, 'A running command is not in the chat');
                await capture(prefix + "bang-running")
                await webviewJS(web, "koaCall('abort',{sessionId:document.body.dataset.sessionId,target:'command'}).then(r=>r.json())")
                await webviewUntil(web, koaIdle)
                await advance()
                await webviewUntil(web, `${koaWorking}`)
                await webviewJS(web, "(()=>{window.composer.setText('!git status --short');return true})()")
                await capture(prefix + "bang-typing")
                await webviewJS(web, `(()=>{Date.now=()=>${stamp + 14000};return true})()`)
                await webviewJS(web, "koaCall('prompt',{sessionId:document.body.dataset.sessionId,topic:" + fixtureTopicJSON + ",text:'!git status --short',mode:'prompt',attachments:[],sendId:crypto.randomUUID()}).then(r=>{window.composer.setText('');return r.json()})")
                await checkWorkCommand('git status --short');
                await capture(prefix + "bang-busy")
                await webviewJS(web, "koaCall('abort',{sessionId:document.body.dataset.sessionId,target:'command'}).then(r=>r.json())")
                await advance()
                await webviewUntil(web, "document.querySelector('.cmdrun .ex')?.textContent==='cancelled'")
                await resize(327)
                await capture(prefix + "bang-completed")

            return
        }
        if (scenario == "notices") {
            await webviewJS(web, '(()=>{' + followHelpers + "push({type:'reset',epoch:'notice-lines',more:false,items:[{seq:0,revision:0,at:1,final:true,kind:'failure',text:{text:'one\\ntwo\\nthree\\nfour\\nfive',cut:0}}]});return true})()");
            await webviewUntil(web, "!!document.querySelector('.ko-notice-clamp')");
            const visibleLines = "(()=>{const text=document.querySelector('.ko-notice-text'),range=document.createRange(),clip=text.getBoundingClientRect();range.selectNodeContents(text);return [...range.getClientRects()].filter(rect=>rect.width>0&&rect.top<clip.bottom&&rect.bottom>clip.top).length})()";
            equal(await webviewJS(web, visibleLines), 3, 'A plain-text notice shows three separate lines before expansion');
            await web.locator('.nrow .ko-more').click();
            equal(await webviewJS(web, visibleLines), 5, 'A plain-text notice shows all five lines after expansion');
            const table = '| Head |\n| --- |\n| Cell |';
            const users = ['```\ncode\n```', table, '---'].map((text, seq) => ({
                seq, revision: 0, at: 1, final: true, kind: 'user', text, images: [], attachments: [],
            }));
            const assistant = {seq: 3, revision: 0, at: 1, final: true, kind: 'assistant', stop: 'stop', error: '',
                blocks: [{type: 'text', text: table + '\n\nBetween tables.\n\n' + table}]};
            await webviewJS(web, '(()=>{' + followHelpers + `push(${JSON.stringify({type:'reset',epoch:'block-time',more:false,items:[...users,assistant]})});return true})()`);
            await webviewUntil(web, "document.querySelectorAll('.user').length===3&&document.querySelectorAll('.assistant table').length===2");
            await assertMessageTime(web);
            equal(await webviewJS(web, "getComputedStyle(document.querySelectorAll('.assistant table')[1]).overflowX"), 'auto', 'A later assistant table scrolls within the text measure');
            await driveNoticeList(web, width, height, stamp + 12000, capture)
            return
        }
        if (scenario == "latest") {
            const prefix = width < 600 ? "narrow-latest-" : "latest-"
            await webviewUntil(web, "document.querySelectorAll('.assistant').length===6")
            await webviewJS(web, "(()=>{const scroll=document.querySelector('#scroll');scroll.scrollTop=scroll.scrollHeight;scroll.dispatchEvent(new Event('scroll'));scroll.dispatchEvent(new WheelEvent('wheel',{deltaY:-1,bubbles:true}));scroll.scrollTop=0;scroll.dispatchEvent(new Event('scroll'));return true})()")
            await webviewUntil(web, "(()=>{const scroll=document.querySelector('#scroll');return scroll.scrollTop===0&&scroll.scrollHeight-scroll.clientHeight>1})()")
            await advance()
            await webviewUntil(web, "document.querySelectorAll('.assistant').length===9")
            await webviewUntil(web, "document.querySelector('.koa-chip-latest')?.getAttribute('aria-label')==='3 new messages'")
            latestText = "3 new messages"
            const latestSpacing = await webviewJS<number[]>(web, "(()=>{const latest=document.querySelector('.koa-chip-latest'),row=latest.getBoundingClientRect(),label=latest.lastElementChild.getBoundingClientRect(),dock=latest.closest('.koa-dock').getBoundingClientRect(),foot=document.querySelector('.koa-dock .ko-foot-cell:last-child').getBoundingClientRect();return [row.height,dock.top-row.bottom,label.right-foot.right]})()");
            for (const [actual, expected] of latestSpacing.map((actual, index) => [actual, [22,6,0][index]])) near(actual, expected, .5, 'Latest height, lower gap and right ink edge');
            await capture(prefix + "new")
            await webviewJS(web, "(()=>{const scroll=document.querySelector('#scroll');const second=document.querySelector('[data-seq=\"13\"]'),third=document.querySelector('[data-seq=\"14\"]');scroll.scrollTop+=(second.getBoundingClientRect().top+third.getBoundingClientRect().top)/2-document.querySelector('#dock').getBoundingClientRect().top;scroll.dispatchEvent(new Event('scroll'));return true})()")
            await webviewJS(web, "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
            await webviewUntil(web, "document.querySelector('.koa-chip-latest')?.getAttribute('aria-label')==='1 new messages'")
            latestText = "1 new messages"
            await capture(prefix + "reader")
            const following = await webviewJS<boolean[]>(web, `(async()=>{const latest=document.querySelector('.koa-chip-latest'),s=document.querySelector('#scroll'),visible=[];
              latest.click();for(let i=0;i<8;i++)await new Promise(resolve=>requestAnimationFrame(()=>{
                if(s.scrollHeight-s.clientHeight-s.scrollTop<=1)visible.push(!!document.querySelector('.koa-chip-latest'));resolve()
              }));return visible})()`);
            require(following.length>0&&following.every(value=>!value), 'Latest still present after following: '+JSON.stringify(following));
            await webviewUntil(web, "!document.querySelector('.koa-chip-latest')&&(()=>{const s=document.querySelector('#scroll');return Math.abs(s.scrollHeight-s.clientHeight-s.scrollTop)<=1})()&&" + koaIdle)
            return
        }
        if (scenario == "commands") {

                const prefix = width < 600 ? "narrow-commands-" : "commands-"
                async function submit(text: string) {
                    const value = JSON.stringify(text)
                    await webviewJS(web, `koaCall('prompt',{sessionId:document.body.dataset.sessionId,topic:${fixtureTopicJSON},text:${value},mode:'prompt',attachments:[],sendId:crypto.randomUUID()}).then(async r=>{const body=await r.json();if(!r.ok)throw Error(body.message);return body})`)
                }
                await submit("/export " + join(home, "export.html"))
                await webviewUntil(web, "document.querySelectorAll('.nrow').length===1")
                await capture(prefix + "export")
                if (width < 600) {
                    await advance()
                    await webviewUntil(web, "document.querySelector('.nrow .ko-path')!==null")
                    await capture(prefix + "export-open")
                }
                await submit("/settings")
                await webviewUntil(web, "document.querySelector('.nrow:has(.ko-notice-warning)')!==null")
                await capture(prefix + "refused")
                await submit("/session")
                await webviewUntil(web, "document.querySelector('.nrow .ko-facts')!==null")
                await capture(prefix + "session")
                await submit("/compact")

                await webviewUntil(web, "document.querySelector('.koa-chip-word')?.textContent==='compacting'")
                await capture(prefix + "compacting")
                await advance()
                await webviewUntil(web, "document.querySelector('.koa-chip-word')?.textContent!=='compacting'")
                await advance()
                await submit("/compact")
                await webviewUntil(web, "document.querySelector('.koa-chip-word')?.textContent==='compacting'")
                await webviewJS(web, "koaCall('abort',{sessionId:document.body.dataset.sessionId,target:'turn'}).then(r=>r.json())")
                await webviewUntil(web, "document.querySelector('.koa-chip-word')?.textContent!=='compacting'")
                await advance()
                await submit("/compact")
                await webviewUntil(web, "document.querySelector('.koa-chip-word')?.textContent!=='compacting'")
                await webviewJS(web, "(()=>{window.composer.setText('');window.composer.focus();document.execCommand('insertText',false,'/');return true})()")
                await webviewUntil(web, "document.querySelectorAll('.koa-complete li').length>0")
                await capture(prefix + "popup")

            return
        }
        if (scenario == "sessions") {
                if (key === 'StartupResume') {
                    const plain = "!document.querySelector('#sessions .ko-path-row,#topics > *,#model,#thinking,#context-bar,#percent')&&!!document.querySelector('#cwd')&&getComputedStyle(document.querySelector('#dock .ko-band'),'::before').backgroundColor===getComputedStyle(document.querySelector('.koa-session-controls')).color"
                    const foot = "JSON.stringify([document.querySelector('#dock .ko-foot-cells').getBoundingClientRect().height,document.querySelector('#dock .ko-band').getBoundingClientRect().height,document.querySelector('#cwd').getBoundingClientRect().right,getComputedStyle(document.querySelector('#dock .ko-band'),'::before').width])"
                    await webviewUntil(web, plain)
                    const startupFoot = await webviewJS(web, foot)
                    await capture('startup-loading')
                    await release('session-list')
                    await webviewUntil(web, "document.querySelectorAll('#sessions [role=option]').length===9&&document.activeElement===document.querySelector('.cm-content')")
                    equal(await webviewJS(web, plain), true, 'The loaded startup list still shows no session chrome')
                    equal(await webviewJS(web, foot), startupFoot, 'The foot and band stay the same height when rows arrive')
                    await capture('startup-picker')
                    await resizeKoa(web, 448, height)
                    equal(await webviewJS(web, plain), true, 'The narrow startup list also shows no session chrome')
                    await resizeKoa(web, width, height)
                    await web.keyboard.press('Escape')
                    await webviewUntil(web, "document.querySelector('#sessions').hidden&&document.querySelector('#model')?.textContent==='claude-opus-5-5'")
                    await webviewJS(web, "(()=>{window.composer.setText('/resume');document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));return true})()")
                    await webviewUntil(web, "!!document.querySelector('#sessions .ko-path-row')&&!!document.querySelector('#sessions .ko-dots')")
                    equal(await webviewJS(web, foot), startupFoot, 'The startup foot and band share /resume geometry')
                    await release('session-list')
                    return
                }
                const prefix = width < 600 ? "narrow-sessions-" : "sessions-"
                await webviewJS(web, "(()=>{window.composer.setText('/resume');document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));return true})()")
                await webviewJS(web, "window.composer.setText('!printf first\\nsecond\\nthird')")
                await release("session-prompt")
                await webviewUntil(web, "!document.querySelector('#sessions').hidden&&!!document.querySelector('#sessions .ko-dots')")
                await capture(prefix + "loading")
                await release("session-list")
                await webviewUntil(web, "document.querySelectorAll('#sessions [role=option]').length===9")
                equal(await webviewJS(web, "(()=>{const rows=[...document.querySelectorAll('#sessions [role=option]')],bottom=rows[0].getBoundingClientRect(),dock=document.querySelector('#dock').getBoundingClientRect();return rows[0].textContent.includes('sidebar-right')&&rows[1].getAttribute('aria-selected')==='true'&&Math.abs(bottom.bottom-dock.top)<1&&rows[1].getBoundingClientRect().top<bottom.top&&document.activeElement===document.querySelector('.cm-content')})()"), true, 'The newest row is at the band, the first other session is marked, and keys stay in the composer')
                equal(await webviewJS(web, "(()=>{const list=document.querySelector('.koa-sessions-bottom').getBoundingClientRect(),row=document.querySelector('#sessions [aria-selected=true]').getBoundingClientRect(),text=document.querySelector('#sessions [aria-selected=true] .koa-session-name').getBoundingClientRect(),band=document.querySelector('#dock .ko-band').getBoundingClientRect(),side=parseFloat(getComputedStyle(document.querySelector('#dock .ko-band')).paddingLeft);return Math.abs(list.left)<1&&Math.abs(list.right-band.right)<1&&Math.abs(row.left)<1&&Math.abs(row.right-list.right)<1&&Math.abs(text.left-side)<1})()"), true, 'The list shares the band measure; marked lines start at the pane edge and text starts at the side padding')
                await capture(prefix + "pick")
                await webviewJS(web, "(()=>{window.sessionScroll=JSON.stringify({top:document.querySelector('#scroll').scrollTop,memory:history.state?.scroll});const native=window.fetch;window.sessionRequests=[];window.fetch=(...args)=>{window.sessionRequests.push(String(args[0]));return native(...args)};return true})()")
                for (const [key,index] of [['ArrowUp',2],['ArrowDown',1],['Home',8],['End',0],['ArrowUp',1]] as const) {
                    await web.keyboard.press(key)
                    if (key === 'End') { await web.keyboard.press('Enter'); equal(await webviewJS(web, "!document.querySelector('#sessions').hidden"), true, 'Return on the current session does not send or switch'); }
                    equal(await webviewJS(web, `(()=>{const rows=[...document.querySelectorAll('#sessions [role=option]')];return rows[${index}].getAttribute('aria-selected')==='true'&&window.composer.text()===''})()`), true, 'Session keys select without editing the search')
                }
                await web.locator('#thinking').click()
                await webviewUntil(web, "!document.querySelector('#picker').hidden")
                await webviewUntil(web, "!!document.activeElement?.closest('#picker')")
                await web.keyboard.press('Enter')
                await webviewUntil(web, "document.querySelector('#picker').hidden||!!document.querySelector('[role=alert]')")
                equal(await webviewJS(web, "(()=>{const picker=document.querySelector('#picker');return picker.hidden?true:JSON.stringify({focus:document.activeElement?.outerHTML,selected:picker.querySelector('[aria-selected=true]')?.textContent,error:document.querySelector('[role=alert]')?.textContent,requests:window.sessionRequests})})()"), true, 'Return chooses a thinking level, not a session')
                await web.locator('#thinking').click()
                await webviewUntil(web, "!document.querySelector('#picker').hidden")
                await web.keyboard.press('Escape')
                equal(await webviewJS(web, "!document.querySelector('#sessions').hidden&&document.querySelector('#picker').hidden"), true, 'Escape closes the foot picker before Sessions')
                await webviewJS(web, "(()=>{document.querySelector('.cm-content').blur();document.body.focus();document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'s',bubbles:true,cancelable:true}));return true})()")
                equal(await webviewJS(web, "window.composer.text()==='s'&&document.activeElement===document.querySelector('.cm-content')"), true, 'Typing from the path row returns to the composer')
                await webviewJS(web, "window.composer.setText('s',{anchor:0,head:0})");
                await web.keyboard.press('Control+p'); await web.keyboard.press('Control+n');
                equal(await webviewJS(web, "window.composer.text()"), 's', 'History keys keep the session search text');
                await web.keyboard.press('Escape')
                equal(await webviewJS(web, "JSON.stringify({top:document.querySelector('#scroll').scrollTop,memory:history.state?.scroll})===window.sessionScroll&&!window.sessionRequests.some(path=>path.includes('/prompt')||path.includes('/history'))"), true, 'Search keys neither send, recall history nor move the transcript')
                await web.setViewportSize({width, height:260})
                await webviewUntil(web, "innerHeight===260")
                await web.keyboard.press('Tab')
                await webviewUntil(web, "document.querySelectorAll('#sessions [role=option]').length===10")
                await webviewUntil(web, "(()=>{const s=document.querySelector('.koa-sessions-scroll');return s.scrollHeight>s.clientHeight&&Math.abs(s.scrollHeight-s.clientHeight-s.scrollTop)<1})()")
                equal(await webviewJS(web, "(()=>{const s=document.querySelector('.koa-sessions-scroll');return s.scrollTop>0})()"), true, 'A long list starts at its bottom')
                await web.setViewportSize({width, height})
                async function columnsAlign() {
                    equal(await webviewJS(web, "(()=>{const range=document.createRange(),right=node=>{range.selectNodeContents(node);return range.getBoundingClientRect().right},counts=[...document.querySelectorAll('#sessions .koa-session-count')].filter(node=>getComputedStyle(node).display!=='none').map(right);return counts.every(value=>Math.abs(value-counts[0])<.5)})()"), true, 'Count text ends at the same x across rows')
                    equal(await webviewJS(web, "(()=>{const labels=[...document.querySelectorAll('#sessions time.ko-time')];return labels.length>0&&labels.every(label=>label.title===new Intl.DateTimeFormat(undefined,{dateStyle:'full',timeStyle:'short'}).format(new Date(label.dateTime))&&!getComputedStyle(label).fontFamily.toLowerCase().includes('monospace'))})()"), true, 'Session times use prose and carry exact local tooltips')
                    equal(await webviewJS(web, "(()=>{const range=document.createRange(),right=node=>{range.selectNodeContents(node);return range.getBoundingClientRect().right},edge=right(document.querySelector('.koa-session-controls .ko-toggle-word:last-child'));return [...document.querySelectorAll('#sessions .ko-time')].every(node=>Math.abs(right(node)-edge)<.5)})()"), true, 'Time text ends at the band scope text edge')
                    equal(await webviewJS(web, "(()=>{const rows=[...document.querySelectorAll('#sessions .ko-columns')],cells=['.koa-session-name','.koa-session-first','.koa-session-directory','.koa-session-count','.ko-time'];return cells.every(selector=>{const lefts=rows.map(row=>row.querySelector(selector)).filter(cell=>getComputedStyle(cell).display!=='none').map(cell=>cell.getBoundingClientRect().left);return lefts.every(left=>Math.abs(left-lefts[0])<.5)})})()"), true, 'Every session column starts at one x across all rows')
                    equal(await webviewJS(web, "(()=>{const cell=[...document.querySelectorAll('#sessions .koa-session-directory')].find(cell=>cell.textContent.includes('a-very-long-directory')),style=getComputedStyle(cell);return cell.scrollWidth>cell.clientWidth&&style.direction==='rtl'&&style.textOverflow==='ellipsis'&&getComputedStyle(cell.querySelector('bdi')).direction==='ltr'&&style.fontFamily===getComputedStyle(document.querySelector('#cwd')).fontFamily})()"), true, 'A long path uses the code font and start ellipsis around isolated text')
                }
                await webviewJS(web, "window.composer.setText('sde')")
                await webviewUntil(web, "document.querySelectorAll('#sessions [role=option]').length>0&&document.querySelectorAll('#sessions [role=option]').length<10")
                equal(await webviewJS(web, "document.querySelector('#sessions [role=option]').textContent.includes('sidebar-right')&&!!document.querySelector('#sessions .ko-match')"), true, 'The newest letters-in-order match is the lowest row')
                await capture(prefix + "filtered")
                await webviewJS(web, "window.composer.setText('no-such-session')")
                await webviewUntil(web, "document.querySelector('#sessions .ko-empty')?.textContent==='No sessions match'")
                await capture(prefix + "no-match")
                for (const search of ['!ls', '/model', '@agent']) {
                    await webviewJS(web, `window.composer.setText(${JSON.stringify(search)})`)
                    equal(await webviewJS(web, "!window.composer.bash()&&!document.querySelector('.koa-complete')"), true, 'Session search is plain text')
                }
                await web.keyboard.press('Escape')
                await webviewUntil(web, "document.querySelectorAll('#sessions [role=option]').length===10&&window.composer.text()===''")
                await capture(prefix + "search-empty")
                await columnsAlign()
                if (width >= 600) {
                    await web.setViewportSize({width:400,height})
                    await columnsAlign()
                    await capture("sessions-400")
                    equal(await webviewJS(web, "(()=>{const row=document.querySelector('#sessions .ko-columns'),name=row.querySelector('.koa-session-name').getBoundingClientRect(),first=row.querySelector('.koa-session-first').getBoundingClientRect();return first.top>=name.bottom&&getComputedStyle(row.querySelector('.koa-session-count')).display==='none'})()"), true, 'A 400-wide session row has two lines and no count')
                    await web.setViewportSize({width,height})
                }
                await web.keyboard.press('Escape')
                await web.locator('#sessions').waitFor({ state: 'hidden' })
                equal(await webviewJS(web, "window.composer.text()==='!printf first\\nsecond\\nthird'&&!!window.composer.bash()"), true, 'Closing Sessions restores the exact multiline command and bash mode')
                await webviewJS(web, "window.composer.setText('/resume')")
                await web.keyboard.press('Enter')
                await webviewUntil(web, "document.querySelector('#sessions .ko-empty')?.textContent.includes('no sessions')")
                await capture(prefix + "empty")
                await web.keyboard.press('Escape')
                await webviewJS(web, `(()=>{void koaCall('sessionsSwitch',{sessionId:document.body.dataset.sessionId,path:${JSON.stringify(home + "/sessions/2026-11-10T09-00-00-000Z_00000000-0000-7000-8000-000000000002.jsonl")}});return true})()`)
                await webviewUntil(web, "document.querySelector('#items').inert")
                equal(await webviewJS(web, "document.body.dataset.sessionId==='00000000-0000-7000-8000-000000000001'&&document.querySelector('#items').textContent.includes('Verify the sidebar unit')&&!document.querySelector('#items').textContent.includes('Agent cards render Markdown')"), true, 'A held session switch keeps the old session visible and uncommitted')
                await release("session-switch")
                await webviewUntil(web, `${koaIdle}&&document.body.dataset.sessionId==='00000000-0000-7000-8000-000000000002'&&document.querySelector('#items [data-key=r2] .transcript-run')`);
                await openWorkedRuns(web);
                await webviewUntil(web, "document.querySelector('#items [data-key=r2] .step .notice')?.textContent.includes('session: koa-md · 96 messages')");
                await capture(prefix + "after")
                await webviewJS(web, "koaCall('prompt',{sessionId:document.body.dataset.sessionId,topic:" + fixtureTopicJSON + ",text:'!make verify STAGES=unit',mode:'prompt',attachments:[],sendId:crypto.randomUUID()}).then(r=>r.json())")
                await checkWorkCommand('make verify STAGES=unit');
                await webviewJS(web, "(()=>{window.composer.setText('/resume');document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));return true})()")
                await webviewUntil(web, "document.querySelector('#dialogs .koa-question-detail')?.textContent==='a command is running; it will be cancelled.'")
                await capture(prefix + "confirm-bash")
                await webviewJS(web, "(()=>{document.querySelector('#dialogs .koa-question').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return koaCall('abort',{sessionId:document.body.dataset.sessionId,target:'command'}).then(r=>r.json())})()")
                await webviewUntil(web, `document.querySelectorAll('.cmdrun').length===0&&${koaIdle}`)
                await advance()
                await webviewUntil(web, `${koaWorking}&&!document.querySelector('#presentation')`)
                await ready(web)
                await webviewJS(web, "(()=>{window.composer.setText('/resume');document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));return true})()")
                await webviewUntil(web, "!!document.querySelector('#dialogs .koa-question')&&document.querySelector('#dialogs .koa-question-head>:first-child')?.textContent==='Switch session?'&&document.querySelector('#dialogs .koa-question-detail')?.textContent==='koa is working on a turn; it will be aborted.'")
                await capture(prefix + "confirm")
                await webviewJS(web, "(()=>{document.querySelector('#dialogs .koa-question').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return koaCall('abort',{sessionId:document.body.dataset.sessionId,target:'turn'}).then(r=>r.json())})()")
                await webviewUntil(web, "document.querySelector('#items').textContent.includes('aborted')")
                await webviewJS(web, "(()=>{window.composer.setText('/new');document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));return true})()")
                await webviewUntil(web, `${koaIdle}&&window.composer.text()===''&&document.querySelector('#items [data-key=r0] .transcript-run')&&!document.querySelector('#items').textContent.includes('Done:')`);
                await openWorkedRuns(web);
                await webviewUntil(web, "document.querySelector('#items [data-key=r0] .step .notice')?.textContent.includes('new session')");
                await capture(prefix + "new")

            return
        }
        if (scenario == "questions") {
            await webviewUntil(web, "document.querySelectorAll('.ko-option').length===13")
            const structure = await webviewJS(web, "(()=>{const first=document.querySelector('.assistant li'),paragraph=Array.from(document.querySelectorAll('.assistant p')).find(p=>p.textContent.includes('Do you want'));return first.querySelectorAll('[role=button]').length===2&&first.querySelectorAll('button').length===1&&paragraph.querySelector('.ko-option-set').nextSibling.textContent.startsWith(' It costs')&&!document.querySelector('.assistant').textContent.match(/[\\uE010-\\uE012]/)})()")
            equal(structure, true)
            await webviewJS(web, "(()=>{const style=document.createElement('style');style.textContent='.ko-option.snapshot-hover{background:color-mix(in srgb,var(--ko-color-4) 12%,var(--ko-bg));text-decoration-color:var(--ko-color-4)}.ko-option-set .snapshot-hover{border-color:var(--ko-color-4)}';document.head.append(style);const choices=document.querySelectorAll('.assistant li');choices[0].querySelectorAll('.ko-option')[1].classList.add('snapshot-hover');choices[1].querySelector('button').classList.add('snapshot-hover');return true})()")
            await capture("questions-reply")
            await capture("narrow-questions-reply")
            const answered = await webviewJS(web, "(()=>{const rows=document.querySelectorAll('.assistant li');rows[0].querySelectorAll('.ko-option')[1].dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));rows[1].querySelector('button').click();document.querySelectorAll('.snapshot-hover').forEach(b=>b.classList.remove('snapshot-hover'));return window.composer.text()})()")
            equal(answered, "> Should I push now, or wait for CI on the rebase?\n\nwait for CI\n\n> The breadcrumb test is flaky on Linux. I recommend skipping it on Linux for now.\n\nYes")
            await capture("questions-answered")
            await capture("narrow-questions-answered")
            const clicks = await webviewJS(web, "(()=>{const rows=document.querySelectorAll('.assistant li'),editor=window.composer;rows[0].querySelector('.ko-option').dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true}));if(!editor.text().includes('\\n\\npush now\\n\\n> ')||document.querySelectorAll('.ko-option[aria-pressed=true]').length!==2)return 'replace';rows[0].querySelector('.ko-option-set button').click();if(!editor.text().includes('rebase?\\n\\n\\n\\n> '))return 'Other';const open=Array.from(document.querySelectorAll('.ko-option-set button')).find(b=>b.textContent==='Answer');open.click();editor.setText(editor.text()+'Food');open.click();if(!editor.text().endsWith('called?\\n\\nFood'))return 'Answer';editor.setText('');if(document.querySelector('.ko-option[aria-pressed=true]'))return 'clear selected';editor.setText('not a boundary > Should I push now, or wait for CI on the rebase?\\npush now');if(rows[0].querySelector('.ko-option[aria-pressed=true]'))return 'invalid quote boundary selected';editor.setText('');return 'ok'})()")
            equal(clicks, "ok")
            await advance()
            await webviewUntil(web, "document.querySelectorAll('.assistant').length===2&&document.querySelectorAll('.ko-option-set').length===10")
            await capture("questions-ordered")
            await capture("narrow-questions-ordered")
            const marked = await webviewJS(web, "(()=>{const reply=document.querySelectorAll('.assistant')[1];if(!reply.textContent.includes('Literal �999;x�')||/[\\uE010-\\uE012]/.test(reply.textContent)||!reply.querySelector('.ko-option code')||!reply.querySelector('.ko-option strong')||!reply.querySelector('li .ko-option-set')||!reply.querySelector('h2 .ko-option-set')||!reply.querySelector('td .ko-option-set'))return reply.innerHTML;reply.querySelector('.ko-option code').parentElement.click();return window.composer.text()})()")
            equal(marked, "> 😀 Pick one or two?\n\none")
            return
        }
        if (scenario == "composer" && phases.includes("foot-responsive")) {

                async function widths(state: string, sizes: [number, number][] = [[674,656],[554,536],[374,352],[250,232],[190,168]]) {
                    for (const [label, size] of sizes) {
                        await web.setViewportSize({ width: size, height: height })
                        const viewportWidth = Number(viewport().width)
                        await webviewUntil(web, `innerWidth===${viewportWidth}`)
                        const fits = await webviewJS(web, "(()=>{const foot=document.querySelector('.ko-foot-cells'),field=document.querySelector('#field');return foot.scrollWidth<=foot.clientWidth&&foot.getBoundingClientRect().right<=field.getBoundingClientRect().right})()")
                        equal(fits, true, `The foot stays inside the field at pane width ${viewportWidth}`)
                        let afterLight: (() => Promise<void>) | undefined
                        if (state == "working" && label == 674) {
                            afterLight = async () => {
                                await advance()
                                await webviewUntil(web, "!!document.querySelector('.koa-chip-work .ko-dots')")
                            }
                        } else { afterLight = undefined }
                        const captureName = `foot-responsive-${label}-` + state
                        await captureFrames(captureName, afterLight)
                    }
                }
                await widths("idle")
                await web.setViewportSize({ width: 352, height: height })
                const pickerViewportWidth = Number(viewport().width)
                await webviewUntil(web, `innerWidth===${pickerViewportWidth}&&document.querySelector('#model-cell').offsetParent===null`)
                await webviewJS(web, "(()=>{window.composer.setText('/model');document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:13,bubbles:true,cancelable:true}));return true})()")
                await webviewUntil(web, "(()=>{const r=document.querySelector('#picker > .ko-popup')?.getBoundingClientRect();return !!r&&!document.querySelector('#picker').hidden&&!!document.querySelector('#picker .ko-row-name')&&r.height>0&&r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth})()")
                const modelPickerFits = await webviewJS(web, "(()=>{const r=document.querySelector('#picker > .ko-popup').getBoundingClientRect();return r.height>0&&r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth?true:JSON.stringify({picker:r,width:innerWidth,height:innerHeight,field:document.querySelector('#field').getBoundingClientRect()})})()")
                equal(modelPickerFits, true, "The model picker stays inside the viewport when its foot cell is hidden")
                const fallback = await webviewJS<{left:number;bottom:number;field:number}>(web, "(()=>{const popup=document.querySelector('#picker .ko-popup').getBoundingClientRect(),field=document.querySelector('#field').getBoundingClientRect();return {left:popup.left,bottom:popup.bottom,field:field.top}})()");
                near(fallback.left, 8, 1, 'The pane inset wins when the word is hidden');
                near(fallback.field-fallback.bottom, 4, 1, 'A hidden word anchors its picker over the draft');
                await capture("foot-responsive-374-picker")
                await webviewJS(web, "(()=>{document.querySelector('#picker').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));window.composer.setText('/thinking');document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:13,bubbles:true,cancelable:true}));return true})()")
                await webviewUntil(web, "(()=>{const r=document.querySelector('#picker > .ko-popup')?.getBoundingClientRect();return !!r&&!document.querySelector('#picker').hidden&&document.querySelector('#picker [role=dialog]')?.getAttribute('aria-label')==='Thinking'&&r.height>0&&r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth})()")
                const thinkingPickerFits = await webviewJS(web, "(()=>{const r=document.querySelector('#picker > .ko-popup').getBoundingClientRect();return r.height>0&&r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth?true:JSON.stringify({picker:r,width:innerWidth,height:innerHeight,field:document.querySelector('#field').getBoundingClientRect()})})()")
                equal(thinkingPickerFits, true, "The thinking picker stays inside the viewport when its foot cell is hidden")
                await webviewJS(web, "(()=>{document.querySelector('#picker').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true})()")
                await webviewJS(web, "(()=>{window.composer.setText('!make checks');return true})()")
                await webviewUntil(web, "document.querySelector('#field').classList.contains('ko-draft-code')")
                await widths("run")
                await webviewJS(web, "(()=>{const nativeFetch=window.fetch;window.fetch=(url,options)=>url==='/@rpc/koa-api/complete'?new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true})):nativeFetch(url,options);window.composer.setText('!git checkout kido-');document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',keyCode:9,bubbles:true,cancelable:true}));return true})()")
                await webviewUntil(web, "document.querySelector('#prompt .ko-dots')!==null")
                await widths("completing")
                await webviewJS(web, `(()=>{window.composer.setText('');Date.now=()=>${stamp + 754000};return true})()`)
                await advance()
                await webviewUntil(web, `${koaWorking}`)
                await widths("working")
                await webviewJS(web, "(()=>{footSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...footState,cwd:footState.home+'/Workspace/kido-sidebar-layout/app/App/SidebarFeed'})}));return true})()")
                await widths("cwd")
                await webviewJS(web, "(()=>{footSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...footState,model:{provider:'anthropic',id:'claude-opus-5-5-with-a-long-provider-specific-model-identifier-20261110'}})}));return true})()")
                await widths("long-model", [[674,656],[420,400]])

            return
        }
        if (scenario == "composer") {
            await driveComposer(web, phases, stamp, capture, advance)
            return
        }
        if (phases.includes("geometry")) {
            await webviewJS(web, "(()=>{document.querySelector('#model').focus();return true})()")
            await webviewJS(web, "(()=>{document.activeElement.click();return true})()")
            await webviewUntil(web, "!document.querySelector('#picker').hidden&&document.querySelector('#picker [role=dialog]')?.getAttribute('aria-label')==='Model'")
            if (width > 750) {
                await webviewJS(web, "(()=>{document.querySelector('#picker').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));document.querySelector('#model').focus();return true})()")
                await webviewJS(web, "(()=>{document.querySelector('#thinking').focus();return true})()")
                await webviewJS(web, "(()=>{document.activeElement.click();return true})()")
                await webviewUntil(web, "!document.querySelector('#picker').hidden&&document.querySelector('#picker [role=dialog]')?.getAttribute('aria-label')==='Thinking'")
            } else {
                const levels = await webviewJS(web, "!!document.querySelector('#picker .ko-row-name')")
                equal(levels, true, "The narrow model picker keeps levels reachable")
            }
            return
        }
        if (scenario == "jobs") {
            await driveJobs(web, phases, capture)
            return
        }
        if (scenario == "views") {
            await driveViews(web, width, height, key == "ViewBar", pairedWidths, capture, advance)
            return
        }
        if (scenario == "agents") {

                const prefix = width < 750 ? "narrow-agents-" : "agents-"
                async function size(height: number) { await web.setViewportSize({ width, height }); }
                async function openRuns(firstStep = false) {
                    await webviewUntil(web, "!document.querySelector('#older').hidden||!!document.querySelector('.transcript-run')");
                    await webviewJS(web, "(()=>{const older=document.querySelector('#older');if(!older.hidden)older.click()})()");
                    await webviewUntil(web, "document.querySelector('#older').hidden");
                    await openWorkedRuns(web);
                    if (firstStep) await webviewJS(web, "(()=>{const line=document.querySelector('.step>.ko-run-line');if(line?.getAttribute('aria-expanded')==='false')line.click()})()")
                }
                async function aligned() {
                    const result = await webviewJS(web, "(()=>{const column=document.querySelector('#transcript'),edge=column.getBoundingClientRect().right-parseFloat(getComputedStyle(column).paddingRight),scroll=document.querySelector('#scroll').getBoundingClientRect();return Array.from(document.querySelectorAll('.user time,.transcript-run .ko-time')).every(time=>Math.abs(time.getBoundingClientRect().right-edge)<.5)&&Array.from(document.querySelectorAll('.user')).every(card=>{const r=card.getBoundingClientRect();return Math.abs(r.left-scroll.left)<.5&&Math.abs(r.right-Math.min(scroll.right,720))<.5&&Math.abs(card.querySelector('.t').getBoundingClientRect().left-scroll.left-parseFloat(getComputedStyle(card).paddingLeft))<.5})})()")
                    if (!result) context.log('Agents geometry', await webviewJS(web, "(()=>{const column=document.querySelector('#transcript'),edge=column.getBoundingClientRect().right-parseFloat(getComputedStyle(column).paddingRight),scroll=document.querySelector('#scroll').getBoundingClientRect();return {edge,timeRights:Array.from(document.querySelectorAll('.user time,.transcript-run .ko-time'),time=>time.getBoundingClientRect().right),scroll:[scroll.left,scroll.right],bands:Array.from(document.querySelectorAll('.user'),row=>[row.getBoundingClientRect().left,row.getBoundingClientRect().right])}})()"));
                    equal(result, true, "Times share the column edge; bands reach the pane edge and text starts at the side token")
                }
                await openRuns(); await webviewUntil(web, "document.querySelectorAll('.agent-step').length===5")
                await aligned()
                await webviewJS(web, "(()=>{document.querySelector('.agent-step>.ko-run-line').click();return true})()")
                const taskMarkdown = await webviewJS(web, "(()=>{const body=document.querySelector('.agent-body');return !!body.querySelector('ul li')&&!!body.querySelector('code')&&!!body.querySelector('strong')&&body.querySelector('a')?.getAttribute('href')==='https://example.com/sidebar'})()")
                equal(taskMarkdown, true, "Outbound task renders Markdown elements")
                await capture(prefix + "out")
                await advance(); await openRuns(); await webviewUntil(web, "document.querySelectorAll('.agent-step').length===2&&document.querySelectorAll('.agent-step .agent-name.ko-run-error').length===2")
                await size(327); await openRuns(); await aligned(); await capture(prefix + "failed")
                await advance(); await openRuns(); await webviewUntil(web, "document.querySelectorAll('.agent-step').length===5")
                await size(557); await openRuns()
                await webviewJS(web, "(()=>{document.querySelectorAll('.agent-step>.ko-run-line')[1].click();return true})()")
                const rendered = await webviewJS(web, "(()=>{const body=document.querySelectorAll('.agent-step')[1].querySelector('.agent-body');return !!body.querySelector('ul li')&&!!body.querySelector('code')&&!!body.querySelector('strong')&&body.querySelector('a')?.getAttribute('href')==='https://example.com/sidebar'&&!body.querySelector('.caret')})()")
                equal(rendered, true, "Expanded agent body renders final Markdown elements")
                await capture(prefix + "in")
                await advance(); await openRuns(); await webviewUntil(web, "document.querySelectorAll('.job-step').length===7"); await openRuns()
                await webviewJS(web, "(()=>{Array.from(document.querySelectorAll('.job-step')).find(job=>job.querySelector('.job-name').textContent==='job lint').querySelector('.ko-run-line').click();return true})()")
                await openRuns()
                const gaps = await webviewJS(web, "(()=>{const jobs=Array.from(document.querySelectorAll('.job-step')).filter(job=>job.getClientRects().length),owner=jobs[0]?.closest('.transcript-run');return !!owner&&jobs.every(job=>job.closest('.transcript-run')===owner)&&jobs.slice(1).every((job,index)=>job.previousElementSibling===jobs[index])})()")
                equal(gaps, true, "Job event steps are adjacent in one run")
                await aligned(); await capture(prefix + "jobs")
                await advance(); await openRuns(); await webviewUntil(web, "document.querySelectorAll('.job-step').length===1&&document.querySelectorAll('.agent-step').length===1")
                const summary = await webviewJS(web, "document.querySelector('.agent-preview').textContent==='Built the right-side indicators with SidebarRow.swift; see the reference. Pre-fix failures: 6 snapshot tests (SidebarTests.testIndicatorRight*) failed on the old leading column, as expected; all pass after the change.'")
                equal(summary, true, "Collapsed agent body has no Markdown syntax")

                await size(327); await capture(prefix + "fold-a")
                await webviewJS(web, "(()=>{document.querySelectorAll('.transcript-run>.ko-run-line').forEach(line=>{if(line.getAttribute('aria-expanded')!=='true')line.click()});document.querySelector('.agent-step>.ko-run-line').click();document.querySelector('.job-step>.ko-run-line').click();return true})()")
                await capture(prefix + "fold-b")
                await advance(); await openWorkedRuns(web);
                await webviewUntil(web, "document.querySelectorAll('.step').length===3&&document.querySelectorAll('.agent-step').length===0")
                await size(297); await openRuns(true); await capture(prefix + "tools")

            return
        }
        if (scenario == "paths") {
            await webviewUntil(web, "document.querySelectorAll('.path-open').length===2")
                await webviewJS(web, "(()=>{const rule=Array.from(document.styleSheets).flatMap(sheet=>Array.from(sheet.cssRules)).find(rule=>rule.selectorText==='.ko-path-open:hover');if(!rule)throw Error('Missing path hover rule');const style=document.createElement('style');style.textContent=rule.cssText.replace(':hover','.snapshot-hover');document.head.append(style);document.querySelector('.path-open').classList.add('snapshot-hover');return true})()")
                await webviewUntil(web, "getComputedStyle(document.querySelector('.path-open')).textDecorationLine.includes('underline')")
                await capture("path-links")
                await webviewJS(web, "(()=>{const code=document.querySelector('.path-open');code.dispatchEvent(new MouseEvent('mousedown',{button:0,clientX:10,clientY:10,bubbles:true}));code.dispatchEvent(new MouseEvent('click',{button:0,clientX:10,clientY:10,bubbles:true}));return true})()")
                await webviewUntil(web, "document.querySelector('.nrow:has(.ko-notice-warning)')?.textContent.includes('koa/koa.ts:120: no such file')")
                await capture("path-warning")

            return
        }
        if (scenario == "userMarkdown") {
            await webviewUntil(web, "document.querySelectorAll('.user').length===2&&document.querySelector('.user ul li')&&document.querySelector('.user pre code')&&document.querySelector('.user blockquote')")
            const markdown = await webviewJS(web, "(()=>{const user=document.querySelector('.user'),plain=Array.from(document.querySelectorAll('.user')).at(-1),assistant=document.querySelector('.assistant .ko-prose'),p=plain.querySelector('.ko-prose p'),u=user.querySelector('.t').getBoundingClientRect(),a=assistant.getBoundingClientRect(),well=plain.getBoundingClientRect(),time=plain.querySelector('time').getBoundingClientRect(),scroll=document.querySelector('#scroll').getBoundingClientRect(),font=parseFloat(getComputedStyle(p).fontSize),editor=getComputedStyle(document.querySelector('.cm-content'));return plain.querySelector('time').textContent==='14:32'&&user.querySelectorAll('ul li').length===2&&user.querySelectorAll('code').length===2&&user.querySelector('b')===null&&user.textContent.includes('<b>raw HTML stays text</b>')&&Math.abs(u.left-a.left)<.1&&Math.abs(u.right-a.right)<.1&&well.left===scroll.left&&well.right===Math.min(scroll.right,720)&&u.left-scroll.left===parseFloat(getComputedStyle(user).paddingLeft)&&getComputedStyle(p).marginTop==='0px'&&getComputedStyle(p).marginBottom==='0px'&&getComputedStyle(plain).paddingTop==='6px'&&getComputedStyle(plain).paddingBottom==='6px'&&Number.isInteger(well.height)&&Math.abs(time.top-p.getBoundingClientRect().top)<.1&&font===12&&parseFloat(editor.fontSize)===12&&Number.isInteger(parseFloat(editor.minHeight))})()")
            if (!markdown) context.log('UserMarkdown geometry', await webviewJS(web, "(()=>{const plain=Array.from(document.querySelectorAll('.user')).at(-1),p=plain.querySelector('.ko-prose p'),well=plain.getBoundingClientRect(),scroll=document.querySelector('#scroll').getBoundingClientRect();return {band:[well.left,well.right],scroll:[scroll.left,scroll.right],verticalPadding:well.height-p.getBoundingClientRect().height,bodyFont:getComputedStyle(document.body).fontSize,editorFont:getComputedStyle(document.querySelector('.cm-content')).fontSize}})()"));
            equal(markdown, true, "Markdown, first-line time, equal text widths, compact spacing and rounded composer size")
            const prefix = width < 750 ? "narrow-user-" : "user-"
            await capture(prefix + "markdown")
            for (const [name, condition] of [["quote", "document.querySelectorAll('.user').length===1&&document.querySelectorAll('.user blockquote').length===3"], ["code", "document.querySelector('.user pre code.language-json')!==null"]]) {
                await advance(); await webviewUntil(web, condition)
                await assertMessageTime(web);
                if (name == 'quote') {
                    const padding = await webviewJS(web, `(()=>{
                      const band=document.querySelector('.user'),style=getComputedStyle(band),box=band.getBoundingClientRect();
                      const prose=band.querySelector('.ko-prose'),first=prose.firstElementChild.getBoundingClientRect(),last=prose.lastElementChild.getBoundingClientRect();
                      return Math.abs(box.top+parseFloat(style.paddingTop)-first.top)<.5&&Math.abs(box.height-(last.bottom-first.top+parseFloat(style.paddingTop)+parseFloat(style.paddingBottom)))<.5;
                    })()`);
                    equal(padding, true, 'A quote-first band has only the Markdown blocks and band padding');
                }
                if (name == "code") {
                    const box = await webviewJS(web, `(()=>{
                      const pre=document.querySelector('.user pre'),stamp=pre.previousElementSibling,rest=pre.nextElementSibling;
                      return stamp?.matches('.message-time')&&pre.getBoundingClientRect().right<=stamp.getBoundingClientRect().left&&
                        rest.getBoundingClientRect().width===pre.parentElement.getBoundingClientRect().width&&
                        !pre.querySelector('.lang')&&getComputedStyle(pre.querySelector('code')).backgroundColor==='rgba(0, 0, 0, 0)';
                    })()`);
                    equal(box, true, 'A first code box stops before the time; the next block keeps the full width');
                }
                await capture(prefix + name)
            }
            return
        }
        if (scenario == "attachments") {

                const prefix = width < 750 ? "narrow-media-" : "media-"
                const shot = readFileSync(attachmentPaths.shot).toString("base64"), diagram = readFileSync(attachmentPaths.diagram).toString("base64")
                const source = JSON.stringify(attachmentPaths.source)
                const sourceBytes = readFileSync(attachmentPaths.source).toString("base64")
                await webviewJS(web, `                (()=>{
                  const bytes=text=>Uint8Array.from(atob(text),character=>character.charCodeAt(0));
                  window.attachFiles={shot:new File([bytes('${shot}')],'Screenshot 2026-11-10 at 09.11.42.png',{type:'image/png'}),diagram:new File([bytes('${diagram}')],'diagram.png',{type:'image/png'}),notes:new File([new Uint8Array(8192)],'notes.md',{type:'text/plain'}),readme:new File([new Uint8Array(3072)],'README.md',{type:'text/plain'}),source:new File([bytes('${sourceBytes}')],'SidebarRow.swift',{type:'text/plain'})};
                  window.dropAttachments=files=>{const transfer=new DataTransfer();files.forEach(file=>transfer.items.add(file));document.querySelector('.cm-content').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));return true};
                  window.clearAttachments=()=>{document.querySelectorAll('.ko-chip-remove').forEach(button=>button.click());window.composer.setText('');return true};
                  const nativeFetch=window.fetch, uploads=new Map();
                  window.fetch=async (url,options)=>{
                    const path=new URL(url,location.href).pathname;
                    if(path==='/@rpc/koa-api/attach'){
                      const {call,args}=JSON.parse(options.body), build=options.headers['X-App-Build'];
                      uploads.set(call,{name:args[0].name,build});
                    }
                    const part=/^\\/@rpc\\/@upload\\/([^/]+)\\/(0|result|abort)$/.exec(path), entry=part&&uploads.get(part[1]);
                    if(entry?.name==='kido-demo.mov'&&part[2]==='0'){
                      window.uploadHeld=true;
                      return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));
                    }
                    const response=await nativeFetch(url,options);
                    if(entry&&part[2]==='result'&&response.ok){
                      const result=await response.clone().json();
                      if(entry.name==='notes.md')window.notesPath=result.path;
                      if(entry.name==='SidebarRow.swift'){
                        window.sourcePath=result.path;
                        window.sourceUrl='/@rpc/koa-files/attachment?'+new URLSearchParams({a:JSON.stringify([{id:result.id}]),b:entry.build});
                      }
                    }
                    if(part&&(part[2]==='result'||part[2]==='abort'))uploads.delete(part[1]);
                    return response;
                  };
                  window.composer.setText('Attach these to the review');
                  const clipboard=new DataTransfer();clipboard.items.add(attachFiles.shot);clipboard.items.add(attachFiles.notes);document.querySelector('.cm-content').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:clipboard}));
                  dropAttachments([attachFiles.source]);
                  return true;
                })()
                `)
                await webviewUntil(web, "document.querySelectorAll('.ko-chip').length===3&&document.querySelectorAll('.koa-chip-uploading').length===0")
                await webviewJS(web, `(()=>{const large=new File([],'archive.tar.gz'),movie=new File([new Uint8Array(1)],'kido-demo.mov');Object.defineProperty(large,'size',{value:65*1048576});dropAttachments([movie,large]);return true})()`)
                await webviewUntil(web, "document.querySelectorAll('.ko-chip').length===5&&window.uploadHeld===true&&document.querySelectorAll('.koa-chip-uploading').length===1&&document.querySelectorAll('.ko-chip-icon img').length===1")
                await webviewUntil(web, "Array.from(document.querySelectorAll('.ko-chip-icon img')).every(image=>image.complete&&image.naturalWidth>0)")
                await webviewJS(web, "Promise.all(Array.from(document.querySelectorAll('.ko-chip-icon img'),image=>image.decode())).then(()=>true)")
                const refusedStyle = await webviewJS(web, "(()=>{const reason=document.querySelector('.ko-chip-error .ko-chip-detail'),reference=document.createElement('i');reference.style.color='var(--ko-color-1)';document.body.append(reference);const matches=getComputedStyle(reason).color===getComputedStyle(reference).color&&getComputedStyle(reason.closest('.ko-chip').querySelector('.ko-chip-name')).color===getComputedStyle(reference).color;reference.remove();return matches})()")
                equal(refusedStyle, true, "The refused name and reason use the theme's error colour")
                const pasted = await webviewJS(web, "window.composer.text()")
                equal(pasted, "Attach these to the review", "File paste does not insert text")
                await capture(prefix + "chips")
                await webviewJS(web, "(()=>{clearAttachments();const transfer=new DataTransfer();transfer.items.add(attachFiles.shot);document.dispatchEvent(new DragEvent('dragenter',{bubbles:true,cancelable:true,dataTransfer:transfer}));document.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer}));return true})()")
                await webviewUntil(web, "document.querySelector('#dock .koa-drop')?.textContent==='Drop to attach'")
                await capture(prefix + "drop")
                await webviewJS(web, `(()=>{
                  const transfer=new DataTransfer(),folder=transfer.items.add(new File([],'fixtures'));
                  Object.defineProperty(folder,'webkitGetAsEntry',{value:()=>({isDirectory:true})});
                  transfer.items.add(attachFiles.diagram);transfer.items.add(attachFiles.readme);
                  const timeout=window.setTimeout;
                  window.setTimeout=(fn,delay,...args)=>{
                    if(delay!==4000)return timeout(fn,delay,...args);
                    const id=timeout(fn,60000,...args);
                    window.expireFolderNotice=()=>{clearTimeout(id);fn(...args)};
                    return id;
                  };
                  try {document.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}))}
                  finally {window.setTimeout=timeout}
                  return true;
                })()`)
                await webviewUntil(web, "document.querySelectorAll('.ko-chip').length===2&&!document.querySelector('.attach-notice').hidden&&document.querySelectorAll('.ko-chip-icon img').length===1&&document.querySelectorAll('.koa-chip-uploading').length===0")
                await webviewUntil(web, "Array.from(document.querySelectorAll('.ko-chip-icon img')).every(image=>image.complete&&image.naturalWidth>0)")
                await webviewJS(web, "Promise.all(Array.from(document.querySelectorAll('.ko-chip-icon img'),image=>image.decode())).then(()=>true)")
                await capture(prefix + "folder")
                await webviewJS(web, `(()=>{expireFolderNotice();clearAttachments();window.Date.now=()=>${stamp + 3000};return true})()`)
                await advance()
                await webviewUntil(web, `${koaWorking}`)
                await webviewJS(web, "(()=>{window.composer.setText(\"skip the Linux check, I'll run it in CI\");document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));return true})()")
                await webviewUntil(web, "document.querySelectorAll('#items .waiting').length===1&&window.composer.text()===''")
                await webviewJS(web, "(()=>{dropAttachments([attachFiles.shot,attachFiles.diagram]);window.composer.setText('then compare with these two renders');return true})()")
                await webviewUntil(web, "document.querySelectorAll('.ko-chip').length===2&&document.querySelectorAll('.ko-chip-icon img').length===2")
                await webviewJS(web, "(()=>{document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',altKey:true,bubbles:true}));return true})()")
                await webviewUntil(web, "document.querySelectorAll('#items .waiting').length===2&&document.querySelectorAll('#items .waiting .thumbs .thumb').length===2&&document.querySelectorAll('.ko-chip').length===0")
                await capture(prefix + "queue")
                await webviewJS(web, "(()=>{document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',code:'ArrowUp',altKey:true,bubbles:true}));return true})()")
                await advance()
                await webviewUntil(web, "document.querySelectorAll('.ko-chip').length===2&&window.composer.text().includes('then compare')&&document.querySelectorAll('#items .msg').length===0")
                const restored = await webviewJS(web, "Array.from(document.querySelectorAll('.ko-chip-detail')).every(node=>node.textContent.endsWith('KB')||node.textContent.endsWith('MB'))")
                equal(restored, true, "Take-back restores file sizes")
                await webviewJS(web, `                (()=>{clearAttachments();dropAttachments([attachFiles.shot,attachFiles.notes,attachFiles.source]);window.composer.setText('Attach these to the review');return true})()
                `)
                await webviewUntil(web, "document.querySelectorAll('.ko-chip').length===3&&document.querySelectorAll('.koa-chip-uploading').length===0&&!document.querySelector('#field').inert")
                const uploaded = await webviewJS(web, `(async()=>window.sourcePath!==${source}&&await (await fetch(window.sourceUrl)).text()==='row\\n')()`)
                equal(uploaded, true, "A page drop stores a copy with the source bytes")
                await webviewJS(web, "(()=>{document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true}));return true})()")
                await webviewUntil(web, `document.querySelectorAll('.ko-chip').length===0&&document.querySelector('.user .paths')?.textContent.includes('SidebarRow.swift')&&document.querySelector('.user .thumb img')!==null&&${koaWorking}`)
                await webviewJS(web, "Promise.all(Array.from(document.querySelectorAll('.user .thumb img'),image=>image.decode())).then(()=>true)")
                const text = await webviewJS(web, "[...document.querySelector('.user .t .ko-prose').firstElementChild.childNodes].filter(node=>node.nodeName!=='TIME').map(node=>node.textContent).join('')")
                equal(text, "Attach these to the review", "The appended paths are separate data, not repeated prose")
                const paths = await webviewJS<{ actual: string[]; expected: string[] }>(web, "({actual:Array.from(document.querySelectorAll('.user .paths code'),node=>node.textContent),expected:[window.notesPath,window.sourcePath]})")
                equal(JSON.stringify(paths.actual), JSON.stringify(paths.expected), "Sent paths identify the stored copies")
                const pathStyle = await webviewJS(web, "(()=>{const p=getComputedStyle(document.querySelector('.user .paths code')),u=getComputedStyle(document.querySelector('.user'));return p.fontFamily===getComputedStyle(document.querySelector('#cwd')).fontFamily&&p.fontSize==='11px'&&u.fontSize==='12px'})()")
                if (!pathStyle) context.log('Attachments geometry', await webviewJS(web, "(()=>{const p=getComputedStyle(document.querySelector('.user .paths code')),u=getComputedStyle(document.querySelector('.user'));return {pathFont:p.fontFamily,pathSize:p.fontSize,userSize:u.fontSize,cwdFont:getComputedStyle(document.querySelector('#cwd')).fontFamily}})()"));
                equal(pathStyle, true, "Attachment paths use the 11px code token beside 12px text")
                await webviewJS(web, "(()=>{document.querySelectorAll('.user .paths code').forEach((code,index)=>{code.textContent=['/Users/andrepopp/Desktop/notes.md','/Users/andrepopp/Workspace/kido/app/App/SidebarRow.swift'][index]});return true})()")
                await capture(prefix + "sent")
                equal(readFileSync(attachmentPaths.source, "utf8"), `row
`, "Removing an upload chip never deletes the original")

            return
        }
        if (scenario == "media" || scenario == "lightbox") {

                const prefix = width < 750 ? "narrow-media-" : "media-"
                async function loaded(count: number) {
                    await webviewUntil(web, `document.querySelectorAll('.thumb:not(.gone) img').length===${count}`)
                    await webviewJS(web, "Promise.all(Array.from(document.querySelectorAll('.thumb:not(.gone) img'),image=>image.decode())).then(()=>true)")
                    const dimensions = await webviewJS(web, "Array.from(document.querySelectorAll('.thumb:not(.gone) img')).every(image=>image.naturalWidth>0&&image.naturalWidth===Number(image.getAttribute('width'))&&image.naturalHeight===Number(image.getAttribute('height')))")
                    equal(dimensions, true, "The decoded pixels belong to this transcript epoch")
                }
                await advance()
                await webviewUntil(web, "document.querySelector('.transcript-run>.ko-run-line')!==null")
                const lazy = await webviewJS(web, "document.querySelectorAll('.thumb img').length")
                equal(lazy, 0, "Collapsed steps do not create or request images")
                await webviewJS(web, "(()=>{document.querySelector('.transcript-run>.ko-run-line').click();document.querySelectorAll('.step>.ko-run-line')[0].click();document.querySelectorAll('.step>.ko-run-line')[2].click();return true})()")
                await loaded(3)
                if (scenario == "lightbox") {
                    await webviewJS(web, "(()=>{delete window.ko.preview;document.querySelector('.step .thumb').click();return true})()")
                    await webviewUntil(web, "document.querySelector('.lightbox img')?.naturalWidth===1440&&document.querySelector('.ko-overlay-caption').textContent.includes('1440×900')")
                    await webviewJS(web, "document.querySelector('.lightbox img').decode().then(()=>true)")
                    const shadow = await webviewJS(web, "getComputedStyle(document.querySelector('.lightbox img')).boxShadow==='none'")
                    equal(shadow, true, "The lightbox image has no shadow")

                    await settleKoa(web, measured)
                    await takeKoaSnapshot( "media-lightbox", "-light", scenario)

                    await setTheme("dark")
                    await webviewUntil(web, "getComputedStyle(document.body).getPropertyValue('--ko-appearance').trim()==='dark'")
                    const darkShadow = await webviewJS(web, "getComputedStyle(document.querySelector('.lightbox img')).boxShadow==='none'")
                    equal(darkShadow, true, "The dark lightbox image has no shadow")
                    await takeKoaSnapshot("media-lightbox", "-dark", scenario)
                    await webviewJS(web, "(()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true})()")
                    await webviewUntil(web, "document.querySelector('.lightbox')===null")
                    return
                }
                await capture(prefix + "read-image")
                await advance()
                await webviewUntil(web, "[...document.querySelector('.user .t p')?.childNodes??[]].filter(node=>node.nodeName!=='TIME').map(node=>node.textContent).join('')==='Make the sidebar look like this'")
                await loaded(2)
                await webviewJS(web, "(()=>{document.querySelectorAll('.user img').forEach(image=>image.style.opacity='0');return true})()")
                let retries = 0
                context.paintRetry = async () => {
                    retries += 1
                    if (retries == 1) { await webviewJS(web, "(()=>{document.querySelectorAll('.user img').forEach(image=>image.style.opacity='');return true})()") }
                }
                await capture(prefix + "user-images")
                context.paintRetry = undefined
                requireGreaterEqual(retries, 1, "The capture retried when the first snapshot showed an empty image card")
                await advance()
                await webviewUntil(web, "document.querySelector('.user .t')?.textContent.includes('Compare with the earlier screenshot')")
                await webviewJS(web, "(()=>{document.querySelector('.thumb img').src='/missing-test-image';return true})()")
                await webviewUntil(web, "document.querySelector('.thumb.gone[role=img]')!==null")
                await loaded(1)
                await capture(prefix + "image-gone")

            return
        }
        if (scenario == "markdown") {
            for (const blank of ['', '   ', '>']) {
              await webviewJS(web, `(()=>{window.composer.setText(${JSON.stringify(`line\n${blank}\nanother line`)});return true})()`)
              await settleKoa(web, measured)
              const gap = await webviewJS(web, "(()=>{const lines=document.querySelectorAll('#prompt .cm-line');return [lines[1].classList.contains('cm-empty'),lines[1].getBoundingClientRect().height,lines[2].getBoundingClientRect().top-lines[1].getBoundingClientRect().top].join(',')})()")
              equal(gap, 'true,4,4', 'A middle empty, whitespace or quote line is 4px')
            }
            for (const text of ['```\na\n\nb\n```\n', '    a\n\n    b\n']) {
              await webviewJS(web, `(()=>{window.composer.setText(${JSON.stringify(text)});return true})()`)
              await settleKoa(web, measured)
              equal(await webviewJS(web, "(()=>{const lines=document.querySelectorAll('#prompt .cm-line'),empty=Array.from(lines).find(line=>!line.textContent.trim()),code=Array.from(lines).find(line=>line.textContent.trim()==='a');return [empty.classList.contains('cm-empty'),empty.getBoundingClientRect().height===code.getBoundingClientRect().height,empty.getBoundingClientRect().height>4]})()"), [false, true, true], 'Empty code lines keep the full code line height')
            }
            for (const text of ['first line', '> first line']) {
              await webviewJS(web, `(()=>{window.composer.setText(${JSON.stringify(text)});window.composer.focus();document.querySelector('#prompt .cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true,cancelable:true}));return true})()`)
              await settleKoa(web, measured)
              const geometry = "(()=>{const content=document.querySelector('#prompt .cm-content');return JSON.stringify([content.getBoundingClientRect().height,content.lastElementChild.getBoundingClientRect().top,content.lastElementChild.classList.contains('cm-empty')])})()"
              const beforeTyping = await webviewJS(web, geometry)
              await webviewJS(web, "document.execCommand('insertText',false,'a')")
              await settleKoa(web, measured)
              equal(await webviewJS(web, geometry), beforeTyping, 'Typing on the final empty line keeps composer height and caret line position')
            }
            const codeBreaks = await webviewJS(web, `(()=>{
              const input=document.querySelector('#prompt .cm-content');
              const check=(text,left)=>{window.composer.setText(text);window.composer.focus();for(let i=0;i<left;i++)input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true}));input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true,cancelable:true}));return window.composer.text()};
              return JSON.stringify([check('~~~\\na\\n~~~',4),check('    code',0),check('a '+String.fromCharCode(96)+'code'+String.fromCharCode(96),1),check('!echo first',0)]);
            })()`)
            equal(codeBreaks, JSON.stringify(['~~~\na\n\n~~~','    code\n','a `code\n`','!echo first\n']), 'Code uses single newlines')
            const behavior = await webviewJS(web, `(()=>{
              const input=document.querySelector('#prompt .cm-content');
              const key=(key,shiftKey=false,metaKey=false,ctrlKey=false)=>input.dispatchEvent(new KeyboardEvent('keydown',{key,shiftKey,metaKey,ctrlKey,bubbles:true,cancelable:true}));
              const check=(text,keys)=>{window.composer.setText(text);window.composer.focus();for(const [name,shift] of keys)key(name,shift);return window.composer.text()};
              const results={
                paragraph:check('first',[['Enter',true]]),
                backspace:check('first\\n\\n',[['Backspace']]),
                list:check('- first',[['Enter',true]]),
                quote:check('> first',[['Enter',true]]),
                command:check('!echo first',[['Enter',true]]),
                quiet:check('!!echo first',[['Enter',true]])
              };
              window.composer.setText('first');key('Enter',true);key('z',false,true);results.undoBreak=window.composer.text();
              key('Enter',true);key('Backspace');key('z',false,true);results.undoDelete=window.composer.text();
              window.composer.setText('> > nested\\n> \\n\\nanswer');
              results.hidden=!input.textContent.includes('>');
              results.depth=input.querySelector('.cm-quote-line')?.style.getPropertyValue('--q');
              results.empty=input.querySelectorAll('.cm-empty').length;
              window.composer.setText('> word');key('Home');key('Backspace');results.unquote=window.composer.text();
              window.composer.setText('> word');key('Home');key('ArrowLeft');key('Delete');results.atomic=window.composer.text();
              results.midBreak=check('firstsecond',[...Array.from({length:6},()=>['ArrowLeft']),['Enter',true],['Backspace']]);
              results.deliberate=check('a\\n\\n\\nb',[['Home'],['Backspace']]);
              results.fence=check(String.fromCharCode(96).repeat(3)+'\\na\\n\\n\\n'+String.fromCharCode(96).repeat(3),[['ArrowUp'],['Home'],['Backspace']]);
              window.composer.setText('> - > x');results.listVisible=input.textContent;
              key('ArrowLeft');key('Backspace');results.innerQuote=window.composer.text();
              window.composer.setText('> - > x');key('Home');key('Backspace');results.outerQuote=window.composer.text();
              const native=window.fetch;let requests=0;window.fetch=async(path,options)=>{if(path!=='/@rpc/koa-api/history')return native(path,options);requests++;return new Response(JSON.stringify({entries:['prior']}))};
              window.composer.setText('> > draft');key('ArrowUp');results.historyFirstRequests=requests;key('ArrowUp');results.historyRequests=requests;window.fetch=native;
              return JSON.stringify(results);
            })()`)
            equal(behavior, JSON.stringify({paragraph:'first\n\n',backspace:'first',list:'- first\n- ',quote:'> first\n> ',command:'!echo first\n',quiet:'!!echo first\n',undoBreak:'first',undoDelete:'first\n\n',hidden:true,depth:'2',empty:2,unquote:'word',atomic:'word',midBreak:'firstsecond',deliberate:'a\n\nb',fence:'```\na\n\n```',listVisible:'- x',innerQuote:'> - x',outerQuote:'- > x',historyFirstRequests:0,historyRequests:1}), 'Composer paragraph, marker and command behavior')
            await webviewJS(web, "(()=>{window.composer.setText('A paragraph\\n\\n> A quoted question\\n> > A nested detail\\n> \\nAn answer');window.composer.focus();return true})()")
            await capture("composer-markdown-paragraph")
            const gapHeight = await webviewJS(web, "document.querySelector('#prompt .cm-empty').getBoundingClientRect().height")
            equal(gapHeight, 4, 'An empty composer line is 4px')
            const literal = 'Literal\n\n> > quoted';
            await webviewJS(web, `(()=>{window.sentComposerText=null;const native=window.fetch;window.fetch=async(path,options)=>{if(path!=='/@rpc/koa-api/prompt')return native(path,options);window.fetch=native;window.sentComposerText=JSON.parse(options.body)[0].text;return new Response(JSON.stringify({disposition:'handled',action:{type:'none'}}),{headers:{'Content-Type':'application/json'}})};window.composer.setText(${JSON.stringify(literal)});window.composer.focus();document.querySelector('#prompt .cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));return true})()`)
            await webviewUntil(web, 'window.sentComposerText!==null&&window.composer.empty()')
            equal(await webviewJS(web, 'window.sentComposerText'), literal, 'Send keeps the exact composer document')
            await webviewJS(web, "(()=>{window.composer.setText('# Plan\\n- **Strong** and *emphasis* with ~~old~~\\n- Read `inline` and [link](https://kido.tools)');return true})()")
            await webviewUntil(web, "document.querySelector('#prompt .cm-monospace')&&document.querySelector('#prompt .cm-strikethrough')")
            const mutedURL = await webviewJS(web, "(()=>{const url=Array.from(document.querySelectorAll('#prompt .cm-markup')).find(node=>node.textContent==='https://kido.tools');return !!url&&getComputedStyle(url).color!==getComputedStyle(document.querySelector('#prompt .cm-content')).color})()")
            equal(mutedURL, true, "The URL is muted while the link text keeps the prose colour")
            await capture("composer-markdown")
            await webviewJS(web, "(()=>{window.composer.setText('- [ ] Review the patch\\n> Keep the prompt literal\\n```ts\\nconst target = \\\"@sidebar\\\";\\n```');return true})()")
            const markers = await webviewJS(web, "(()=>{const spans=Array.from(document.querySelectorAll('#prompt .cm-markup')),info=spans.find(node=>node.textContent==='ts'),task=spans.find(node=>node.textContent==='[ ]');return !!info&&info.classList.contains('cm-monospace')&&!!task})()")
            equal(markers, true, "Fence info and task markers use the markup styles")
            await capture("composer-markdown-code")
            return
        }
        if (scenario == "completion") {

                await webviewJS(web, "(()=>{window.completePrompts=[];window.lastComplete=null;const nativeFetch=window.fetch;window.fetch=async(path,options)=>{if(path==='/@rpc/koa-api/prompt')completePrompts.push(JSON.parse(options.body)[0]);const response=await nativeFetch(path,options);if(path==='/@rpc/koa-api/complete'){lastComplete={query:JSON.parse(options.body)[0],result:await response.clone().json()};document.body.dataset.complete=String(Number(document.body.dataset.complete||0)+1)}return response};return true})()")
                const warmed = await webviewJS(web, "(async()=>{const deadline=performance.now()+5000;while(performance.now()<deadline){const result=await(await koaCall('complete',{sessionId:document.body.dataset.sessionId,text:'@si',pos:3})).json();if(result.options.filter(o=>o.kind==='agent').length===3)return true}throw Error('agent completion deadline')})()")
                equal(warmed, true)
                const prefix = width < 750 ? "narrow-complete-" : "complete-"
                async function show(before: string, token: string, after = "", empty = false, aligned = true) {
                    const data = JSON.stringify({ before, token, after })
                    await webviewJS(web, `(()=>{const {before,token,after}=${data};lastComplete=null;window.composer.setText(before+token.slice(0,-1)+after);window.composer.focus();const input=document.querySelector('#prompt .cm-content');for(let i=0;i<after.length;i++)input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',keyCode:37,bubbles:true,cancelable:true}));document.execCommand('insertText',false,token.slice(-1));return true})()`)
                    await webviewUntil(web, `lastComplete?.query.text===${JSON.stringify(before + token + after)}&&lastComplete?.query.pos===${before.length + token.length}`)
                    if (empty) { await webviewUntil(web, "!document.querySelector('.koa-complete')") }
                    else {
                        try { await webviewUntil(web, completionFits); }
                        catch (error) {
                            throw new Error(String(error) + ' placement=' + JSON.stringify(await webviewJS(web, `(()=>{const popup=document.querySelector('.koa-complete'),scroller=document.querySelector('#prompt .cm-scroller');return {text:window.composer.text(),query:lastComplete,popup:popup?.getBoundingClientRect(),style:popup?.getAttribute('style'),lines:[...document.querySelectorAll('#prompt .cm-line')].map(line=>({text:line.textContent,box:line.getBoundingClientRect()})),scroller:scroller.getBoundingClientRect(),top:scroller.scrollTop,viewport:[innerWidth,innerHeight]}})()`)));
                        }
                        const geometry = await webviewJS<CompletionGeometry>(web, completionAtToken);
                        if (aligned) near(geometry.label, geometry.token.left, 1, 'Completion text starts at the token: ' + JSON.stringify(geometry));
                        near(geometry.above ? geometry.token.top - geometry.popup.bottom : geometry.popup.top - geometry.token.bottom, geometry.gap, 1, 'Completion clears the token line: ' + JSON.stringify(geometry));
                    }
                }
                async function resize(height: number) {
            
                    await settleKoa(web, measured)

                }
                async function key(name: string) {
                    await webviewJS(web, `document.querySelector('#prompt .cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'${name}',bubbles:true,cancelable:true}))`)
                }
                await show("", "/")
                await capture(prefix + "slash-all")
                await key("ArrowDown"); await key("Tab")
                await webviewUntil(web, "window.composer.text()==='/thinking '&&!document.querySelector('.koa-complete')&&completePrompts.length===0")
                await resize(297)
                await show("", "/re")
                await capture(prefix + "slash-filter")
                await webviewJS(web, "(()=>{const index=lastComplete.result.options.findIndex(option=>option.label==='/release');if(index<0)throw Error('missing release command');for(let i=0;i<index;i++)document.querySelector('#prompt .cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));return true})()")
                await key("Enter")
                await webviewUntil(web, "window.composer.text()===''&&completePrompts.length===1&&completePrompts[0].text==='/release '")
                await resize(height)
                await advance()
                await webviewUntil(web, "document.querySelector('.user')?.textContent.includes('Review the sidebar unit')")
                await show("Ask ", "@si")
                await capture(prefix + "at-agents")
                await key("Tab")
                const accepted = await webviewJS(web, "window.composer.text()==='Ask '+lastComplete.result.options[0].insert&&completePrompts.length===1")
                equal(accepted, true)
                await advance()
                await webviewUntil(web, "!document.querySelector('#items .user,#items .assistant')")
                await show("Read ", "@ko_s")
                await capture(prefix + "at-files")
                await key("Enter")
                await webviewUntil(web, "window.composer.text()==='Read @ko_sys/'&&completePrompts.length===1")
                await show("Hand the weight rule to ", "@si", " and tell me when it lands")
                await key("ArrowDown")
                await capture(prefix + "at-mid")
                await key("Enter")
                await webviewUntil(web, "window.composer.text()==='Hand the weight rule to '+lastComplete.result.options[1].insert+' and tell me when it lands'&&completePrompts.length===1")
                await show("Review the patch\n\nAsk ", "@si", "\n\nKeep this line")
                await capture(prefix + "multiline")
                await webviewUntil(web, `(()=>{const value=${completionAtToken};return value.token&&Math.abs(value.label-value.token.left)<1&&Math.abs(value.token.top-value.popup.bottom-value.gap)<1})()`);
                const beforeGrowth = await webviewJS<CompletionGeometry>(web, completionAtToken);
                await webviewJS(web, "document.execCommand('insertText',false,'d')")
                await webviewUntil(web, "lastComplete?.query.text==='Review the patch\\n\\nAsk @sid\\n\\nKeep this line'&&document.querySelector('.koa-complete li')");
                const afterGrowth = await webviewJS<CompletionGeometry>(web, completionAtToken);
                near(afterGrowth.popup.left, beforeGrowth.popup.left, 1, 'Typing keeps the completion at the token start');
                near(afterGrowth.popup.top, beforeGrowth.popup.top, 1, 'Typing keeps the completion over the same line');
                await key('Escape');
                await webviewJS(web, "(()=>{const dock=document.querySelector('#dock');dock.style.top='0';dock.style.bottom='auto';dispatchEvent(new Event('resize'));return true})()");
                await show('Ask ', '@si');
                equal((await webviewJS<CompletionGeometry>(web, completionAtToken)).above, false, 'Completion flips under a line with no room over it');
                await webviewJS(web, "(()=>{document.documentElement.style.setProperty('--ko-font-size','16px');dispatchEvent(new Event('ko-theme'));return true})()");
                await webviewUntil(web, `(()=>{const value=${completionAtToken};return value.gap===5&&Math.abs(value.popup.top-value.token.bottom-value.gap)<1&&Math.abs(value.label-value.token.left)<1})()`);
                await webviewJS(web, "(()=>{document.documentElement.style.removeProperty('--ko-font-size');dispatchEvent(new Event('ko-theme'));return true})()");
                await key('Escape');
                await webviewJS(web, "(()=>{const dock=document.querySelector('#dock');dock.style.top='';dock.style.bottom='';dispatchEvent(new Event('resize'));return true})()");
                await show('word '.repeat(20), '@si', '', false, false);
                const edge = await webviewJS<CompletionGeometry>(web, completionAtToken);
                require(edge.popup.left < edge.token.left - 9, 'Completion moves left at the pane edge: ' + JSON.stringify(edge));
                await show('word '.repeat(20), '@sid');
                const wide = await webviewJS<CompletionGeometry>(web, completionAtToken);
                await web.setViewportSize({ width: 448, height });
                await webviewUntil(web, `(()=>{const result=${completionAtToken};return result.token&&Math.abs(result.token.left-${wide.token.left})>10&&Math.abs(result.label-result.token.left)<1})()`);
                const wrapped = await webviewJS<CompletionGeometry>(web, completionAtToken);
                near(wrapped.label, wrapped.token.left, 1, 'Completion follows the token when the draft wraps');
                near(wrapped.token.top - wrapped.popup.bottom, wrapped.gap, 1, 'Wrapped completion keeps the line gap');
                await web.setViewportSize({ width, height });
                await key('Escape');
                await resize(297)
                await show("Read ", "@zzz", "", true)
                await show("", "/re")
                await key("Escape")
                await webviewUntil(web, "!document.querySelector('.koa-complete')&&window.composer.text()==='/re'")
                await key("Escape")
                await key("Escape")
                equal(await webviewJS(web, "window.composer.text()"), "/re", "Two Escapes outside completion keep the draft")
                await resize(height)
                await show("", "@si")
                await key("Escape")
                await show("", "/re")
                await key("Escape")
                await webviewJS(web, "(()=>{const fetchNow=window.fetch;window.completionWaiting=false;window.fetch=async(...args)=>{const response=await fetchNow(...args);if(args[0]==='/@rpc/koa-api/complete'){completionWaiting=true;await new Promise(resolve=>window.releaseCompletion=resolve)}return response};window.composer.setText('/r');document.execCommand('insertText',false,'e');return true})()")
                await webviewUntil(web, "completionWaiting")
                await key("Escape")
                const cancelled = await webviewJS(web, "(async()=>{releaseCompletion();await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);return !document.querySelector('.koa-complete')&&window.composer.text()==='/re'})()")
                equal(cancelled, true, "Escape cancels a pending completion without changing the draft")

            return
        }
        await capture("idle")
        await webviewJS(web, "(()=>{window.composer.setText('Three things, in order:\\n1. make the sweep keep a start failure for the linger grace\\n2. add the e2e test `sweep_keeps_a_start_failure` beside the linger test\\n3. then update docs/design.md, \"Window lifecycle\"\\n\\nDo not touch the cascade.');return true})()")
        await capture("composer-multi")
        equal(await webviewJS(web, "(()=>{const lines=document.querySelectorAll('#prompt .cm-line'),empty=lines[4];return [empty.classList.contains('cm-empty'),getComputedStyle(empty).height,empty.getBoundingClientRect().height,lines[5].getBoundingClientRect().top-empty.getBoundingClientRect().top]})()"), [true, '4px', 4, 4], 'setText compacts the empty line after a list at capture time')
        await webviewJS(web, "(()=>{window.composer.setText('tbh plain text\\n\\naaaa');return true})()")
        await ready(web)
        equal(await webviewJS(web, "(()=>{const lines=document.querySelectorAll('#prompt .cm-line');return [lines[1].classList.contains('cm-empty'),lines[1].getBoundingClientRect().height,lines[2].getBoundingClientRect().top-lines[1].getBoundingClientRect().top]})()"), [true, 4, 4], 'setText compacts a plain-text empty line')
        await webviewJS(web, "(()=>{window.composer.setText('');return true})()")
        await advance()
        await webviewUntil(web, `${koaWorking}`)
        const workingState = await webviewJS(web, `document.querySelector('#status')===null&&document.querySelector('.ko-foot-cells .dot')===null&&document.querySelector('.ko-foot-cells').firstElementChild.querySelector('#model-cell')!==null&&${koaWorking}&&document.querySelector('#hint')===null&&document.querySelector('#send')===null&&getComputedStyle(document.querySelector('#field'),'::after').content==='none'`)
        equal(workingState, true)
        await capture("user-well")
        await advance()
        await webviewUntil(web, "!document.querySelector('#work').hidden&&document.querySelector('table')")
        await capture("stream")
        await webviewJS(web, "(()=>{window.composer.setText('Also keep the failure message.');return true})()")
        await capture("composer-working")
        await webviewJS(web, "(()=>{window.composer.setText('');return true})()")
        await capture("narrow-stream")
        const caretCount = await webviewJS(web, "document.querySelectorAll('#transcript .ko-dots').length+document.querySelectorAll('#work:not([hidden]) .koa-chip-work .ko-dots').length")
        equal(caretCount, 1, 'One working indicator, in the work line; none in the chat')
        await webviewUntil(web, "(()=>{document.querySelector('#scroll').scrollTop=0;return document.querySelector('.user .t')!==null})()")
        await webviewJS(web, "(()=>{document.querySelector('#prompt .cm-content').blur();window.savedUser=document.querySelector('.user .t');window.savedText=[...savedUser.querySelector('p').childNodes].find(node=>node.nodeType===Node.TEXT_NODE);const range=document.createRange();range.setStart(savedText,0);range.setEnd(savedText,4);getSelection().removeAllRanges();getSelection().addRange(range);return true})()")
        const initialSelection = await webviewJS(web, "getSelection().toString()")
        equal(initialSelection, "Expl")
        await advance()
        await webviewUntil(web, "document.querySelector('#items').textContent.includes('earlier selection')")
        const stableNode = await webviewJS(web, "savedUser===document.querySelector('.user .t')")
        const stableText = await webviewJS(web, "savedText===[...savedUser.querySelector('p').childNodes].find(node=>node.nodeType===Node.TEXT_NODE)&&savedText.isConnected")
        const selection = await webviewJS(web, "getSelection().toString()")
        equal(stableNode, true)
        equal(stableText, true)
        equal(selection, "Expl")
        await webviewJS(web, "(()=>{getSelection().removeAllRanges();return true})()")
        await advance()
        await webviewUntil(web, "!document.querySelector('#work').hidden&&!document.querySelector('table')")
        await capture("run-running")
        await advance()
        await webviewUntil(web, `${koaIdle}&&document.querySelector('#items').textContent.includes('three sweep tests pass')`)
        await capture("run-done")
        await openWorkedRuns(web)
        await capture("lines")
        await advance()
        await webviewUntil(web, "document.querySelector('#work').hidden&&document.querySelector('.transcript-run')")
        await openWorkedRuns(web)
        await webviewUntil(web, "document.querySelector('#items').textContent.includes('The sweep needs to distinguish')")
        await webviewJS(web,"new Promise(resolve=>requestAnimationFrame(resolve))")
        await webviewJS(web, "(()=>{document.querySelectorAll('.step>.ko-run-line').forEach((row,index)=>{if((index===0||index===2||index===3)&&row.getAttribute('aria-expanded')!=='true')row.click()});const scroll=document.querySelector('#scroll');scroll.scrollTop=scroll.scrollHeight;return true})()")
        await capture("details")
        await capture("narrow-details")
        await advance()
        await webviewUntil(web, "document.querySelector('#items .transcript-run .worked.ko-run-error')?.textContent.startsWith('Worked for ')&&document.querySelector('#items').textContent.includes('· aborted')")
        const openRuns = await webviewJS(web, "document.querySelectorAll('.transcript-run.ko-run-open').length")
        equal(openRuns, 0)
        const collapsed = await webviewJS(web, "document.querySelectorAll('.transcript-run.ko-run-open').length===0")
        equal(collapsed, true)
        await openWorkedRuns(web)
        await webviewJS(web, "document.querySelector('.transcript-run').querySelectorAll('.step>.ko-run-line')[1].click()")
        await webviewUntil(web, "document.querySelector('.transcript-run .worked.ko-run-error')?.textContent.startsWith('Worked for ')&&document.querySelector('.transcript-run .step.ko-run-open').textContent.includes('FAIL unit 40.2s')&&document.querySelectorAll('.transcript-run')[1].textContent.includes('· aborted')")
        await capture("error")
        equal(context.documents, 1)
        async function dialogScenario() {
            await webviewJS(web, `(()=>{Date.now=()=>${stamp + 8000};return true})()`)
            async function answer() {
                await webviewJS(web, "(()=>{Array.from(document.querySelectorAll('.koa-question button')).find(button=>/Select|Yes|Submit/.test(button.textContent)).click();return true})()")
            }
            await advance()
            await webviewUntil(web, "document.querySelector('.koa-question-head>:first-child')?.textContent==='Which tap revision?'&&document.querySelector('.koa-question-queued')&&document.querySelector('#work').hidden&&true&&true")
            await capture("dialog-select")
            await answer()
            await webviewUntil(web, "document.querySelector('.koa-question-head>:first-child')?.textContent==='Force-push main?'&&document.querySelector('#work').hidden&&true&&true")
            await capture("dialog-confirm")
            await webviewJS(web, `(()=>{Date.now=()=>${stamp + 6000};return true})()`)
            await answer()
            await webviewUntil(web, "document.querySelector('.koa-question input')&&document.querySelector('#work').hidden&&true&&true")
            await webviewJS(web, `(()=>{Date.now=()=>${stamp + 6000};Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(document.querySelector('.koa-question input'),'0.32.0');document.querySelector('.koa-question input').dispatchEvent(new Event('input',{bubbles:true}));return true})()`)
            await webviewUntil(web, "document.querySelector('.koa-question-time').textContent==='43s'")
            await capture("dialog-input")
            await answer()
            await webviewUntil(web, "document.querySelector('.koa-question textarea')&&document.querySelector('#work').hidden&&true&&true")
            await capture("dialog-editor")
            await webviewJS(web, "(()=>{document.querySelector('.koa-question textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}));return true})()")
            await webviewUntil(web, "!document.querySelector('.koa-question')")
        }
        async function controlsScenario() {
            await advance()
            await webviewUntil(web, "document.querySelectorAll('#items .waiting').length===3")
            await capture("queue")
            await capture("narrow-queue")
            await webviewJS(web, "(()=>{document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',code:'ArrowUp',altKey:true,bubbles:true}));return true})()")
            await webviewUntil(web, "!document.querySelector('#items .waiting')&&window.composer.text().includes('release notes')")
            await webviewJS(web, "(()=>{window.composer.setText('');return true})()")
            await advance()
            await webviewUntil(web, "!document.querySelector('.user')")
            await webviewJS(web, "(()=>{document.querySelector('#model').click();return true})()")
            await webviewUntil(web, `!document.querySelector('#picker').hidden&&document.querySelectorAll('#picker [role=option]').length===${width > 750 ? 5 : 11}`)
            await webviewJS(web, "(()=>{document.querySelector('#picker [role=listbox]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));return true})()")
            await capture("picker-model")
            await capture("narrow-picker-model")
            if (width <= 750) {
                equal(await webviewJS(web, "(()=>{const group=document.querySelector('#picker .ko-row-group'),first=group?.nextElementSibling;return group?.textContent==='Thinking'&&group.getAttribute('role')==='presentation'&&first?.querySelector('.ko-row-name')?.textContent==='off'&&Math.abs(group.getBoundingClientRect().left+parseFloat(getComputedStyle(group).paddingLeft)-first.querySelector('.ko-row-check').getBoundingClientRect().left)<1})()"), true, 'The Thinking label is over its first level and starts at the row inset');
                await web.locator('#picker [role=listbox]').press('Home');
                for (let index = 0; index < 5; index++) await web.locator('#picker [role=listbox]').press('ArrowDown');
                await webviewUntil(web, "document.querySelector('#picker [aria-selected=true] .ko-row-name')?.textContent==='off'");
                await web.locator('#picker [role=listbox]').press('End');
                await webviewUntil(web, "(()=>{const list=document.querySelector('#picker [role=listbox]'),marked=list.querySelector('[aria-selected=true]'),row=marked.getBoundingClientRect(),box=list.closest('.ko-popup').getBoundingClientRect();return marked.querySelector('.ko-row-name').textContent==='xhigh'&&row.top>=box.top&&row.bottom<=box.bottom})()");
            }
            equal(await webviewJS(web, "document.querySelectorAll('#picker .ko-row-check').length===" + (width > 750 ? 5 : 11) + "&&[...document.querySelectorAll('#picker .ko-row-check')].filter(node=>node.textContent==='✓').length===" + (width > 750 ? 1 : 2)), true, 'Each value in use has its own check slot');
            await webviewJS(web, "(()=>{const list=document.querySelector('#picker [role=listbox]');for(const key of 'openai-codex/gpt-6')list.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));return true})()");
            await webviewUntil(web, "document.querySelectorAll('#picker [role=option]').length===2");
            equal(await webviewJS(web, "[...document.querySelectorAll('#picker .ko-row-name')].every(node=>node.textContent.startsWith('gpt-6'))&&document.querySelectorAll('#picker [aria-selected=true]').length===1&&window.composer.text()===''"), true, 'Typing filters provider/id and marks a selectable row without typing in the draft');
            await webviewJS(web, "(()=>{const list=document.querySelector('#picker [role=listbox]');for(let i=0;i<'openai-codex/gpt-6'.length;i++)list.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',bubbles:true,cancelable:true}));return true})()");
            await webviewUntil(web, `document.querySelectorAll('#picker [role=option]').length===${width > 750 ? 5 : 11}`);
            await webviewJS(web, "document.querySelector('#model').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))");
            equal(await webviewJS(web, "!!document.querySelector('#picker .ko-popup')"), true, 'React stops the active word pointerdown before Popup sees it');
            await web.locator('#model').click();
            await webviewUntil(web, "document.querySelector('#picker').hidden");
            if (width > 750) {
                await webviewJS(web, "(()=>{document.querySelector('#thinking').click();return true})()")
                await webviewUntil(web, "document.querySelector('#picker [role=dialog]')?.getAttribute('aria-label')==='Thinking'")
                await webviewJS(web, "(()=>{document.querySelector('#picker [role=listbox]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}));return true})()")
                await capture("picker-thinking")
                const aligned = await webviewJS<{name:number;word:number;bottom:number;top:number;left:number}>(web, "(()=>{const popup=document.querySelector('#picker .ko-popup').getBoundingClientRect(),word=document.querySelector('#thinking').getBoundingClientRect();return {name:document.querySelector('#picker .ko-row-name').getBoundingClientRect().left,word:word.left,bottom:popup.bottom,top:word.top,left:popup.left}})()");
                near(aligned.name, aligned.word, 1, 'Thinking names start at the foot word');
                near(aligned.top-aligned.bottom, 4, 1, 'Picker clears its word by the popup gap');
                await webviewJS(web, "(()=>{document.querySelector('#picker').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true})()")
            }
            await advance();
            await webviewUntil(web, "document.querySelector('#model').textContent.startsWith('model-19-')");
            await web.locator('#model').click();
            await webviewUntil(web, "(()=>{const row=document.querySelector('#picker [aria-selected=true]'),marked=row?.getBoundingClientRect(),popup=row?.closest('.ko-popup').getBoundingClientRect();return row?.querySelector('.ko-row-name').textContent.startsWith('model-19-')&&marked.top>=popup.top&&marked.bottom<=popup.bottom})()");
            const review = await webviewJS(web, "(()=>{const list=document.querySelector('#picker [role=listbox]'),row=list.querySelector('[aria-selected=true]'),box=list.closest('.ko-popup').getBoundingClientRect(),marked=row.getBoundingClientRect(),tag=row.querySelector('.ko-row-tag').getBoundingClientRect();return {visible:marked.top>=box.top&&marked.bottom<=box.bottom,fits:list.closest('.ko-popup').scrollWidth<=list.closest('.ko-popup').clientWidth&&tag.right<=box.right}})()");
            equal(review, { visible: true, fits: true }, 'The current model opens in view and long names leave room for their provider');
            await web.locator('#picker [role=listbox]').pressSequentially('model-19-');
            await webviewUntil(web, "document.querySelectorAll('#picker .ko-row-name').length===1");
            for (let index = 0; index < 'model-19-'.length; index++) await web.locator('#picker [role=listbox]').press('Backspace');
            await webviewUntil(web, "(()=>{const list=document.querySelector('#picker [role=listbox]'),row=list.querySelector('[aria-selected=true]'),box=list.closest('.ko-popup').getBoundingClientRect(),marked=row.getBoundingClientRect();return document.querySelectorAll('#picker .ko-row-name').length>=20&&row.querySelector('.ko-row-name').textContent.startsWith('model-19-')&&marked.top>=box.top&&marked.bottom<=box.bottom})()");
            await web.locator('#picker [role=listbox]').press('Enter');
            await webviewUntil(web, "document.querySelector('#picker').hidden");
            await web.locator('#model').click();
            await webviewUntil(web, "!document.querySelector('#picker').hidden");
            await web.locator('#scroll').click({ position: { x: width - 2, y: width <= 750 ? 60 : height - 2 } });
            await webviewUntil(web, "document.querySelector('#picker').hidden&&document.activeElement===document.querySelector('.cm-content')");
            await advance()
            await openWorkedRuns(web);
            await webviewUntil(web, "document.querySelector('#items .step .notice')?.textContent.includes('Worktree ~/Workspace/kido-release created')&&document.querySelectorAll('.ko-foot-cells .koa-extra').length===2")
            await capture("toast-info")
            await webviewJS(web, "document.querySelector('#items .transcript-run>.ko-run-line[aria-expanded=true]').click()");
            await advance()
            await webviewUntil(web, "document.querySelector('.nrow:has(.ko-notice-warning)')")
            await capture("toast-warn")
            await capture("narrow-toast-warn")
            await advance()
            await webviewUntil(web, "document.querySelector('.nrow:has(.ko-notice-error)')")
            await capture("toast-error")
        }
        async function exitScenario() {
            await advance()
            for (const ready of ["!document.querySelector('#work').hidden", undefined, undefined, undefined, "!document.querySelector('#work').hidden", "!document.querySelector('#work').hidden", "document.querySelector('#work').hidden&&!!document.querySelector('.transcript-run')"] satisfies (string | undefined)[]) {
                await advance()
                if (ready) { await webviewUntil(web, ready) }
            }
            await webviewUntil(web, "document.querySelectorAll('.transcript-run').length===1");
            await openWorkedRuns(web);
            await webviewUntil(web, "document.querySelector('#items').textContent.includes('This operation was aborted')");
            const abortRun = web.locator('.transcript-run');
            equal(await abortRun.count(), 1, 'The aborted turn stays in one run');
            require((await abortRun.locator('.step').first().textContent())?.includes('where the rule belongs'), 'The run keeps its first thought');
            equal(await abortRun.locator('.step .notice.ko-run-error').count(), 0, 'The abort notice does not use error ink');
            const expanded = await webviewJS(web, "(()=>{const line=document.querySelector('.transcript-run>.ko-run-line');if(line.getAttribute('aria-expanded')!=='true')line.click();return line.getAttribute('aria-expanded')==='true'})()")
            equal(expanded, true)
            await capture("times")
        }
        switch (scenario) {
        case "transcript": break
        break;
        case "dialogs": await dialogScenario()
        break;
        case "controls": await controlsScenario()
        break;
        case "exit": await exitScenario()
        break;
        }
    }
const entries: Record<string, () => Promise<void>> = {
  "QuoteSelection": testKoaWebviewQuoteSelection,
  "ViewSwitchAtomic": testKoaWebviewViewSwitchAtomic,
  "ReloadKeepsView": testKoaWebviewReloadKeepsView,
  "Transcript": testKoaWebviewTranscript,
  "WorkedRun": testKoaWebviewWorkedRun,
  "WorkLine": testKoaWebviewWorkLine,
  "WorkChips": () => workChips(context, browser),
  "Pending": testKoaWebviewPending,
  "SendSlide": testKoaSendSlide,
  "RevealTail": testKoaWebviewRevealTail,
  "SendFollows": testKoaWebviewSendFollows,
  "ScrollbarJumpMountsHistory": testKoaWebviewScrollbarJumpMountsHistory,
  "ReaderImageRemount": testKoaWebviewReaderImageRemount,
  "ExplicitRowExtents": testKoaWebviewExplicitRowExtents,
  "PaintAtomic": testKoaWebviewPaintAtomic,
  "PaintRestore": testKoaWebviewPaintRestore,
  "BangCompletion": () => koaWebview("BangCompletion", 960, 397, "bang", true, ["bang-tab"]),
  "Bang": () => koaWebview("Bang", 960, 217, "bang", true, ["bang"]),
  "ComposerFootResponsive": () => koaWebview("testKoaWebviewComposerFootResponsive", 656, 297, "composer", false, ["foot-responsive"]),
  "ComposerFootStates": () => koaWebview("ComposerFootStates", 960, 557, "composer", true, ["foot-idle", "foot-working", "foot-editing", "foot-picker", "foot-toast", "foot-toast-err", "foot-narrow", "foot-extras", "foot-waiting", "foot-exited"]),
  "ComposerStateGeometryWide": () => koaWebview("testKoaWebviewComposerStateGeometryWide", 960, 557, "transcript", false, ["geometry"]),

  "ComposerStateGeometryNarrow": () => koaWebview("testKoaWebviewComposerStateGeometryNarrow", 448, 557, "transcript", false, ["geometry"]),
  "CommandsNarrow": () => koaWebview("testKoaWebviewCommandsNarrow", 448, 557, "commands", false, []),
  "MockupStates": () => koaWebview("testKoaWebviewMockupStates", 960, 557, "transcript", false, ["user-well"]),
  "Notices": () => koaWebview("Notices", 960, 557, "notices", true, []),
  "Latest": () => koaWebview("Latest", 960, 557, "latest", true, []),
  "ErrorState": () => koaWebview("testKoaWebviewErrorState", 960, 590, "transcript", false, ["error"]),
  "ShortStates": () => koaWebview("testKoaWebviewShortStates", 960, 297, "transcript", false, ["idle"]),
  "NarrowStates": () => koaWebview("testKoaWebviewNarrowStates", 448, 557, "transcript", false, ["narrow-stream"]),
  "ShellParts": () => shellParts(browser, context.root),
  "Dialogs": () => koaWebview("testKoaWebviewDialogs", 960, 557, "dialogs", true, ["dialog-select"]),
  "Login": testKoaWebviewLogin,
  "Controls": () => koaWebview("testKoaWebviewControls", 960, 297, "controls", false, ["queue"]),
  "NarrowControls": () => koaWebview("testKoaWebviewNarrowControls", 448, 297, "controls", false, ["narrow-queue"]),
  "Exit": () => koaWebview("testKoaWebviewExit", 960, 557, "exit", false, ["times"]),
  "Failed": () => koaWebview("Failed", 960, 557, "failed", true, ["exited"]),
  "Rhythm": testKoaWebviewRhythm,

  "Agents": () => koaWebview("Agents", 960, 557, "agents", true, []),
  "SubagentView": () => koaWebview("SubagentView", 960, 557, "views", true, []),
  "ViewBar": () => koaWebview("ViewBar", 960, 557, "views", true, []),
  "Jobs": () => koaWebview("Jobs", 960, 557, "jobs", true, ["job-running", "job-service"]),
  "Lightbox": () => koaWebview("testKoaWebviewLightbox", 960, 557, "lightbox", false, ["media-lightbox"]),
  "Paths": () => koaWebview("Paths", 960, 397, "paths", false, ["path-links"]),
  "Media": () => koaWebview("Media", 960, 557, "media", true, ["media-read-image"]),
  "Attachments": () => koaWebview("Attachments", 960, 557, "attachments", true, []),
  "UserMarkdown": () => koaWebview("UserMarkdown", 960, 557, "userMarkdown", true, ["user-markdown"]),
  "Reveal": () => koaWebview("testKoaWebviewReveal", 960, 557, "reveal", false, ["reveal-fold"]),
  "ThinkingMarkdown": () => koaWebview("ThinkingMarkdown", 960, 557, "thinkingMarkdown", true, ["thinking-markdown"]),
  "ComposerMarkdown": () => koaWebview("testKoaWebviewComposerMarkdown", 960, 557, "markdown", false, ["composer-markdown"]),
  "Questions": () => koaWebview("Questions", 960, 557, "questions", true, ["questions-reply"]),
  "Completion": () => koaWebview("Completion", 960, 557, "completion", true, []),
  "Sessions": () => koaWebview("Sessions", 960, 557, "sessions", true, []),
  "StartupResume": () => koaWebview("StartupResume", 960, 557, "sessions"),
};
await requireValue(entries[context.fixture])();
}
