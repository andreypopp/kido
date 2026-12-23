// Floats with no top strip: fixed pictures, no behaviour. The koa and kodiff pages are captures (img/); the float's chrome is drawn to the app's numbers.
const ICON = {
  grip: '<path d="M3 5h10M3 8h10M3 11h10"/>',
  dock: '<rect x="2" y="3.2" width="12" height="9.6" rx="2"/><rect x="8" y="8" width="4.4" height="3.2" rx=".8" fill="currentColor" stroke="none"/>',
  close: '<path d="M4.4 4.4l7.2 7.2M11.6 4.4l-7.2 7.2"/>',
};
const HAND = '<svg class="cur-h" viewBox="0 0 20 22"><path d="M6 11V4.5a1.5 1.5 0 0 1 3 0V3.5a1.5 1.5 0 0 1 3 0v1a1.5 1.5 0 0 1 3 0V6a1.5 1.5 0 0 1 3 0v8c0 4-2.5 7-7 7-3.5 0-5-1.5-6.5-4.5L2 12.5c-.8-1.6 1-2.8 2.2-1.6z" fill="#fff" stroke="#000" stroke-width="1.2" stroke-linejoin="round"/></svg>';
const ARROW = '<svg class="cur-a" viewBox="0 0 20 22"><path d="M3 2v15l4-3.6 2.6 6 2.4-1-2.6-6H15z" fill="#000" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/></svg>';
const at = (svg, x, y) => svg.replace('<svg ', `<svg style="left:${x}px;top:${y}px" `);
const TERM = `<span class="d">~/Workspace/kido</span> $ make checks
lint        <span class="g">ok</span>
schemas     <span class="g">ok</span>
test        <span class="g">ok</span>  412 passed
e2e         running  38 / 64
            <span class="d">sessions::rename_keeps_the_layout</span>
            <span class="d">floats::dock_beside_the_parent</span>
            <span class="d">floats::move_commits_on_the_drop</span>


<span class="d">~/Workspace/kido</span> $ <span class="cur"> </span>
`;
const T = { w: 376, grid: 204 }, K = { w: 680, page: 390 };
const term = top => `<pre class="term" style="top:${top}px">${TERM}</pre>`;
const koa = (th, top) => `<div class="koa" style="top:${top}px"><i class="top" style="background-image:url(img/koa-${th}.png)"></i><i class="bot" style="background-image:url(img/koa-${th}.png)"></i></div>`;
const pill = y => `<i class="pill" style="top:${y}px"></i>`;
const mark = '<svg class="mark" viewBox="0 0 12 12"><path d="M12 4L4 12M12 8L8 12"/></svg>';
const btn = (name, hot) => `<span class="b ${hot ? 'hot' : ''}"><svg viewBox="0 0 16 16">${ICON[name]}</svg></span>`;
const toolbar = (top, grip, hot) => `<div class="caps tb" style="top:${top}px">${grip ? btn('grip', hot === 'grip') : ''}${btn('dock')}<i class="sep"></i>${btn('close')}</div>`;
const find = top => `<div class="caps find" style="top:${top}px">Find in Terminal</div>`;
const paused = top => `<div class="caps paused" style="top:${top}px"><svg viewBox="0 0 16 16" width="14" height="14"><rect x="4.4" y="3.6" width="2.6" height="8.8" rx="1" fill="currentColor"/><rect x="9" y="3.6" width="2.6" height="8.8" rx="1" fill="currentColor"/></svg>Paused by @ko<i class="sp"></i><span class="res">Resume</span></div>`;
const float = (w, h, body, over = '', edge = '') => `<div class="fl" style="width:${w}px;height:${h}px"><div class="in">${body}</div><i class="edge ${edge}"></i>${over}</div>`;
function cell(th, fl, cap) {
  const c = document.createElement('div'); c.className = 'cell';
  c.innerHTML = `<div class="desk ${th}">${fl}</div><div class="cap">${cap}</div>`; return c;
}
const real = (src, w, cap) => { const c = document.createElement('div'); c.className = 'cell'; c.innerHTML = `<img class="real" src="${src}" width="${w}"><div class="cap">${cap}</div>`; return c; };

// Today: 22 pt of paper over the grid or the page; the band (22 in + 6 out) moves the float.
const todayT = (hover) => float(T.w, 22 + T.grid + 8, term(22), hover ? pill(9) + mark + at(HAND, T.w / 2 + 30, 6) : '');
const todayK = (th, hover) => float(K.w, 22 + K.page, koa(th, 22), hover ? pill(9) + mark + at(HAND, K.w / 2 + 30, 6) : '', 'fault');
// No strip: the grid has its normal 8 pt margin on every side; a page starts at the edge.
const newT = (over = '', stripe = 0) => float(T.w, 8 + T.grid + 8, (stripe ? '<i class="stripe" style="top:0"></i>' : '') + term(8), over);
const newK = (th, over = '', body = '', stripe = 0) => float(K.w, K.page + 8, (stripe ? '<i class="stripe" style="top:0"></i>' : '') + koa(th, stripe) + body, over);
const kodiff = th => float(440, 300, `<img class="kd" src="img/kodiff-${th}.png">`);

function zones() {
  const w = T.w, h = 8 + T.grid + 8, z = (c, x, y, ww, hh) => `<i class="zone ${c}" style="left:${x}px;top:${y}px;width:${ww}px;height:${hh}px"></i>`;
  return float(w, h, term(8), z('rs', 6, -4, w - 12, 8) + z('rs', -6, -6, 12, 12) + z('rs', w - 6, -6, 12, 12) + z('rs', -6, h - 6, 12, 12) + z('rs', w - 12, h - 12, 20, 20)
    + z('rs', -4, 6, 8, h - 12) + z('rs', w - 4, 6, 8, h - 18) + z('rs', 6, h - 4, w - 18, 8));
}
