import { defineDoc, extension } from 'koa:extension';

const Todo = defineDoc<{ items: string[] }>({
  kind: 'todo.items', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ items: [] }), checkpointWhen: () => true,
});

export default extension(koa => ({
  commands: [{
    name: 'todo',
    description: 'Add a task, or choose one that is done',
    async run(args, ui) {
      if (args) return koa.commit(async (tx, id) => { (await tx.doc(Todo, id)).items.push(args); });
      const items = await koa.commit(async (tx, id) => [...(await tx.doc(Todo, id)).items]);
      const done = items.length ? await ui.select('Which task is done?', items) : undefined;
      if (done === undefined) return;
      await koa.commit(async (tx, id) => {
        const list = (await tx.doc(Todo, id)).items, at = list.indexOf(done);
        if (at >= 0) list.splice(at, 1);
      });
    },
  }],
}));
