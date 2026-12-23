import { extension, hook, ToolTask } from 'koa:extension';

// Also with options before the command: git -C /repo push.
const PUSH = /\bgit(?:\s+(?:-[Cc]|--git-dir|--work-tree|--namespace)\s+\S+|\s+-\S+)*\s+push\b/;

export default extension(koa => ({
  hooks: [hook(ToolTask, {
    beforeTool({ name, arguments: { command } }) {
      if (koa.parent === undefined || !['bash', 'async_bash'].includes(name) || typeof command !== 'string') return undefined;
      return PUSH.test(command) ? { block: 'Only the root agent pushes. Report the branch instead.' } : undefined;
    },
  })],
}));
