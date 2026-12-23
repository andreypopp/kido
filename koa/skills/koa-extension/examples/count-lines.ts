import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineTool, extension, obj, str } from 'koa:extension';

export default extension(koa => ({
  tools: [defineTool({
    name: 'count_lines',
    description: 'Count the lines of a text file.',
    parameters: obj({ path: str({ description: 'Relative to the working directory.' }) }),
    replay: 'safe',
    async execute({ path }) {
      const text = await readFile(resolve(koa.cwd, path), 'utf8');
      return { output: [{ type: 'text', text: `${text.split('\n').length} lines` }] };
    },
  })],
}));
