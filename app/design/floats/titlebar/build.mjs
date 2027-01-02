// Floats as titled system windows: the title bar, the Dock button and its drag. Static HTML to measured numbers
// (macOS 27.0.1: titled window bar 32pt, buttons 14pt at x 9/32/55, 9pt from the top, title 13pt semibold at x 82;
// utility panel bar 24pt, buttons 10pt at x 8/25/42, title 11pt regular, centred).
import { writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
const out = process.env.OUT ?? '/tmp/kido-design-mockups/float-titlebar', KIDO = process.env.KIDO ?? process.env.HOME + '/Workspace/kido';
mkdirSync(out, { recursive: true });
for (const t of ['light', 'dark']) copyFileSync(`${KIDO}/koa/visual/__Snapshots__/Spoken.narrow-topic-${t}.png`, `${out}/page-${t}.png`);
const svg = (w, h, body, sw = 1.3) => `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
// pip.enter at 15pt regular, as the toolbar's Dock button: 19 by 15.5.
const dockGlyph = svg(19, 15.5, '<path d="M16.35 6V3.25a2.6 2.6 0 0 0-2.6-2.6H3.25a2.6 2.6 0 0 0-2.6 2.6v6.5a2.6 2.6 0 0 0 2.6 2.6H7.6"/><rect x="9.4" y="7.8" width="9.6" height="7.7" rx="2.1" fill="currentColor" stroke="none"/><path d="M3.300 3.400 6.600 6.100"/><path d="M7.300 3.700V6.600h-3"/>');
const plus = svg(14, 14, '<path d="M7 1.500v11M1.500 7h11"/>'), toggle = svg(18, 14, '<rect x=".65" y=".65" width="16.700" height="12.700" rx="3"/><path d="M6.200 1v12"/>');
const term = `<span class="dim">pi · kido</span>\n\n› Refine pane focus.\nKeep the native chrome.\n\n<span class="cmd">$ git status --short</span>\n› <i class="cur"></i>`;
const vim = `<span class="dim">  1 </span>Also check the floating sidebar:\n<span class="dim">  2 </span>a drag that enters the card\n<span class="dim">  3 </span>from the terminal.\n<span class="dim">  4 </span><i class="cur"></i>\n<span class="dim">~\n~\n~</span>`;
const shell = `<span class="cmd">$ make e2e E2E=client_resume</span>\nrunning 14 tests\ntest client_resume ... ok\n› ▯`;
const float = ({ w = 380, h = 230, bar = 32, title = 'nvim draft.md', pos = 'left', key = true, runtime, kind = 'term', dock = '', body = vim, style = '', cls = '' } = {}) => {
  const util = bar === 24;
  const lights = `<span class="lights ${util ? 'sm' : ''}"><i class="r"></i><i class="y"></i><i class="g"></i></span>`;
  const rt = runtime ? `<span class="rt"><i></i>${runtime}</span>` : '';
  const content = kind === 'page' ? '<div class="page"></div>' : `<div class="grid">${body}</div>`;
  return `<div class="float ${key ? 'key' : 'notkey'} ${util ? 'util' : ''} ${cls}" style="width:${w}px;height:${h}px;${style}"><div class="tb pos-${pos}" style="height:${bar}px">${lights}<span class="ttl"><b>${title}</b>${rt}</span><button class="dock ${dock}" title="Dock Pane">${dockGlyph}</button></div>${content}${key ? '' : '<i class="veil"></i>'}</div>`;
};
const fig = (theme, html, cap, pad = 28) => `<figure><figcaption>${cap} · ${theme}</figcaption><div class="${theme} desk" style="padding:${pad}px">${html}</div></figure>`;
const pair = (html, cap, pad) => fig('light', html, cap, pad) + fig('dark', html, cap, pad);
const row = (...items) => `<div class="sheet-row">${items.join('')}</div>`;
// The main window for the drag states.
const srow = (n, name, { sel, mark, out, dim, gap } = {}) => `<div class="pn ${sel ? 'sel' : ''} ${out ? 'out' : ''} ${dim ? 'dimrow' : ''} ${gap ? 'gap' : ''}">${n ? `<span class="n">${n}</span>` : ''}<span class="t">${name}</span>${mark ? '<i class="m"></i>' : ''}</div>`;
const chip = (x, y) => `<span class="chip" style="left:${x}px;top:${y}px">nvim draft.md</span><i class="hand" style="left:${x - 14}px;top:${y - 4}px"></i>`;
const main = ({ state, opt }) => {
  const spring = state === 'spring', tail = state === 'tail';
  const rows = srow(1, '@ko', { sel: 1, mark: 1 }) + srow('', 'zsh') + srow(2, '@review', { gap: 1, mark: 1, out: spring }) + srow('', 'make verify', { mark: 1, out: spring }) + srow(3, 'npm run dev', { gap: 1 });
  const tailRow = `<div class="tail ${tail ? 'hot' : ''}"><span class="pl">${plus}</span>New Window</div>`;
  const bars = state === 'edge' ? '<i class="ins" style="left:50%;top:0;bottom:0;width:4px;margin-left:-2px"></i>' : state === 'below' ? '<i class="ins" style="left:50%;right:0;top:50%;height:4px;margin-top:-2px"></i>' : state === 'win' ? '<i class="half"></i>' : '';
  const where = { edge: [470, 150], below: [610, 214], win: [800, 170], spring: [150, 168], tail: [120, 300] }[state];
  const over = spring || tail;
  const fl = opt ? float({ w: 300, h: 170, style: `position:absolute;left:${where[0] - 150}px;top:${where[1] - 16}px`, cls: over ? 'hidden' : '' })
    : float({ w: 300, h: 170, style: 'position:absolute;left:520px;top:236px', cls: 'src' + (tail ? ' hidden' : ''), dock: 'down' });
  const mark = opt && !over ? `<i class="hand" style="left:${where[0] - 5}px;top:${where[1] - 5}px"></i>` : chip(...where);
  return `<div class="stage" style="width:900px;height:430px"><div class="win"><div class="ks"><div class="strip"><span class="lights"><i class="r"></i><i class="y"></i><i class="g"></i></span>kido<span class="chev">⌄</span><span class="grow"></span><span class="ic">${plus}</span><span class="ic">${toggle}</span></div>${rows}${tailRow}<div class="flt">current session</div></div>
    <div class="panes"><div class="pane focus">${term}</div><div class="pane">${shell}</div>${bars}</div></div>${fl}${mark}</div>`;
};
const css = `
html{background:#8a8a8a}body{margin:0;padding:16px 20px 60px;min-width:1900px;font:13px/18px -apple-system,sans-serif}
.sheet-h{font:600 17px/24px -apple-system,sans-serif;color:#fff;margin:0}.sheet-s{font:600 15px/20px -apple-system,sans-serif;color:#fff;margin:30px 0 6px}
.sheet-p{max-width:1050px;color:#eee;margin:0 0 10px}.sheet-row{display:flex;flex-wrap:wrap;gap:14px;margin-bottom:14px;align-items:flex-start}
figure{margin:0}figcaption{font:600 12px/18px -apple-system,sans-serif;color:#fff;margin-bottom:4px}
.light{--bg:#FFF9EC;--fg:#424242;--ok:#008550;--accent:#014ca6;--k-sel:#E1E4E4;--k-bar:#1E4BA0;--k-line:#DCD8CE;--desk:#c9c4b8;--off-light:#cfcdc8;--shadow:0 0 0 .5px rgba(0,0,0,.22),0 18px 40px rgba(0,0,0,.28),0 4px 10px rgba(0,0,0,.12);--rt:#8e3a9d}
.dark{--bg:#171717;--fg:#C9C9C9;--ok:#05ab69;--accent:#2466b5;--k-sel:#1A2029;--k-bar:#3765AF;--k-line:#373737;--desk:#3a3a3c;--off-light:#4b4b4b;--shadow:0 0 0 .5px rgba(255,255,255,.22),0 0 0 1px rgba(0,0,0,.6),0 18px 40px rgba(0,0,0,.6);--rt:#b565c4}
.desk,.stage{--sec:color-mix(in srgb,var(--fg) 62%,var(--bg));--faint:color-mix(in srgb,var(--fg) 42%,var(--bg));--off:color-mix(in srgb,var(--fg) 3%,var(--bg));color:var(--fg)}
.desk{display:flex;gap:28px;align-items:flex-start;background:var(--desk)}
.float{position:relative;display:flex;flex-direction:column;overflow:hidden;border-radius:16px;background:var(--bg);box-shadow:var(--shadow);color:var(--fg)}
.float.util{border-radius:12px}
.tb{position:relative;display:flex;flex:none;align-items:center}
.lights{display:flex;flex:none;gap:9px;margin-left:9px}.lights i{width:14px;height:14px;border-radius:50%;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.16)}
.lights.sm{gap:7px;margin-left:8px}.lights.sm i{width:10px;height:10px}
.lights .r{background:#FF5F57}.lights .y{background:#FEBC2E}.lights .g{background:#28C840}
.notkey .lights i,.win .lights i{background:var(--off-light)}
.ttl{display:flex;flex:1;align-items:baseline;gap:8px;min-width:0;margin-left:13px;white-space:nowrap;overflow:hidden}
.ttl b{min-width:0;overflow:hidden;text-overflow:ellipsis;font:600 13px/16px -apple-system,sans-serif}
.util .ttl b{font:400 11px/14px -apple-system,sans-serif}.util .ttl{margin-left:9px}
.pos-center .ttl{position:absolute;left:78px;right:78px;margin:0;justify-content:center}.util.float .pos-center .ttl{left:60px;right:60px}
.notkey .ttl b{color:var(--faint)}
.rt{display:flex;flex:none;align-items:center;gap:4px;color:var(--sec);font:11px/16px -apple-system,sans-serif}.rt i{width:6px;height:6px;border-radius:50%;background:var(--rt)}
.dock{display:grid;flex:none;place-items:center;width:28px;height:22px;margin:0 6px 0 auto;padding:0;border:0;border-radius:6px;background:none;color:var(--sec)}
.util .dock{width:24px;height:18px;margin-right:4px}.util .dock svg{width:15px;height:12.200px}
.dock.hover{background:color-mix(in srgb,var(--fg) 8%,transparent);color:var(--fg)}.dock.down{background:color-mix(in srgb,var(--fg) 14%,transparent);color:var(--fg)}.dock.off{opacity:.35}
.notkey .dock{color:var(--faint)}
.grid{flex:1;padding:8px 4px;overflow:hidden;font:12px/17px "SF Mono",Menlo,monospace;white-space:pre}
.cmd{color:var(--accent)}.dim{color:var(--sec)}.cur{display:inline-block;width:7px;height:15px;vertical-align:-3px;background:var(--fg)}
.notkey .cur{background:none;box-shadow:inset 0 0 0 1px var(--fg)}
.page{flex:1;background:var(--bg) url(page-light.png) 0 0/400px auto no-repeat}.dark .page{background-image:url(page-dark.png)}
.veil{position:absolute;inset:0;background:color-mix(in srgb,var(--bg) 45%,transparent);pointer-events:none}
.float.src::after{content:'';position:absolute;inset:0;background:color-mix(in srgb,var(--bg) 50%,transparent)}.dark .float.src::after{background:color-mix(in srgb,var(--bg) 65%,transparent)}.float.hidden{visibility:hidden}.stage .float{z-index:3;isolation:isolate}
.big{display:flex;align-items:center;gap:24px;padding:14px 20px;background:var(--bg)}.big .tb{zoom:3;width:150px;border-radius:0}
.stage{position:relative}.win{display:flex;height:100%;overflow:hidden;border-radius:16px;background:var(--bg);box-shadow:var(--shadow)}
.ks{position:relative;box-sizing:border-box;display:flex;flex-direction:column;flex:none;width:256px;border-right:1px solid var(--k-line);font:14px/19px -apple-system,sans-serif}
.strip{display:flex;align-items:center;height:38px;flex:none;padding-right:6px;font:600 14px/38px -apple-system,sans-serif}.strip .lights{margin:0 14px 0 12px;gap:8px}.strip .lights i{width:12px;height:12px}
.strip .chev{margin-left:6px;color:var(--sec);font:400 10px/38px "SF Mono",monospace}.grow{flex:1}.ic{display:grid;place-items:center;width:26px;height:26px;color:var(--sec)}
.pn{position:relative;display:flex;align-items:center;padding:2px 22px 2px 32px;white-space:nowrap}.pn.gap{margin-top:8px}.pn .t{line-height:19px}
.pn .n{position:absolute;left:12px;width:14px;text-align:right;color:var(--faint);font:10px/19px "SF Mono",monospace}.pn .m{position:absolute;top:8.500px;right:8px;width:6px;height:6px;border-radius:50%;background:var(--ok)}
.pn.sel{background:var(--k-sel);box-shadow:inset 3px 0 var(--k-bar)}
.pn.out{background:color-mix(in srgb,var(--accent) 8%,var(--bg));box-shadow:inset 1px 0 var(--accent),inset -1px 0 var(--accent)}.pn.out.gap{box-shadow:inset 1px 0 var(--accent),inset -1px 0 var(--accent),inset 0 1px var(--accent)}.pn.out+.tail{box-shadow:inset 0 1px var(--accent)}
.tail{position:relative;flex:1;padding:8px 0 0 32px;color:var(--accent);font:11px/15px -apple-system,sans-serif}.tail .pl{position:absolute;left:12px;top:8px}.tail .pl svg{width:11px;height:11px;display:block;margin-top:2px}
.tail.hot{background:color-mix(in srgb,var(--accent) 8%,var(--bg));box-shadow:inset 0 0 0 1px var(--accent)}
.flt{height:30px;padding-left:32px;border-top:1px solid var(--k-line);color:var(--sec);font-size:11px;line-height:30px;flex:none}
.panes{position:relative;display:grid;flex:1;grid-template-columns:1fr 1fr;gap:1px;background:var(--k-line)}
.pane{padding:7px 8px;background:var(--off);font:12px/17px "SF Mono",Menlo,monospace;white-space:pre;overflow:hidden}.pane.focus{background:var(--bg);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent) 50%,transparent)}
.ins{position:absolute;background:var(--accent);border-radius:2px}.half{position:absolute;top:0;bottom:0;right:0;width:50%;background:color-mix(in srgb,var(--accent) 18%,transparent)}
.chip{position:absolute;z-index:5;height:22px;padding:0 8px;border-radius:6px;background:var(--bg);box-shadow:0 0 0 .5px color-mix(in srgb,var(--fg) 30%,transparent),0 4px 12px rgba(0,0,0,.25);font:500 11px/22px -apple-system,sans-serif;white-space:nowrap}
.hand{position:absolute;z-index:6;width:10px;height:10px;border-radius:50%;background:var(--fg);box-shadow:0 0 0 1.500px var(--bg)}`;
const big = (theme, state, label) => `<div class="${theme} desk" style="padding:0"><div class="big"><div class="tb" style="height:32px;justify-content:flex-end"><button class="dock ${state}">${dockGlyph}</button></div></div></div>`;
writeFileSync(out + '/index.html', `<!doctype html><meta charset="utf-8"><title>Floats as system windows: the title bar and the Dock button</title><style>${css}</style>
<h1 class="sheet-h">Floats as system windows: the title bar and the Dock button</h1>
<p class="sheet-p">Static drawings to numbers measured on macOS 27.0.1: a titled window has a 32pt bar, 14pt buttons at x 9, 32, 55 and a 13pt semibold title at x 82. A utility panel has a 24pt bar, 10pt buttons and an 11pt centred title. The shadow and the corners are an approximation of the system's. The page is a capture of koa.</p>
<h2 class="sheet-s">1　The height: the system's bar (32pt, recommended) against the utility panel's (24pt)</h2>
<p class="sheet-p">Left: 32pt, the normal window. Right: 24pt, the only shorter bar that the system gives; it is a panel with small buttons and a small title. The bar has the theme's paper and no line under it.</p>
${row(pair(float() + float({ bar: 24, pos: 'center' }), 'A terminal float (the editor of koa): 32 and 24'))}
${row(pair(float({ kind: 'page', title: '@koa reference', h: 300, w: 400 }) + float({ kind: 'page', title: '@koa reference', bar: 24, pos: 'center', h: 300, w: 400 }), 'A page float: 32 and 24'))}
<h2 class="sheet-s">2　Where the title stands: after the buttons (the system's place, recommended) against centred</h2>
${row(pair(float() + float({ pos: 'center' }), 'Left, centred'))}
<h2 class="sheet-s">3　States of the bar</h2>
${row(pair(float({ key: false }) + float({ kind: 'page', title: '@koa reference', key: false, w: 400 }), 'Not key: grey buttons, faint title; the content keeps today\'s wash and hollow cursor'))}
${row(pair(float({ runtime: 'buildbox', title: 'make verify', body: shell }) + float({ runtime: 'buildbox', title: 'make verify with a long title that is cut', body: shell, w: 300 }), 'In a runtime: the sidebar\'s mark (circle and name) after the title; the title is cut first'))}
${row(pair(float({ w: 150, h: 120 }) + float({ w: 124, h: 120 }) + float({ w: 124, h: 120, bar: 24, pos: 'center' }), 'Very narrow: 150pt, the least width 124pt (32), and 24', 24))}
<h2 class="sheet-s">4　The Dock button</h2>
<p class="sheet-p">The toolbar's Dock glyph (pip.enter, 15pt regular) in a 28 by 22pt box with 6pt corners, 6pt before the right edge. A click docks. Below: three times enlarged.</p>
${row(...['light', 'dark'].flatMap(theme => [['', 'Normal'], ['hover', 'Pointer over it'], ['down', 'Pressed, and during its drag'], ['off', 'It cannot dock']].map(([state, label]) => `<figure><figcaption>${label} · ${theme}</figcaption>${big(theme, state)}</figure>`)))}
${row(pair(float({ dock: 'hover' }) + float({ dock: 'off' }), 'In the bar: pointer over it; it cannot dock'))}
<h2 class="sheet-s">5　The drag of the Dock button</h2>
<p class="sheet-p">The drag starts after 4pt. The float stays where it is and is dimmed, as the source of each pane drag. The chip with the pane's name follows the pointer. The targets are those of the pane drag (pane-drag/NOTES.md). A release on no target, or Escape, ends the drag and the float is as before.</p>
${row(pair(main({ state: 'edge' }), 'Over a pane\'s edge in the main window: the 4pt bar', 24))}
${row(pair(main({ state: 'below' }), 'Over the bottom edge of a pane', 24))}
${row(pair(main({ state: 'win' }), 'At the window\'s edge: the tint on that half', 24))}
${row(pair(main({ state: 'spring' }), 'Over the rows of another window: the outline; after 600 ms that window shows', 24))}
${row(pair(main({ state: 'tail' }), 'Over the space after the last window: New Window; the float is hidden', 24))}
<h2 class="sheet-s">6　Option held during a drag of the title bar</h2>
<p class="sheet-p">The float moves with the pointer at full strength, as in each move. While Option is held, the target under the pointer shows its mark, and a release docks there. The targets are those of section 5. Over the sidebar the float is hidden and the chip shows, so that the rows stay in view. With Option released the marks go and the drag is a plain move.</p>
${row(pair(main({ state: 'edge', opt: 1 }), 'Option, over a pane\'s edge: the float at the pointer, the 4pt bar', 24))}
${row(pair(main({ state: 'win', opt: 1 }), 'Option, at the window\'s edge: the tint on that half', 24))}
${row(pair(main({ state: 'spring', opt: 1 }), 'Option, over the rows of another window: the float is hidden, the chip shows', 24))}`);
console.log(out + '/index.html');
