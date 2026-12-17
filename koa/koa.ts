#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const env = { ...process.env };
for (const key of ['OSC7577_TOKEN', 'KOA_CHECKOUT', 'KOA_RELOAD']) delete env[key];
const build = spawnSync('make', ['--no-print-directory', '-C', dir, 'build'], { env, stdio: ['ignore', 2, 2] });
if (build.error) process.stderr.write(`koa: ${build.error.message}\n`);
if (build.status !== 0) process.exit(build.status ?? 1);
const server = fileURLToPath(new URL('../build/koa/share/koa/server.js', import.meta.url));
if (!process.execve) throw Error('this node has no process.execve');
process.execve(process.execPath, [process.execPath, '--enable-source-maps', server, ...process.argv.slice(2)], { ...process.env, KOA_CHECKOUT: fileURLToPath(import.meta.url) });
