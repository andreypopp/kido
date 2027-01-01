import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { webview } from "./index.ts";

test("browser surface is absent and stdin stays unread", { timeout: 5000 }, async () => {
  const flowing = process.stdin.readableFlowing;
  const view = await webview(createServer(), { target: "browser" });
  try {
    assert.equal(view.surface, undefined);
    assert.equal(view.ended, false);
    assert.equal(process.stdin.readableFlowing, flowing);
    view.on("close", () => assert.fail("browser close event"));
    await view.status({ state: "idle", title: "Browser", closeable: true });
  } finally { await view.close(); }
});

test("the browser transport drops a client's person header, for a request and an upgrade", { timeout: 5000 }, async () => {
  const seen: unknown[] = [];
  const server = createServer((req, res) => { seen.push(req.headers["ko-person"]); res.end(); });
  server.on("upgrade", (req, socket) => { seen.push(req.headers["ko-person"]); socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n"); });
  const view = await webview(server, { target: "browser" });
  try {
    const plain = request(view.url!, { headers: { "Ko-Person": "forged" } }).end();
    (await once(plain, "response"))[0].resume();
    const upgraded = request(view.url!, { headers: { "kO-pErSoN": "forged", Connection: "Upgrade", Upgrade: "x" } }).end();
    (await once(upgraded, "upgrade"))[1].destroy();
    assert.deepEqual(seen, [undefined, undefined]);
  } finally { await view.close(); }
});

test("root status and lazy close inbox settle and deduplicate messages", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "webview-inbox-"));
  const ko = join(dir, "ko");
  const log = join(dir, "log");
  writeFileSync(ko, `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const dir = ${JSON.stringify(dir)};
const log = value => fs.appendFileSync(dir + '/log', JSON.stringify(value) + '\\n');
const args = process.argv.slice(2);
log({args});
if (args[0] === 'webview') {
  console.log(JSON.stringify({type:'surface',surface:{type:'page',serving:true}}));
  console.log(JSON.stringify({type:'supported',supported:true}));
  process.stdin.resume();
} else if (args[1] === '-X') {
  let body = '';
  process.stdin.on('data', bytes => body += bytes);
  process.stdin.on('end', () => {
    log({body:JSON.parse(body)});
    if (JSON.parse(body).title === 'No listener') fs.writeFileSync(dir + '/send-close', '');
  });
} else {
  const second = fs.existsSync(dir + '/reconnect');
  fs.writeFileSync(dir + '/reconnect', '');
  const messages = second ? [
    {id:'root0001',kind:'close',from:{type:'user'},text:''},
    {id:'pane0001',kind:'close',from:{type:'pane',pane:'pane_2'},text:''},
    {id:'other001',kind:'notice',from:{type:'user'},text:''},
    {id:'child001',kind:'close',from:{type:'user'},text:'child'},
    {id:'data0001',kind:'close',from:{type:'user'},text:'',data:{}},
    {id:'pane0001',kind:'close',from:{type:'user'},text:''}
  ] : [{id:'root0001',kind:'close',from:{type:'user'},text:''}];
  for (const [seq, message] of messages.entries()) console.log(JSON.stringify({...message,seq:seq+1}));
  readline.createInterface({input:process.stdin}).on('line', line => {
    log({answer:JSON.parse(line)});
    if (!second) process.exit(0);
  });
  process.stdin.on('end', () => process.exit(0));
  if (second) fs.watch(dir, () => {
    if (fs.existsSync(dir + '/send-close')) {
      fs.unlinkSync(dir + '/send-close');
      console.log(JSON.stringify({id:'root0002',kind:'close',from:{type:'user'},text:'',seq:7}));
    }
  });
}
`, { mode: 0o700 });
  const script = `
    import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    import {setImmediate} from 'node:timers/promises';
    import {createServer} from 'node:http';
    import {webview} from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const view = await webview(createServer(), {ko:${JSON.stringify(ko)},timeoutMs:1000});
    assert.equal(readFileSync(${JSON.stringify(log)}, 'utf8').includes('--stream'), false);
    let closes = 0;
    const listener = () => { closes++; };
    view.on('close', listener);
    view.on('close', listener);
    view.off('close', listener);
    await view.status({state:'blocked',kind:'question',progress:42,title:'Editor',app:'editor',msg:'Draft',closeable:true});
    const until = Date.now() + 4000;
    while (readFileSync(${JSON.stringify(log)}, 'utf8').trim().split('\\n').filter(line => JSON.parse(line).answer).length < 7) {
      if (Date.now() > until) throw new Error('inbox answers timed out');
      await setImmediate();
    }
    assert.equal(closes, 1);
    view.off('close', listener);
    await view.status({state:'idle',title:'No listener'});
    while (!readFileSync(${JSON.stringify(log)}, 'utf8').includes('root0002')) {
      if (Date.now() > until) throw new Error('no-listener answer timed out');
      await setImmediate();
    }
    assert.equal(closes, 1);
    await view.close();
    await assert.rejects(view.status({state:'idle'}), /closed/);
    assert.throws(() => view.on('close', listener), /closed/);
  `;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, KO_PANE: 'pane_1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', bytes => { stderr += bytes; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr)));
    });
    const records = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(records.filter(row => row.body).map(row => row.body), [{state:'blocked',kind:'question',progress:42,title:'Editor',app:'editor',msg:'Draft',closeable:true,type:'set',id:''}, {state:'idle',title:'No listener',type:'set',id:''}]);
    assert.deepEqual(records.filter(row => row.args?.[0] === 'api').map(row => row.args).sort(), [
      ['api','--stream','/panes/pane_1/messages'],
      ['api','--stream','/panes/pane_1/messages'],
      ['api','-X','POST','--input','-','/panes/pane_1/status'],
      ['api','-X','POST','--input','-','/panes/pane_1/status'],
    ]);
    assert.deepEqual(records.filter(row => row.answer).map(row => row.answer), [
      {type:'ack',id:'root0001'}, {type:'ack',id:'root0001'},
      {type:'refuse',id:'pane0001'}, {type:'refuse',id:'other001'},
      {type:'refuse',id:'child001'}, {type:'refuse',id:'data0001'},
      {type:'refuse',id:'pane0001'}, {type:'refuse',id:'root0002'},
    ]);
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test("close stops an inbox that stays open after stdin ends", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "webview-inbox-close-"));
  const ko = join(dir, "ko");
  writeFileSync(ko, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'webview') {
  console.log(JSON.stringify({type:'surface',surface:{type:'page',serving:true}}));
  console.log(JSON.stringify({type:'supported',supported:true}));
  process.stdin.resume();
} else if (args[0] === 'api' && args[1] === '--stream') {
  console.log(JSON.stringify({id:'close001',kind:'close',from:{type:'user'},text:'',seq:1}));
  process.stdin.resume();
  setInterval(() => {}, 1000);
} else process.exit(1);
`, { mode: 0o700 });
  const script = `
    import assert from 'node:assert/strict';
    import {createServer} from 'node:http';
    import {webview} from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const view = await webview(createServer(), {ko:${JSON.stringify(ko)},timeoutMs:5000});
    await new Promise(resolve => view.on('close', resolve));
    const start = performance.now();
    await view.close();
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 1000, 'close waited for the inbox deadline: ' + Math.round(elapsed) + ' ms');
  `;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, KO_PANE: 'pane_1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', bytes => { stderr += bytes; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr)));
    });
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test("inbox failures back off and close cancels the next retry", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "webview-backoff-"));
  const ko = join(dir, "ko");
  writeFileSync(ko, `#!/bin/sh
