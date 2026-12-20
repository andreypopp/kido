import { webkit } from 'playwright';
import {spawn} from 'node:child_process';
import { once } from 'node:events';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { deadline } from '../../koa/visual/deadline.ts';
const args = process.argv.slice(2);
let runs = 3;
if (args[0] === '--runs') { args.shift(); runs = Number(args.shift()); }
const scenario = args.pop();
if (!Number.isSafeInteger(runs) || runs < 1 || runs % 2 !== 1 || !['mixed', 'folded'].includes(scenario) || !args.length || args.some(arg => arg.startsWith('--'))) throw Error('usage: node scripts/bench.mjs [--runs N] BUILD... mixed|folded');
const W = await mkdtemp('/tmp/kodiff-bench-');
let patch='';
for(let f=0;f<2000;f++) {const p=`src/module${String(Math.floor(f/20)).padStart(3,'0')}/service${f}.ts`; const type=scenario==='folded'?'delete':f%20===0?'add':f%40===1?'delete':'modify';patch+=`diff --git a/${p} b/${p}\n${type==='add'?'new file mode 100644\n':type==='delete'?'deleted file mode 100644\n':''}--- ${type==='add'?'/dev/null':'a/'+p}\n+++ ${type==='delete'?'/dev/null':'b/'+p}\n`;if(type==='modify')for(let h=0;h<4;h++){patch+=`@@ -${h*60+1},20 +${h*60+1},20 @@ function processBatch${h}()\n`;for(let l=0;l<25;l++){let mark=l<5?'-':l<10?'+':' ';patch+=`${mark}  const value${l} = records.map(item => item.amount ${mark==='-'?'+':'*'} ${f+h+l});\n`;}}else {patch+=`@@ -${type==='add'?'0,0':'1,100'} +${type==='delete'?'0,0':'1,100'} @@\n`;for(let l=0;l<100;l++)patch+=`${type==='add'?'+':'-'}export const item${l} = { id: ${f}, label: "record_${l}", enabled: true };\n`;}}

for (const name of ['open', 'xdg-open']) await writeFile(join(W, name),'#!/bin/sh\nexit 0\n',{mode:0o755});
const results = new Map(args.map(build => [build, []]));
try {
for(let run=0;run<runs;run++) for (const build of args) {
const out = results.get(build);
const child=spawn(join(resolve(build), 'bin/kodiff'),['--ko-browser'],{cwd:W,env:{PATH:W+':'+dirname(process.execPath)+':/usr/bin:/bin',HOME:W},stdio:['pipe','pipe','pipe']});
let browser;
try {
child.stdin.end(patch);child.stderr.pipe(process.stderr);
const url=await deadline('program URL', 60, new Promise((res,rej)=>{child.stdout.on('data',b=>{const m=b.toString().match(/http:\/\/127.0.0.1:\d+\//);if(m)res(m[0]);});child.on('exit',c=>rej(Error('exit '+c)));}));
browser=await webkit.launch();const page=await browser.newPage({viewport:{width:1440,height:1000}});page.on('pageerror',e=>console.log('PAGEERROR',String(e)));
await page.addInitScript(()=>{window.measure={first:null,ready:null};function scan(){let nodes=[...document.querySelectorAll('diffs-container')];if(window.measure.first===null&&(nodes.some(n=>n.shadowRoot?.querySelector('[data-line]'))||document.querySelectorAll('.fh').length>10))window.measure.first=performance.now();if(window.measure.ready===null&&document.documentElement.dataset.ready==='true')window.measure.ready=performance.now();requestAnimationFrame(scan)}requestAnimationFrame(scan);});
await page.goto(url,{waitUntil:'domcontentloaded',timeout:60000});await page.waitForFunction(()=>window.measure.first!==null&&window.measure.ready!==null, undefined, {timeout:60000});const start=await page.evaluate(()=>window.measure);await page.locator('#diff').focus();
const steps={j:[],J:[],scroll:[]};
for(const key of ['j','scroll','J'])for(let i=0;i<(key==='j'?40:24);i++){steps[key].push(await page.evaluate(async key=>{const start=performance.now();if(key==='scroll')document.getElementById('diff').scrollBy(0,document.getElementById('diff').clientHeight);else document.getElementById('diff').dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));const sync=performance.now()-start;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));return {ms:performance.now()-start,sync};},key));}
const headers=await page.evaluate(()=>({fh:document.querySelectorAll('.fh').length,scrollTop:document.getElementById('diff').scrollTop}));
const s=a=>{const v=a.map(x=>x.ms).sort((x,y)=>x-y);return {max:+v.at(-1).toFixed(1),median:+v[v.length>>1].toFixed(1),syncMax:+Math.max(...a.map(x=>x.sync)).toFixed(1)}};
out.push({first:+start.first.toFixed(0),ready:+start.ready.toFixed(0),j:s(steps.j),scroll:s(steps.scroll),J:s(steps.J),headers});
console.log(build, 'run', run + 1, JSON.stringify(out.at(-1)));
} finally {
try { if (browser) await deadline('browser shutdown', 5, browser.close()); }
finally {
if (child.exitCode === null && child.signalCode === null) {
const exited = once(child, 'exit');
child.kill('SIGTERM');
await deadline('program shutdown', 5, exited);
}
}
}
}
for (const [build, out] of results) {
console.log(build, scenario, JSON.stringify(out));
const median = values => values.sort((a,b) => a-b)[values.length >> 1];
console.table({ [build]: { first: median(out.map(r => r.first)), j: median(out.map(r => r.j.max)), scroll: median(out.map(r => r.scroll.max)), J: median(out.map(r => r.J.max)) } });
}
} finally { await rm(W, { recursive: true, force: true }); }
