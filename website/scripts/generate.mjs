import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import ts from 'typescript';
import { bundle, check, options } from './bundle.mjs';
import { markdown } from './reference.mjs';

const read = file => readFileSync(file, 'utf8').trim();
const { packages } = JSON.parse(read('../../koa/package-lock.json'));
const pi = ['chord', 'pi-agent-core', 'pi-ai', 'pi-coding-agent', 'pi-durable', 'pi-schema', 'pi-telemetry', 'pi-tui'];
const version = packages['node_modules/@earendil-works/pi-durable'].version;
assert.equal(version, '1.11.0', 'Check pi-LICENSE against earendil-works/pi at the new tag.');
const dir = mkdtempSync('node_modules/.koa-');
try {
  const deps = `${dir}/node_modules`;
  await Promise.all([...pi.map(name => `@earendil-works/${name}`), '@anthropic-ai/sdk', 'openai'].map(async name => {
    const { resolved, integrity } = packages[`node_modules/${name}`];
    const response = await fetch(resolved, { signal: AbortSignal.timeout(30000) });
    assert(response.ok, `${response.status} ${resolved}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(`sha512-${createHash('sha512').update(bytes).digest('base64')}`, integrity, name);
    mkdirSync(`${deps}/${name}`, { recursive: true });
    execFileSync('tar', ['-xz', '-C', `${deps}/${name}`, '--strip-components=1'], { input: bytes });
  }));
  cpSync('../../koa/extension', `${dir}/extension`, { recursive: true });
  const { declarations, reference } = await bundle(dir);
  const file = `${dir}/koa-extension.d.ts`;
  writeFileSync(file, declarations);
  check(ts.getPreEmitDiagnostics(ts.createProgram([file], { ...options, noEmit: true, types: [] })));
  cpSync('sdk.mts', `${dir}/sdk.mts`);
  const program = ts.createProgram([file, `${dir}/sdk.mts`], { ...options, noEmit: true, skipLibCheck: true });
  check(ts.getPreEmitDiagnostics(program));
  const checker = program.getTypeChecker();
  for (const test of [false, true]) {
    const id = test ? 'koa:extension/test' : 'koa:extension';
    const module = checker.getAmbientModules().find(s => s.name === `"${id}"`);
    const actual = checker.getExportsOfModule(module).map(s => {
      const target = checker.getAliasedSymbol(s);
      return [s.name, !!(target.flags & ts.SymbolFlags.Value)];
    });
    assert.deepEqual(actual.sort(), reference.filter(item => item.test === test).map(item => [item.name, item.value]).sort());
  }
  const notices = `Pi ${version} (${pi.join(', ')})\n\n${read('pi-LICENSE')}\n\n${read(`${deps}/@earendil-works/pi-schema/THIRD_PARTY_NOTICES/typebox-LICENSE`)}`;
  const sdk = ['@anthropic-ai/sdk', 'openai'].map(name =>
    `${name} ${packages[`node_modules/${name}`].version} (adapted declarations)\n\n${read(`${deps}/${name}/LICENSE`)}`);
  const files = {
    'API.md': await markdown(reference, version, notices),
    'koa-extension.d.ts': `// Generated with npm run generate in website/scripts.\n${declarations}\n/*\n${[notices, ...sdk].join('\n\n')}\n*/\n`,
  };
  for (const [name, content] of Object.entries(files)) {
    const path = `../../koa/skills/koa-extension/${name}`;
    if (process.argv.includes('--check')) assert(readFileSync(path, 'utf8') === content, `${path} differs. Run npm run generate.`);
    else writeFileSync(path, content);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
