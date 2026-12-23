// The production run finds what only tests use; an export that its own file needs too is a seam for a test. The other run finds what nothing outside its file uses, also in the tests.
export default ({ production }: { production: boolean }) => ({
  entry: ['koa-main.ts!', 'koa-supervise.ts!', 'page/page.ts!', 'extension/*.ts!', 'skills/koa-extension/examples/*.ts!', 'scripts/*.ts', '*.test.ts', 'testdata/**/*.{ts,mjs}', 'visual/*.ts'],
  project: ['**/*.{ts,tsx}!', '!*.test.ts!', '!*-fixture.ts!', '!koa-fake-provider.ts!', '!testdata/**!', '!visual/**!', '!scripts/**!'],
  paths: { 'ko:app': ['../webview/app/app.ts'] },
  ignoreExportsUsedInFile: production,
  // unlisted: the page takes react from webview/ui through the paths of tsconfig.json. binaries: a test runs make.
  exclude: ['unlisted', 'binaries'],
  // koa finds it by its path, and pi's loader imports it.
  ignoreDependencies: ['pi-observational-memory'],
  // koapp schema puts the types that a server module exports into openapi.json, for a client that is not the page.
  ignoreIssues: { 'koa-api.ts': ['types'] },
});
