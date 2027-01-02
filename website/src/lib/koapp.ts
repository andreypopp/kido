import type { MarkdownHeading } from 'astro';
import { compiledContent, getHeadings } from '../../../webview/app/README.md';
import { github, url } from './site';

// The koapp pages show sections of webview/app/README.md, the guide that
// koapp installs. Each `##` section of the guide has one place here: a
// page, or `omitted`. `lift` drops the section's own heading and moves
// its subsections one level up, for a section that fills its page.
const pages = {
  'koapp-getting-started': [{ id: 'what-an-app-is' }, { id: 'a-walkthrough' }, { id: 'the-look-of-an-app' }],
  'koapp-server-functions': [{ id: 'server-functions', lift: true }],
  'koapp-lifecycle': [{ id: 'the-lifecycle', lift: true }],
  'koapp-kido-app': [{ id: 'context-menus' }, { id: 'the-sidebar' }, { id: 'voice' }],
  'koapp-commands': [{ id: 'running-checking-and-building', lift: true }, { id: 'files-and-packages' }],
} as const satisfies Record<string, readonly { id: string; lift?: true }[]>;
// The site has its own text for these. "Services and tools" (src/pages/docs/koapp-services.md),
// "Data in pages" (koapp-data-pages.md), "Tables" (koapp-tables.md), "Tables of outside data"
// (koapp-sources.md) and "Table functions" (koapp-functions.md) are the text for the five
// sections on dashboard services.
const omitted = ['setup', 'write-a-dashboard-service', 'keep-the-rows-of-a-table-outside-the-database',
  'read-the-rows-of-a-function-with-sql', 'call-dashboard-services-from-a-page', 'change-the-fields-of-a-table'];

// A reference of the guide to a design document, as a section of the site.
const designs: Record<string, string> = {
  'Sandbox boundary': 'docs/apps/#the-sandbox',
  'Page panes': 'docs/apps/#two-ways-to-show-a-page',
};

export const source = `${github}/blob/main/webview/app`;
export type Page = keyof typeof pages;

const fail = (message: string): never => { throw new Error(`webview/app/README.md: ${message}`); };

const all = getHeadings();
const text = await compiledContent();
// The sections: from one `<h2>` to the next.
const starts = [...text.matchAll(/<h2 id="([^"]+)">/g)].map((match) => ({ id: match[1]!, at: match.index }));
const sections = new Map(starts.map(({ id, at }, index) => [id, text.slice(at, starts[index + 1]?.at)]));

const placed = new Map<string, Page>();
for (const [page, list] of Object.entries(pages)) for (const { id } of list) placed.set(id, page as Page);
for (const id of placed.keys()) if (!sections.has(id)) fail(`the section "${id}" of the page ${placed.get(id)} is missing`);
for (const id of sections.keys()) {
  if (!placed.has(id) && !omitted.includes(id)) fail(`the section "${id}" has no page: add it to a page or to "omitted" in website/src/lib/koapp.ts`);
}
// The page of each heading, for a link from one section to another.
const home = new Map<string, Page>();
{
  let page: Page | undefined;
  for (const { depth, slug } of all) {
    if (depth === 2) page = placed.get(slug);
    if (depth >= 2 && page) home.set(slug, page);
  }
}

const shift = (html: string) => html
  .replace(/^<h2[^>]*>.*?<\/h2>/s, '')
  .replace(/<(\/?)h([3-6])\b/g, (_, close, level) => `<${close}h${Number(level) - 1}`);

/** The sections of one page as HTML, and their headings for the page's list. */
export function guide(page: Page): { html: string; headings: MarkdownHeading[] } {
  const headings: MarkdownHeading[] = [];
  let html = '';
  for (const { id, lift } of pages[page] as readonly { id: string; lift?: true }[]) {
    const from = all.findIndex((h) => h.depth === 2 && h.slug === id);
    const rest = all.slice(from + 1);
    const end = rest.findIndex((h) => h.depth <= 2);
    const own = [all[from]!, ...rest.slice(0, end < 0 ? undefined : end)];
    headings.push(...(lift ? own.slice(1).map((h) => ({ ...h, depth: h.depth - 1 })) : own));
    html += lift ? shift(sections.get(id)!) : sections.get(id)!;
  }
  html = html
    .replace(/href="#([^"]+)"/g, (_, slug) => {
      const target = home.get(slug) ?? fail(`a link to "#${slug}", which no page has`);
      return `href="${target === page ? '' : url(`docs/${target}/`)}#${slug}"`;
    })
    .replace(/<a href="[^"]*\/docs\/design-webview\.md">[^<]*<\/a>,\s+(?:"|&quot;|“)([^"&”]+)(?:"|&quot;|”)/g, (_, name) => {
      const target = designs[name.replace(/\s+/g, ' ')] ?? fail(`a reference to "${name}" of docs/design-webview.md, which website/src/lib/koapp.ts does not know`);
      return `<a href="${url(target)}">Webview SDK</a>`;
    })
    .replace(/href="((?:\.\.\/)*)([^"#:]+\.md)"/g, (_, up, path) => `href="${new URL(up + path, `${source}/`)}"`);
  if (/design-webview\.md/.test(html)) fail('a reference to docs/design-webview.md in a form that website/src/lib/koapp.ts does not know');
  return { html, headings };
}
