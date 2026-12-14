import type { Browser } from 'playwright';
import { Context, equal } from './context.ts';
import { js, ready } from './capture.ts';

export async function bandComposer(context: Context, browser: Browser): Promise<void> {
  const web = await context.start(browser, 'composer', 'BandComposer', context.replayRoot(), { width: 900, height: 557 }, [
    "window.koaFocused=true;const Source=EventSource;window.EventSource=class extends Source{constructor(...args){super(...args);window.bandSource=this;this.addEventListener('message',event=>{const record=JSON.parse(event.data);if(record.type==='state')window.bandState=record})}};",
  ]);
  await context.until(web, "window.bandState&&document.querySelectorAll('.waiting').length===2");
  await js(web, "(()=>{window.composer.setText('Then check the narrow pane and the dark theme.');window.composer.focus();return true})()");
  for (const [capture, width, editing] of [['work', 900, false], ['work-400', 400, false], ['edit', 900, true]] as const) {
    await web.setViewportSize({ width, height: 557 });
    await js(web, `(()=>{bandSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...bandState,edit:${editing ? "{pane:'editor',editor:'nvim'}" : 'undefined'}})}));return true})()`);
    await ready(web);
    const geometry = await js<{ left: number; width: number; edge: number; opacity: string; bar: boolean; inert: boolean; status: boolean }>(web, "(()=>{const band=document.querySelector('.koa-dock .ko-band'),draft=document.querySelector('#field'),box=band.getBoundingClientRect();return {left:box.left,width:box.width,edge:draft.getBoundingClientRect().left,opacity:getComputedStyle(band.firstElementChild).opacity,bar:band.classList.contains('ko-band-bar-accent'),inert:draft.inert,status:!!document.querySelector('#status')}})()");
    equal(geometry.left, 0, 'The band starts at the pane edge');
    equal(geometry.width, Math.min(720, width), 'The band uses the measure or the pane');
    equal(geometry.edge, width < 560 ? 20 : 24, 'The draft shares the text edge');
    equal(await js(web, "parseFloat(getComputedStyle(document.querySelector('#transcript')).paddingLeft)"), geometry.edge, 'The transcript shares the draft edge above and below 560');
    equal(geometry.bar, !editing, 'The editor state has no bar');
    equal(await js(web, "getComputedStyle(document.querySelector('.koa-dock .ko-band'),'::before').width"), '2px', 'The bar is two CSS pixels');
    equal(await js(web, "getComputedStyle(document.querySelector('.koa-dock .ko-band')).borderLeftWidth"), '0px', 'No border adds to the bar');
    if (editing) equal(await js(web, "(()=>{const sample=document.createElement('span');sample.style.color='var(--ko-fg)';document.body.append(sample);const same=getComputedStyle(sample).color===getComputedStyle(document.querySelector('#field .cm-content')).color;sample.remove();return same})()"), true, 'Editing dims the text only through band opacity');
    equal(geometry.inert, editing, 'The external editor owns the draft');
    equal(geometry.status, false, 'There is no status cell');
    equal(await js(web, "!!document.querySelector('.ko-foot-cells')&&!document.querySelector('.ko-foot-cells #status,.ko-foot-cells #dot,.ko-foot-cells .st,.ko-foot-cells .dot')"), true, 'The rendered composer foot has no status cell or dot');
    if (editing) {
      equal(geometry.opacity, '0.45');
      equal(await js(web, "Array.from(document.querySelectorAll('#field .cm-cursor')).every(node=>getComputedStyle(node).visibility==='hidden'||node.getClientRects().length===0)"), true, 'The external editor owns the caret');
      equal(await js(web, "document.querySelector('.koa-dock').title"), 'Editing in nvim');
      equal(await js(web, "Array.from(document.querySelector('.koa-dock .ko-band-content').children).filter(child=>child.id!=='latest').every(child=>getComputedStyle(child).opacity==='1')"), true, 'The content wrapper dims its content once; Latest has its own fade');
      await js(web, "(()=>{window.ko.focus=pane=>{window.bandFocused=pane};document.querySelector('#model').click();return true})()");
      equal(await js(web, "window.bandFocused==='editor'&&document.querySelector('#picker').hidden"), true, 'An editing-band control focuses the editor instead of opening a picker');
    }
    equal(await js(web, "document.querySelectorAll('.waiting-remove[aria-label=\"Remove from the queue\"]').length"), 2, 'Each queue row has a remove action');
    equal(await js(web, "document.querySelector('#model').getAttribute('aria-label')"), 'Choose model');
    equal(await js(web, "document.querySelector('[role=meter]').getAttribute('aria-valuenow')"), '42');
    for (const theme of ['light', 'dark'] as const) {
      await context.setTheme(theme);
      await ready(web);
      await context.pageSnapshot(capture + '-' + theme, context.name, '.koa-dock', { top: 0, left: 0, right: 0, bottom: 0 });
    }
    context.captured.add(capture);
  }
  await js(web, "(()=>{window.bandQueue=['first','second'];window.bandTopic=bandState.queue.steering[0]?.topic;window.bandPublish=()=>bandSource.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({...bandState,edit:undefined,queue:{steering:bandQueue.map(text=>({id:text,text,attachments:[],...(bandTopic?{topic:bandTopic}:{})})),followUp:[]}})}));bandPublish();return true})()");
  let requests = 0;
  await web.route('**/queue/remove', async route => {
    requests++;
    if (requests === 3) { await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Try the removal again' }) }); return; }
    const { id } = route.request().postDataJSON();
    await js(web, `(()=>{window.bandQueue=bandQueue.filter(text=>text!==${JSON.stringify(id)});bandPublish();return true})()`);
    await route.fulfill({ contentType: 'application/json', body: '{}' });
  });
  await web.locator('.waiting-remove').first().click();
  await context.until(web, "document.querySelectorAll('.waiting').length===1");
  equal(await js(web, "document.querySelector('.waiting-remove').disabled"), false, 'The next entry keeps an enabled remove button');
  await web.locator('.waiting-remove').click();
  await context.until(web, "!document.querySelector('.waiting')");
  await js(web, "(()=>{bandQueue=['retry'];bandPublish();return true})()");
  await web.locator('.waiting-remove').click();
  await context.until(web, "document.querySelector('[role=alert]')?.textContent.includes('Try the removal again')&&!document.querySelector('.waiting-remove').disabled");
  await web.locator('.waiting-remove').click();
  await context.until(web, "!document.querySelector('.waiting')");
  equal(requests, 4, 'Successive removals and a refused removal can be retried');
}
