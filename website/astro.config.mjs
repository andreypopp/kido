import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import { createCssVariablesTheme } from 'shiki';
import { deployment } from './site.config.mjs';

export default defineConfig({
  ...deployment,
  output: 'static',
  trailingSlash: 'always',
  // Astro reads Markdown itself, so Vite does not see imports outside the site.
  vite: {
    plugins: [{
      name: 'watch-docs',
      configureServer(server) {
        server.watcher.add(['../webview/app/README.md', '../koa/skills/koa-extension']
          .map(path => fileURLToPath(new URL(path, import.meta.url))));
      },
    }],
  },
  markdown: { shikiConfig: { theme: createCssVariablesTheme({ name: 'kido', variablePrefix: '--code-' }) } },
});
