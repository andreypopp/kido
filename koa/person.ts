import type { Person } from './koa-records.ts';

const longName = ({ login, name }: Person): string => name || login;

// The login is always there, so the text depends only on this person.
export const fullName = ({ login, name }: Person): string => name ? `${name} (${login})` : login;

const firstName = ({ login, name }: Person): string => name?.split(' ')[0] || login;

export function shortName(person: Person, people: readonly Person[]): string {
  const clash = (text: (other: Person) => string) => people.some(other => other.login !== person.login && text(other) === text(person));
  if (!clash(firstName)) return firstName(person);
  return clash(longName) ? fullName(person) : longName(person);
}

// The reader of a person: their login, and none for the owner.
export const readerOf = (person: Person | undefined): string | undefined => person && !person.owner ? person.login : undefined;
