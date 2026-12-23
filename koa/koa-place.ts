import { existsSync, realpathSync } from 'node:fs';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc, type ConversationId, type Tx } from '@earendil-works/pi-durable';
import type { Session } from './koa-contract.ts';

// Where the commands and the files of a session are. Inside a runtime and routed to it are two places: the paths differ.
export type Place = { cwd: string } & ({ type: 'host' } | { type: 'routed' | 'inside'; name: string });

// from: the place of the turn that was stopped at the last move. old: the user's prompts that were in the queue then. They never start, so they are not work.
type Placed = { place?: Place; from?: Place | null; at?: number; old?: string[] };
export const PlaceDoc = defineDoc<Placed>({ kind: 'koa.place', version: 1, scope: 'conversation', history: 'latest', fork: 'current', initial: () => ({}), checkpointWhen: () => true });

// ko starts a program again in the real path of its directory.
export function placeOf(directory: string, inside: string | undefined, routed: string | undefined): Place {
  const cwd = existsSync(directory) ? realpathSync(directory) : directory;
  return inside ? { type: 'inside', name: inside, cwd } : routed ? { type: 'routed', name: routed, cwd } : { type: 'host', cwd };
}
export function placeText(place: Place | null | undefined): string {
  switch (place?.type) {
    case undefined: return 'an unknown place';
    case 'host': return `${place.cwd} on the host`;
    case 'routed': return `${place.cwd} with runtime ${place.name}`;
    case 'inside': return `${place.cwd} inside runtime ${place.name}`;
  }
}
export const samePlace = (one: Place, other: Place): boolean => placeText(one) === placeText(other);
export const readPlace = async ({ harness }: Pick<Session, 'harness'>, id: ConversationId): Promise<Readonly<Placed>> => await harness.snapshot(PlaceDoc, id, BACKGROUND_CONTEXT) ?? {};
export const writePlace = (placed: Placed) => async (tx: Tx, id: ConversationId): Promise<void> => { Object.assign(await tx.doc(PlaceDoc, id), placed); };
