import { openStore } from '../koa-store.ts';
import { open, prompt, spawning, treeFixture } from '../koa-tree-fixture.ts';

const [dir = '', at = ''] = process.argv.slice(2);
const exit = (phase: string): void => { if (at === phase) process.exit(9); };
const fixture = await treeFixture({ after() {} }, {
  dir, ...(at === 'child-streams' ? { settings: { retry: { enabled: false } }, tokensPerSecond: 200 } : {}), answer: spawning(async () => { exit('child-works'); return at === 'child-streams' ? 'some text '.repeat(400) : 'the result'; }, () => { exit('parent-answers'); }),
  kit: { openStore: async (file, create) => { const store = await openStore(file, create); if (create?.parent) exit('child-file'); return store; } },
});
fixture.kit.openSession = (make => async plan => {
  const session = await make(plan), submit = session.submit, resume = session.resume;
  if (!plan.root) exit('child-open');
  let updates = 0;
  if (!plan.root) session.subscribe(event => { if (event.type === 'message_update' && ++updates === 20) exit('child-streams'); });
  session.resume = () => { if (!plan.root) exit('child-resume'); resume(); };
  session.submit = async input => {
    const report = plan.root && input.id.startsWith('report:');
    if (report) exit('report-before');
    const sent = await submit(input);
    if (report) exit('report-sent');
    if (!plan.root) exit('task-sent');
    return sent;
  };
  return session;
})(fixture.kit.openSession);
const { tree } = await fixture.start();
await open(tree.root).submit(prompt('go'));
await new Promise(() => { setInterval(() => {}, 1000); });
