import config from '../../../share/ko/config-schema.json';
import type { Schema } from './openapi';

const defs = config.$defs as Record<string, Schema>;

const resolve = (schema: Schema): Schema => {
  const { $ref, ...own } = schema;
  const merged: Schema = $ref ? { ...resolve(defs[$ref.slice($ref.lastIndexOf('/') + 1)]), ...own } : own;
  const some = merged.anyOf?.filter((part) => part.type !== 'null').map(resolve);
  if (some?.length === 1) {
    const { anyOf, ...rest } = merged;
    return { ...some[0], ...rest };
  }
  return {
    ...merged,
    ...(some && { anyOf: some }),
    ...(merged.oneOf && { oneOf: merged.oneOf.map(resolve) }),
    ...(merged.items && { items: resolve(merged.items) }),
    ...(merged.properties && { properties: Object.fromEntries(Object.entries(merged.properties).map(([name, value]) => [name, resolve(value)])) }),
    ...(merged.patternProperties && { patternProperties: Object.fromEntries(Object.entries(merged.patternProperties).map(([name, value]) => [name, resolve(value)])) }),
  };
};

export type Setting = { name: string; schema: Schema; key?: string };
const settings = (name: string, schema: Schema): Setting[] =>
  schema.patternProperties
    ? Object.entries(schema.patternProperties).map(([key, value]) => ({ name: `${name}.KEY`, schema: value, key }))
    : schema.properties && !schema.required
      ? [
          ...(name.includes('.') && schema.description ? [{ name, schema: { description: schema.description } }] : []),
          ...Object.entries(schema.properties).flatMap(([field, value]) => settings(`${name}.${field}`, value)),
        ]
      : [{ name, schema }];

export const section = (key: 'app' | 'server') => {
  const schema = resolve(config.properties[key] as Schema);
  const all = Object.entries(schema.properties ?? {}).map(([name, value]) => ({
    name,
    description: value.properties || value.patternProperties ? value.description : undefined,
    settings: settings(name, value),
  }));
  const single = (group: (typeof all)[number]) => group.settings.length === 1 && group.settings[0].name === group.name;
  return { description: schema.description, top: all.filter(single).flatMap((group) => group.settings), groups: all.filter((group) => !single(group)) };
};
