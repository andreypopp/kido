import { registerHooks } from 'node:module';

const beside = (file: string): string => new URL(file, import.meta.url).href;
const own = new Map([['koa:extension', beside('./index.ts')], ['koa:extension/test', beside('./test.ts')]]);
const durable = import.meta.resolve('@earendil-works/pi-durable'), tree = durable.slice(0, durable.lastIndexOf('/node_modules/') + 1);

registerHooks({
  resolve(specifier, context, next) {
    const file = own.get(specifier);
    if (file) return next(file, context);
    const { parentURL } = context;
    if (!parentURL || parentURL.startsWith(tree) || !specifier.startsWith('@earendil-works/')) return next(specifier, context);
    try { return next(specifier, { ...context, parentURL: import.meta.url }); }
    catch (error) {
      // koa does not have this package. Node put the other parent into `context`.
      if (error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND') return next(specifier, { ...context, parentURL });
      throw error;
    }
  },
});
