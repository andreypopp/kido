import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import { createCssVariablesTheme } from 'shiki';
import { deployment } from './site.config.mjs';

export default defineConfig({
  ...deployment,
  output: 'static',
  trailingSlash: 'always',
  // The dev server watches this directory, and Astro reads markdown itself,
  // so Vite does not see the guide that src/pages/docs/apps.astro imports.
  vite: {
    plugins: [{
      name: 'watch-apps-guide',
      configureServer(server) {
        server.watcher.add(fileURLToPath(new URL('../webview/app/README.md', import.meta.url)));
      },
    }],
  },
  markdown: { shikiConfig: { theme: createCssVariablesTheme({ name: 'kido', variablePrefix: '--code-' }) } },
});
