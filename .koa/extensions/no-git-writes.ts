import { extension, hook, ToolTask } from 'koa:extension';
import { refusal } from '../../.pi/extensions/no-git-writes/policy.ts';

export default extension(koa => ({
  hooks: [hook(ToolTask, {
    beforeTool({ name, arguments: input }) {
      const block = refusal(name, input, koa.parent);
      return block === undefined ? undefined : { block };
    },
  })],
}));
