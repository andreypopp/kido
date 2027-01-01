import { url } from './site';

export const groups = [
  { name: 'Start', t: 5 },
  { name: 'ko', t: 2 },
  { name: 'Kido.app', t: 0 },
  { name: 'koa', t: 1 },
  { name: 'koapp: apps', t: 4 },
  { name: 'koapp: data', t: 4 },
  { name: 'kow', t: 3 },
] as const;
export type Group = (typeof groups)[number]['name'];
export type Frontmatter = {
  title: string;
  group: Group;
  order: number;
  /** A picture after the first paragraph: the name NAME of `assets/shot-NAME-light.png` and `-dark.png`, and its text. */
  shot?: { name: string; alt: string };
};

const files = import.meta.glob<Frontmatter>('../pages/docs/*.{md,astro}', { import: 'frontmatter' });
export const loadPages = async () =>
  (await Promise.all(Object.entries(files).map(async ([file, load]) => {
    const slug = file.slice(file.lastIndexOf('/') + 1, file.lastIndexOf('.'));
    return { ...(await load()), href: url(slug === 'index' ? 'docs/' : `docs/${slug}/`) };
  }))).sort((a, b) =>
    groups.findIndex((g) => g.name === a.group) - groups.findIndex((g) => g.name === b.group) || a.order - b.order);
