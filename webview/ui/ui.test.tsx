import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, relative } from 'node:path';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Popup } from './popup.tsx';

const ui = process.cwd();
const { build } = createRequire(resolve(ui, 'package.json'))('esbuild');
const sources = readdirSync(ui);
const components = sources.filter(name => name.endsWith('.tsx') && !name.endsWith('.test.tsx') && !name.startsWith('catalogue'));
const options = { absWorkingDir: ui, bundle: true, write: false, metafile: true, format: 'esm', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' } };

test('Popup markup preserves its dialog and row states', () => {
  for (const marked of [false, true]) {
    const markup = renderToStaticMarkup(<Popup anchor={{ left: 80, top: 180, bottom: 202 }} label="Actions" onClose={() => {}}><button type="button" className="ko-row" role="option" aria-selected={marked}>Open</button></Popup>);
    assert.match(markup, /class="ko-popup"/);
    assert.match(markup, /role="dialog" aria-label="Actions"/);
    assert.match(markup, new RegExp('aria-selected="' + marked + '"'));
    assert.match(markup, /visibility:hidden/);
  }
});

test('Popup above uses CSS placement without inline geometry', () => {
  const markup = renderToStaticMarkup(<Popup anchor="above" label="Details" onClose={() => {}}>Work</Popup>);
  assert.match(markup, /class="ko-popup ko-popup-above" role="dialog" aria-label="Details"/);
  assert.doesNotMatch(markup, /style=/);
});

test('each component has one export and bundles only its import graph', async () => {
  for (const name of components) {
    const result = await build({ ...options, entryPoints: [name] });
    assert.equal(result.metafile.outputs[Object.keys(result.metafile.outputs)[0]].exports.length, 1, name);
    const reachable = new Set<string>();
    const visit = (path: string) => {
      if (reachable.has(path)) return;
      reachable.add(path);
      for (const edge of result.metafile.inputs[path]?.imports ?? []) if (!edge.external) visit(edge.path);
    };
    visit(name);
    for (const input of Object.keys(result.metafile.inputs)) {
      if (!input.includes('node_modules')) assert.ok(reachable.has(input), name + ' pulls in ' + input);
    }
    assert.ok(!Object.keys(result.metafile.inputs).some(path => path.includes('preact') || path.endsWith('.css')));
  }
  assert.equal(JSON.parse(readFileSync(resolve(ui, 'package.json'), 'utf8')).sideEffects, false);
  assert.ok(!sources.some(name => /^index\./.test(name)));
});

const colourLiteral = new RegExp(String.raw`#[\da-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|device-cmyk)\s*\((?!from var\(--[\w-]+\) l c calc\(h \+ \d+\)\))|(?<![\w-])(?:` + 'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'.split(' ').join('|') + String.raw`)(?![\w-])`, 'i');

test('the colour rule rejects literals and permits theme-derived colours', () => {
  for (const value of ['red', 'WHITE', 'rebeccapurple', 'darkslategrey', '#abc', '#10203040', 'rgb(1 2 3)', 'rgba(0,0,0,.5)', 'hsl(0 10% 20%)', 'hsla(0,10%,20%,.5)', 'hwb(30 0% 0%)', 'lab(50 0 0)', 'lch(50 10 30)', 'oklab(.5 0 0)', 'oklch(.5 .2 30)', 'oklch(from red l c h)', 'oklch(from #abc l c h)', 'oklch(from var(--accent) .5 .2 30)', 'oklch(from var(--accent) l c 30)', 'rgb(from var(--accent) r g b)', 'color(display-p3 1 0 0)', 'device-cmyk(0 1 1 0)', 'color-mix(in srgb, red, var(--ko-bg))', 'var(--tone, white)']) assert.match(value, colourLiteral, value);
  for (const value of ['transparent', 'currentColor', 'inherit', 'var(--ko-bg)', 'var(--red)', 'var(--tone, currentColor)', 'color-mix(in srgb, var(--ko-fg) 65%, var(--ko-bg))', 'oklch(from var(--accent) l c calc(h + 50))']) assert.doesNotMatch(value, colourLiteral, value);
});

test('all component and catalogue sources keep the source rules', () => {
  for (const name of sources.filter(name => /\.(tsx|css)$/.test(name) && !name.endsWith('.test.tsx'))) {
    const source = readFileSync(resolve(ui, name), 'utf8');
    assert.doesNotMatch(source, /\b(?:document|window)\b/, name);
    if (name.endsWith('.tsx')) assert.doesNotMatch(source, /import\s*['"]/, name);
    assert.doesNotMatch(name === 'tokens.css' ? source.replace('--on-accent: #fff;', '') : source, colourLiteral, name);
    const scaled = source.replace(/@container \(width (?:<|>=) calc\(\d+em \/ 13\)\)/g, '')
      .replace(/(\.ko-topic-chevron::before\s*\{[^}]*)transform-origin: [\d.]+em [\d.]+em;/, '$1');
    assert.doesNotMatch(scaled, /\b[\d.]+(?:em|rem)\b/, name);
    for (const size of source.replace(/(\.ko-dot\s*\{[^}]*)width: 6px;\s*height: 6px;/, '$1').matchAll(/([\d.]+)px\b/g)) assert.ok(size[1] === '1' || size[1] === '2', name + ': ' + size[0]);
    if (name.endsWith('.css')) for (const match of source.replace(/"[^"]*"|'[^']*'/g, '').matchAll(/\.([a-z][\w-]*)/g)) assert.ok(match[1].startsWith('ko-') || match[1].startsWith('cm-'), name + ': ' + match[1]);
    else for (const match of source.matchAll(/className=["']([^"']+)["']/g)) for (const cls of match[1].split(/\s+/)) assert.ok(cls.startsWith('ko-'), name + ': ' + cls);
  }
});

test('catalogue reports minified React and library bytes', async () => {
  const result = await build({ ...options, entryPoints: ['catalogue.tsx'], minify: true });
  let react = 0, library = 0;
  for (const output of Object.values(result.metafile.outputs) as { inputs: Record<string, { bytesInOutput: number }> }[]) {
    for (const [path, input] of Object.entries(output.inputs)) {
      if (/node_modules\/(react|react-dom|scheduler)\//.test(path)) react += input.bytesInOutput;
      else if (!path.includes('node_modules')) library += input.bytesInOutput;
    }
  }
  console.log('SIZE catalogue minified React=' + react + ' UI=' + library);
});

test('the React probe resolves subpaths to one copy and reports both bundle modes', async () => {
  for (const minify of [true, false]) {
    const result = await build({ ...options, stdin: { contents: "import { createRoot } from 'react-dom/client'; import { jsx } from 'react/jsx-runtime'; createRoot(globalThis.probe).render(jsx('div',{}));", resolveDir: resolve(ui, '../../koa') }, minify, alias: { react: resolve(ui, 'node_modules/react'), 'react-dom': resolve(ui, 'node_modules/react-dom') } });
    const inputs = Object.keys(result.metafile.inputs);
    assert.ok(inputs.some(path => path.endsWith('react/jsx-runtime.js')));
    assert.ok(inputs.some(path => path.endsWith('react-dom/client.js')));
    for (const path of inputs.filter(path => /node_modules\/(react|react-dom)\//.test(path))) assert.ok(!relative(ui, resolve(ui, path)).startsWith('..'));
    console.log('SIZE React probe ' + (minify ? 'minified' : 'koa-unminified') + '=' + result.outputFiles[0].contents.length);
  }
});
