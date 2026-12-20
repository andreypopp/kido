import assert from 'node:assert/strict';
import { builtPage } from '../koa-build-fixture.ts';
import { join } from 'node:path';
import { build } from 'esbuild';
import type { Browser } from 'playwright';

export async function shellParts(browser: Browser, root: string): Promise<void> {
  const bundle = await build({ stdin: { contents: `
    import { mountQuestion } from './koa/page/question.tsx';
    import { mountPath } from './koa/page/path.tsx';
    const host=document.querySelector('#question');
    const calls=[];
    let release;
    const render=mountQuestion(host,{answer(id,value){calls.push({id,...value});if(value.cancelled){window.cancelled=true;return Promise.resolve(true)}return new Promise(resolve=>{release=resolve})}});
    window.parts={calls,show:render,release:()=>release(false)};
    const path=mountPath(document.querySelector('#path'));
    path.render({crumbs:Array.from({length:8},(_,index)=>({label:'ancestor-'+index+'-long-name',onClick:index<7?()=>{}:undefined})),onBack(){}});
  `, resolveDir: root, loader: 'js' }, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', alias: { react: join(root, 'webview/ui/node_modules/react'), 'react-dom': join(root, 'webview/ui/node_modules/react-dom') }, define: { 'process.env.NODE_ENV': '"production"' } });
  const context = await browser.newContext({ viewport: { width: 400, height: 600 } });
  try {
    const page = await context.newPage(), errors: string[] = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<html class="ko-ui"><body><div id="question"></div><div id="path"></div></body></html>');
    await page.addStyleTag({ content: builtPage().style });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate("parts.show({id:'locked',method:'input',title:'Answer',placeholder:'',whilePending:'locked'})");
    await page.getByRole('textbox').fill('typed answer');
    await page.evaluate("parts.show({id:'locked',method:'input',title:'Answer updated',placeholder:'',whilePending:'locked'})");
    assert.equal(await page.getByRole('textbox').inputValue(), 'typed answer');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate('JSON.stringify(parts.calls)'), '[{"id":"locked","type":"value","value":"typed answer"}]');
    assert.equal(await page.getByRole('button', { name: 'Cancel esc' }).isDisabled(), true);
    await page.evaluate('parts.release()');
    await page.waitForFunction("!document.querySelector('.koa-question button').disabled", { timeout: 5000 });
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate('parts.calls.at(-1)'), { id: 'locked', type: 'cancelled' });
    await page.evaluate("parts.show({id:'session',method:'confirm',title:'Switch?',whilePending:'cancel',submit:'Switch'})");
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate("JSON.stringify(parts.calls.filter(call=>call.id==='session'))"), '[{"id":"session","type":"confirmed","confirmed":true},{"id":"session","type":"cancelled"}]');
    await page.evaluate("parts.show({id:'editor',method:'editor',title:'Draft',prefill:'keep',whilePending:'locked'})");
    const native = await page.evaluate(`(()=>{const field=document.querySelector('textarea');return ['Enter','m'].map((key,index)=>field.dispatchEvent(new KeyboardEvent('keydown',{key,ctrlKey:index===1,bubbles:true,cancelable:true})))})()`);
    assert.deepEqual(native, [true, true]);
    await page.getByRole('textbox').fill('edited');
    await page.keyboard.press('Control+Enter');
    assert.deepEqual(await page.evaluate('parts.calls.at(-1)'), { id: 'editor', type: 'value', value: 'edited' });
    await page.evaluate('parts.show(undefined)');
    const more = page.locator('#path > .ko-path-row > .ko-path-more > button');
    await more.click();
    await page.locator('#path > .ko-popup [role=listbox]').waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction("!document.querySelector('#path > .ko-popup')", { timeout: 5000 });
    await page.waitForFunction("document.activeElement?.closest('.ko-path-more')!==null", { timeout: 5000 });
    await more.click();
    await page.locator('#path > .ko-popup').waitFor();
    await page.setViewportSize({ width: 620, height: 600 });
    await page.waitForFunction("!document.querySelector('#path > .ko-popup')", { timeout: 5000 });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}