if [ "$1" = webview ]; then
  printf '%s\\n' '{"type":"surface","surface":{"type":"terminal","serving":false}}' '{"type":"supported","supported":true}'
  exec /bin/cat >/dev/null
fi
exit 1
`, { mode: 0o700 });
  const script = `
    import assert from 'node:assert/strict';
    import {createServer} from 'node:http';
    import {webview} from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const view = await webview(createServer(), {ko:${JSON.stringify(ko)},timeoutMs:1000});
    const originalSet = globalThis.setTimeout;
    const originalClear = globalThis.clearTimeout;
    const delays = [];
    const retries = new Set();
    let pending;
    let ready;
    const scheduled = new Promise(resolve => ready = resolve);
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms === 1000) return originalSet(callback, ms, ...args);
      delays.push(ms);
      const handle = originalSet(() => {
        retries.delete(handle);
        if (delays.length < 3) callback(...args);
        else { pending = handle; ready(); }
      }, 0);
      retries.add(handle);
      return handle;
    };
    let cancelled = false;
    globalThis.clearTimeout = handle => {
      if (handle === pending) cancelled = true;
      retries.delete(handle);
      return originalClear(handle);
    };
    try {
      view.on('close', () => assert.fail('failed stream delivered close'));
      await scheduled;
      assert.deepEqual(delays, [100, 200, 400]);
      await view.close();
      assert.equal(cancelled, true);
      assert.equal(retries.size, 0);
    } finally {
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
      await view.close();
    }
  `;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {env:{...process.env,KO_PANE:'pane_1'},stdio:['pipe','pipe','pipe']});
      let stderr = '';
      child.stderr.on('data', bytes => { stderr += bytes; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr)));
    });
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test("page handshake precedes readiness and stdin end is one event", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "webview-page-"));
  const ko = join(dir, "ko");
  const calls = join(dir, "calls");
  writeFileSync(ko, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nprintf '%s\\n' '{"type":"surface","surface":{"type":"page","serving":true}}' '{"type":"supported","supported":false}'\nexec /bin/cat >/dev/null\n`, { mode: 0o700 });
  const script = `
    import assert from "node:assert/strict";
    import { createServer } from "node:http";
    import { webview } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    const view = await webview(createServer(), { ko: ${JSON.stringify(ko)} });
    assert.deepEqual(view.surface, { type: "page", serving: true });
    assert.equal(view.ended, false);
    assert.equal(view.shown, true);
    assert.equal(process.stdout.isTTY, undefined);
    await view.show("/ignored");
    await view.hide();
    assert.equal(view.shown, true);
    let ends = 0;
    view.on("end", () => { ends++; });
    const ended = new Promise(resolve => view.on("end", resolve));
    process.stdout.write("ready\\n");
    await ended;
    assert.equal(view.ended, true);
    assert.equal(ends, 1);
    let replayed = false;
    view.on("end", () => { replayed = true; });
    await Promise.resolve();
    assert.equal(replayed, false);
    await view.show();
    await view.close();
  `;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe" });
      let stdout = "", stderr = "";
      child.stdout.on("data", bytes => { stdout += bytes; if (stdout.includes("ready\n")) child.stdin.end(); });
      child.stderr.on("data", bytes => { stderr += bytes; });
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error(stderr)));
    });
    const logged = readFileSync(calls, "utf8").trim().split("\n");
    assert.equal(logged.length, 1);
    assert.match(logged[0]!, /^webview serve --socket /);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
