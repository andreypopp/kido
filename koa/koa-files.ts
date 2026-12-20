'use server';


import type { Session } from './koa-records.ts';

import { run } from './koa-program.ts';



export async function attachment(request: { id: string }, signal?: AbortSignal): Promise<File> { return run('attachment', { scope: 'root' }, request, signal); }
export async function image(session: Session, id: string, key: { epoch: string; revision: number }, signal?: AbortSignal): Promise<File> { return run('image', { scope: 'agent', access: 'any' }, session, id, key, signal); }
export async function stepFile(session: Session, seq: number, index: number, signal?: AbortSignal): Promise<File> { return run('stepFile', { scope: 'agent', access: 'alive' }, session, seq, index, signal); }
export async function pathPreview(session: Session, token: string, signal?: AbortSignal): Promise<File> { return run('pathPreview', { scope: 'agent', access: 'alive' }, session, token, signal); }
export async function jobLog(session: Session, signal?: AbortSignal): Promise<File> { return run('jobLog', { scope: 'job', access: 'any' }, session, signal); }
