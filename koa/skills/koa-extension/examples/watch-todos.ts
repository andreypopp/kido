import { extension } from 'koa:extension';

// For the service "todo" of the koapp dashboard in this ko session.
export default extension(koa => {
  const watch = async () => {
    let seen: Set<string> | undefined;
    for await (const rows of koa.data.watch<{ id: string; title: string }>('SELECT id, title FROM "todo.Todo" WHERE NOT done')) {
      for (const { id, title } of rows) if (seen && !seen.has(id)) koa.ui.notify(`New todo: ${title}`);
      seen = new Set(rows.map(row => row.id));
    }
  };
  // Only in the root agent, so that a row gives one notice. Not awaited: the watch ends when the agent closes.
  if (koa.parent === undefined) void watch().catch(error => koa.ui.notify(`watch-todos: ${error instanceof Error ? error.message : error}`, 'warning'));
  return {
    commands: [{
      name: 'add-todo',
      description: 'Add a todo to the list "inbox"',
      async run(title) { await koa.data.call('todo.add', { list: 'inbox', title }); },
    }],
  };
});
