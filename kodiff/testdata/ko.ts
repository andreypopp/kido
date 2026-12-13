import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function fakeKo(directory: string) {
  const listing = (id: string, title: string, state: string) => ({ id, title, parent: id === "pane_9" ? "pane_1" : undefined,
    status: { kind: { type: "host", pane: { type: "koa_agent", session: "kido", status: { state: { type: state } } } } } });
  const candidates = ["kido-main", "reviewer", "docs", "ios"].map((title, index) => ({ target: { pane: `pane_${index + 1}`, record: "" }, title, session: "session_1", window: index < 2 ? "window_1" : "window_2" }));
  const layout = { layout: { sessions: [{ state: "open", id: "session_1", name: "kido", windows: [
    { id: "window_1", tree: { pane: "pane_1" }, floats: [{ pane: "pane_9" }] },
    { id: "window_2", tree: { pane: "pane_3" }, floats: [] },
  ] }, { state: "closed", id: "session_2", name: "stopped", windows: ["saved window"] }] }, panes: [listing("pane_9", "kodiff", "idle"), ...candidates.map((candidate, index) => listing(candidate.target.pane, candidate.title, ["running", "idle", "idle", "waiting"][index])),
    {id:"pane_10",title:"program report",status:{kind:{type:"host",pane:{type:"program",report:{state:{type:"running"},since:1}}}}},
    {id:"pane_11",title:"program without report",status:{kind:{type:"host",pane:{type:"program"}}}}] };
  await writeFile(join(directory, "ko-plan.json"), JSON.stringify({ candidates, layout, pane: layout.panes[0], sends: [{ type: "sent" }] }));
  await writeFile(join(directory, "ko"), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const root = __dirname;
const plan = JSON.parse(fs.readFileSync(path.join(root, 'ko-plan.json')));
const args = process.argv.slice(2);
let input = '';
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
 fs.appendFileSync(path.join(root, 'ko-calls.jsonl'), JSON.stringify({ args, input }) + '\\n');
 const route = args.at(-1);
 if (route.startsWith('/prompt/resolve?from=')) process.stdout.write(JSON.stringify(plan.candidates));
 else if (route === '/layout') process.stdout.write(JSON.stringify(plan.layout));
 else if (route === '/panes/pane_9') process.stdout.write(JSON.stringify(plan.pane));
 else if (JSON.stringify(args) === JSON.stringify(['api','-X','POST','--input','-','/prompt'])) {
  let body;
  try { body = JSON.parse(input); } catch { process.stderr.write('Invalid prompt JSON'); process.exitCode = 99; return; }
  if (!body || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'from,id,target,text'
   || body.from !== 'pane_9' || typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(body.id)
   || !body.target || Object.keys(body.target).sort().join(',') !== 'pane,record'
   || !plan.candidates.some(candidate => candidate.target.pane === body.target.pane && candidate.target.record === body.target.record)
   || typeof body.text !== 'string' || !body.text || (plan.expectedText !== undefined && body.text !== plan.expectedText)) {
   process.stderr.write('Invalid SendPrompt body: ' + input); process.exitCode = 99; return;
  }
  const counter = path.join(root, 'ko-count');
  const index = fs.existsSync(counter) ? Number(fs.readFileSync(counter)) : 0;
  fs.writeFileSync(counter, String(index + 1));
  const result = plan.sends[Math.min(index, plan.sends.length - 1)];
  const finish = () => {
   if (result.type === 'sent') process.stdout.write(JSON.stringify({ via: { type: 'paste' } }));
   else { process.stdout.write(JSON.stringify({ kind: result.type, message: result.message || result.type })); process.exitCode = 1; }
  };
  if (result.type === 'timeout') setTimeout(finish, 10000);
  else if (result.gate) { const timer = setInterval(() => { if (fs.existsSync(path.join(root, result.gate))) { clearInterval(timer); finish(); } }, 10); setTimeout(() => { clearInterval(timer); process.exitCode = 1; }, 4000).unref(); }
  else finish();
 } else { process.stderr.write('Unexpected ko call: ' + JSON.stringify(args)); process.exitCode = 99; }
});
`, { mode: 0o755 });
}
