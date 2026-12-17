'use server';


import type { Session } from './koa-records.ts';

import { run } from './koa-program.ts';



export async function attachment(request: { id: string }): Promise<File> { return run('attachment', { scope: 'root' }, request); }
export async function image(session: Session, id: string, key: { epoch: string; revision: number }): Promise<File> { return run('image', { scope: 'agent', access: 'any' }, session, id, key); }
export async function stepFile(session: Session, seq: number, index: number): Promise<File> { return run('stepFile', { scope: 'agent', access: 'alive' }, session, seq, index); }
export async function pathPreview(session: Session, token: string, signal?: AbortSignal): Promise<File> { return run('pathPreview', { scope: 'agent', access: 'alive' }, session, token, signal); }
export async function jobLog(session: Session): Promise<File> { return run('jobLog', { scope: 'job', access: 'any' }, session); }
