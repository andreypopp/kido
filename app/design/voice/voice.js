// Voice chat surface: the scenes of the three directions. No behaviour; the states are fixed pictures.
const G = {
  mic: '<rect class="f" x="5.6" y="1.6" width="4.8" height="8" rx="2.4"/><path d="M3.4 7.6a4.6 4.6 0 0 0 9.2 0M8 12.2v2.2M5.6 14.4h4.8"/>',
  micSlash: '<rect class="f" x="5.6" y="1.6" width="4.8" height="8" rx="2.4"/><path d="M3.4 7.6a4.6 4.6 0 0 0 9.2 0M8 12.2v2.2M5.6 14.4h4.8"/><path d="M2.4 1.8l11.2 12.4" stroke-width="1.6"/>',
  spk: '<path class="f" d="M2 6h2.6L8 3v10L4.6 10H2z"/><path d="M10.4 6a2.8 2.8 0 0 1 0 4M12 4.2a5.2 5.2 0 0 1 0 7.6"/>',
  spkSlash: '<path class="f" d="M2 6h2.6L8 3v10L4.6 10H2z"/><path d="M10.4 6a2.8 2.8 0 0 1 0 4M12 4.2a5.2 5.2 0 0 1 0 7.6"/><path d="M2.4 1.8l11.2 12.4" stroke-width="1.6"/>',
  stop: '<rect class="f" x="3.6" y="3.6" width="8.8" height="8.8" rx="2"/>',
  down: '<path d="M4.4 6.4L8 10l3.6-3.6"/>',
  up: '<path d="M4.4 9.6L8 6l3.6 3.6"/>',
  pause: '<rect class="f" x="4.4" y="3.6" width="2.6" height="8.8" rx="1"/><rect class="f" x="9" y="3.6" width="2.6" height="8.8" rx="1"/>',
};
const svg = name => `<svg class="g" viewBox="0 0 16 16">${G[name]}</svg>`;
const bars = hs => `<span class="bars">${hs.map(h => `<b style="height:${h}px"></b>`).join('')}</span>`;
const LEVEL = { idle: [2, 3, 2, 2], speak: [6, 12, 9, 4], none: [2, 2, 2, 2] };
// The states. you: idle | speak | muted | off.  voice: idle | speak | off.  word: the state in a word, when the chat is not live.
const STATES = {
  listening: { name: 'Listening', you: 'idle', voice: 'idle' },
  voice: { name: 'The voice speaks, with a long caption', you: 'idle', voice: 'speak', open: true },
  muted: { name: 'Muted', you: 'muted', voice: 'idle' },
  requests: { name: 'Three running requests', you: 'idle', voice: 'idle', requests: 3, open: true },
  lost: { name: 'Connection lost', you: 'off', voice: 'off', word: 'Reconnecting' },
  away: { name: 'Another app is in front', you: 'speak', voice: 'idle', away: true },
};
const TARGET = { agent: '@koa reference', topic: 'Release checks' };
const COST = '12:34';
const CAPTION = {
  long: '…reads the submodule as dirty on Linux, because the check compares the index with the work tree before the tag exists. koa runs all the checks again now, without the slow ones.',
  short: 'I ask koa to run them.',
  you: 'Run the release checks again, and tell me which of them is slow on Linux.',
  voice: '…the tree check reads the submodule as dirty on Linux. koa runs all the checks again now, without the slow ones.',
};
const REQUESTS = [
  ['@koa reference · Release checks', 'Run all of them now.'],
  ['@Worker · Sidebar test', 'Look at the failing sidebar test, find out which of the last commits broke it, and fix it without a change of the snapshots.'],
  ['claude-code · fix parser', 'Run the parser tests again.'],
];

// A meter is also the control of its side: the microphone's meter mutes, the voice's meter silences.
function meters(s) {
  if (s.word) return `<span class="st word">${s.word === 'Paused' || s.word === 'Held' ? svg('pause') : '<i class="spin"></i>'}${s.word}</span>`;
  const you = `<span class="mt you ${s.you === 'muted' ? 'muted' : ''}"><span class="gs">${svg(s.you === 'muted' ? 'micSlash' : 'mic')}</span>${bars(LEVEL[s.you === 'speak' ? 'speak' : s.you === 'muted' ? 'none' : 'idle'])}</span>`;
  const voice = `<span class="mt voice ${s.voice === 'speak' ? 'on' : s.voice === 'silenced' ? 'sil' : 'off'}"><span class="gs">${svg(s.voice === 'silenced' ? 'spkSlash' : 'spk')}</span>${bars(LEVEL[s.voice === 'speak' ? 'speak' : 'none'])}</span>`;
  return `<span class="st">${you}${voice}</span>`;
}
const SIDE = 293, W = 1373, MID = SIDE + 540, AW = 480, CW = 368;
const target = s => s.problem ? `<span class="tg err"><span class="tt">${s.problem}</span></span>` : s.target === null ? '<span class="tg none"><span class="tt">No pane in focus</span></span>'
  : `<span class="tg"><span class="tt">${s.solo ? `<span class="tp">${s.solo}</span>` : `<span class="ag">${s.pane || TARGET.agent}</span>${s.pane ? '' : ` <span class="tp">${TARGET.topic}</span>`}`}</span>${s.note ? `<span class="nt">· ${s.note}</span>` : ''}</span>`;
const details = s => `<span class="ib ${s.open ? 'on' : ''}">${s.requests ? `<span class="n">${s.requests}</span>` : svg(s.open ? 'up' : 'down')}</span>`;
// The bar: meters, the target (only where the place does not say it), the time, details, Stop.
function bar(s, withTarget, cls = '') {
  const text = withTarget ? target(s) : s.problem ? `<span class="tg err"><span class="tt">${s.problem}</span></span>` : s.note ? `<span class="tg none"><span class="tt">${s.note}</span></span>` : '<span style="flex:1"></span>';
  return `<div class="c ${cls}" style="width:${withTarget || s.problem ? AW : s.note ? 342 : 224}px">${meters(s)}${text}<span class="cost">${COST}</span>${details(s)}<span class="sp"></span><span class="ib">${svg('stop')}</span></div>`;
}
function card(s, o = {}) {
  const rq = REQUESTS.slice(0, s.requests || 0);
  return `<div class="card">${o.head ? `<div class="hd">${meters(s)}${target(s)}</div>` : ''}
    <div class="cp"><span class="who">You</span><span class="tx">${CAPTION.you}</span></div>
    <div class="cp"><span class="who">Voice</span><span class="tx">${CAPTION.voice}</span></div>
    <hr>${rq.length ? '' : '<div class="none">No request runs.</div>'}
    ${rq.map(([a, t]) => `<div class="rq"><div class="a">${a}<span class="x">Stop listening</span></div><div class="t">${t}</div></div>`).join('')}
    ${o.buttons ? `<div class="bt"><span>${s.you === 'muted' ? 'Unmute' : 'Mute'}<kbd>⌥⌘M</kbd></span><span>Silence<kbd>⌥⌘.</kbd></span><span>Stop<kbd>⌥⌘V</kbd></span></div>` : ''}</div>`;
}
const at = (html, x, y) => html.replace(/^<div class="([^"]*)"( style="([^"]*)")?/, (m, c, _, st) => `<div class="${c}" style="${st || ''};left:${x}px;top:${y}px"`);

// One screen of 1373 x 724: the menu bar, a maximized Kido window, and the surface of one direction.
function scene(dir, key, theme) {
  const s = STATES[key], dark = theme === 'dark';
  let over = '', item = '';
  if (dir === 'D') {
    over = `<div class="dock">${s.dict ? (s.held ? vcard({ word: 'Held' }) : '') + dict(s.dict, CW, 'float') : vcard(s)}</div>`;
  } else if (s.dict) {
    const held = s.held ? { word: 'Held' } : null, cw = dir === 'A' ? AW : 384, x = dir === 'A' ? (W - AW) / 2 : MID - cw / 2;
    over = (held ? at(bar(held, dir === 'A', dir === 'A' ? 'float' : ''), dir === 'A' ? x : MID - 112, 32) : '') + at(dict(s.dict, cw, dir === 'A' ? 'float' : ''), x, held ? 70 : 32);
  } else if (dir === 'A') {
    over = at(bar(s, true, 'float'), (W - AW) / 2, 32) + (s.open ? at(card(s), (W - 320) / 2, 70) : '');
  } else if (dir === 'B') {
    const you = s.word ? `<span class="mt off"><i class="spin" style="margin:0 2px"></i></span>` : `<span class="mt ${s.you === 'muted' ? 'muted' : ''}"><span class="gs">${svg(s.you === 'muted' ? 'micSlash' : s.voice === 'speak' ? 'spk' : 'mic')}</span>${bars((LEVEL[s.voice === 'speak' || s.you === 'speak' ? 'speak' : s.you === 'muted' ? 'none' : 'idle']).slice(0, 3))}</span>`;
    item = `<span class="mbi ${s.open ? 'open' : ''}">${you}<span>${COST}</span></span>`;
    over = (s.open ? at(card(s, { head: true, buttons: true }), POP, 28) : '');
    over += `<div class="pill" style="left:${MID - 26}px;top:32px">${s.word ? '<span class="word" style="padding:0 0 0 4px"><i class="spin"></i></span>' : `<span class="mt you ${s.you === 'muted' ? 'muted' : ''}"><span class="gs" style="height:22px">${svg(s.you === 'muted' ? 'micSlash' : 'mic')}</span>${bars(LEVEL[s.you === 'speak' ? 'speak' : s.you === 'muted' ? 'none' : 'idle'])}</span>`}</div>`;
  } else {
    over = s.away ? at(bar(s, true, 'float'), W - 16 - AW, 32) : at(bar(s, false), MID - 112, 32) + (s.open ? at(card(s), MID - 160, 70) : '');
  }
  const lights = s.away ? '' : '<span class="lights"><i style="background:#FF5F57"></i><i style="background:#FEBC2E"></i><i style="background:#28C840"></i></span>';
  const other = s.away ? `<div class="other"><div class="bar"><i style="background:#FF5F57"></i><i style="background:#FEBC2E"></i><i style="background:#28C840"></i><span class="url"></span></div><div class="doc"><u class="h"></u>${[640, 700, 610, 680, 520, 0, 690, 630, 700, 560, 660, 380].map(w => `<u style="width:${w}px;${w ? '' : 'visibility:hidden'}"></u>`).join('')}</div></div>` : '';
  const el = document.createElement('div');
  el.className = 'screen ' + (dark ? 'dark' : 'light');
  el.innerHTML = `<div class="menubar"><span class="l"><b>${s.away ? 'Safari' : 'Kido'}</b>${(s.away ? ['File', 'Edit', 'View', 'History', 'Bookmarks', 'Window', 'Help'] : ['File', 'Edit', 'View', 'Voice', 'Window', 'Help']).map(m => `<span>${m}</span>`).join('')}</span><span class="r">${item}<i class="ico"></i><i class="ico" style="width:22px"></i><span>Tue 22 Dec&nbsp; 9:41</span></span></div>
    <div class="kido"><div class="side"><i class="top" style="background-image:url(img/side-${dark ? 'dark' : 'light'}.png)"></i><i class="mid" style="background-image:url(img/side-${dark ? 'dark' : 'light'}.png)"></i><i class="foot" style="background-image:url(img/side-${dark ? 'dark' : 'light'}.png)"></i></div>${lights}<div class="page"><img src="img/koa-${dark ? 'dark' : 'light'}.png">${s.dict ? `<div class="compose"><span class="marked">${PARTIAL}</span><i class="caret"></i></div>` : ''}</div></div>${other}${over}`;
  return el;
}
// The part of the screen that holds the surface, at true size.
const POP = W - 16 - 440;
const CROP = { D: () => [W - 444, 0], A: () => [436, 0], B: () => [783, 0], C: key => STATES[key].away ? [867, 0] : [583, 0] };
function crop(dir, key, theme, w = 500, h = 320) {
  const [x, y] = CROP[dir](key), box = document.createElement('div');
  box.className = 'crop'; box.style.width = w + 'px'; box.style.height = h + 'px';
  const sc = scene(dir, key, theme); sc.style.left = -x + 'px'; sc.style.top = -y + 'px';
  box.append(sc); return box;
}

// Every state of the bar, alone, on the pane's paper. A's form names the target; C's form has a note only when the target needs one.
const ALL = [
  ['Connecting', { word: 'Connecting' }], ['Listening', { you: 'idle', voice: 'idle' }], ['You speak', { you: 'speak', voice: 'idle' }],
  ['The voice speaks', { you: 'idle', voice: 'speak' }], ['You and the voice speak', { you: 'speak', voice: 'speak' }], ['Muted', { you: 'muted', voice: 'idle' }], ['Silenced', { you: 'idle', voice: 'silenced' }],
  ['Paused (the Mac is locked)', { word: 'Paused' }], ['Connection lost', { word: 'Reconnecting' }], ['New session', { word: 'New session' }], ['Closing', { word: 'Closing' }],
  ['A problem', { you: 'idle', voice: 'idle', problem: 'Kido cannot use the microphone.' }],
  ['Target: an agent with no topic', { you: 'idle', voice: 'idle', solo: '@Worker' }],
  ['Target: no spoken replies', { you: 'idle', voice: 'idle', note: 'no spoken replies' }], ['Target: takes no requests', { you: 'idle', voice: 'idle', pane: 'Terminal', note: 'takes no requests' }],
  ['No pane', { you: 'idle', voice: 'idle', target: null, note: 'no pane' }],
];
function allStates(theme) {
  const box = document.createElement('div'); box.className = 'screen all ' + theme;
  box.innerHTML = ALL.map(([name, s]) => `<div class="ln"><span class="nm">${name}</span>${bar(s, true).replace('class="c ', 'class="c in ')}${s.target === null ? '<span class="na">floats, as while another app is in front</span>' : bar(s, false).replace('class="c ', 'class="c in ')}</div>`).join('');
  return box;
}

// Dictation: the second reader of the microphone. One capsule: the microphone's meter, the word, the field's label, the keys.
const PARTIAL = 'Run the release checks again and tell me which of them is slow on';
const FIELD = '<span class="ag">koa ·</span> <span class="tp">Release checks</span>';
function dict(d, w = AW, cls = '') {
  const live = d.rec, meter = `<span class="mt you ${live ? '' : 'off'}"><span class="gs">${svg('mic')}</span>${live ? bars(LEVEL[d.rec]) : '<span class="bars"></span>'}</span>`;
  const text = d.err ? `<span class="tg err"><span class="tt">${d.err}</span></span>` : d.msg ? `<span class="tg none"><span class="tt">${d.msg}</span></span>` : `<span class="tg"><span class="tt">${FIELD}</span></span>`;
  const end = live ? `<span class="ib">${svg('close')}</span><span class="ib pri">${svg('check')}</span>` : d.keep ? `<span class="ib">${svg('close')}</span>` : '';
  return `<div class="c dc ${cls}" style="width:${w}px"><span class="st">${meter}<span class="mt kind ${live ? '' : 'off'}"><span class="gs">${svg('text')}</span></span></span>${text}${end}</div>`;
}
const tcard = (text, copy) => `<div class="card tc" style="width:${CW}px"><div class="tx ${copy ? 'top' : ''}" style="height:${copy ? 48 : 32}px">${text}</div>${copy ? '<div class="cpy"><span>Copy</span></div>' : ''}</div>`;
G.close = '<path d="M4.6 4.6l6.8 6.8M11.4 4.6l-6.8 6.8"/>';
G.check = '<path d="M3.4 8.6l3 3 6.2-7"/>';
G.text = '<rect x="1.6" y="3.8" width="12.8" height="8.6" rx="1.9"/><circle class="f" cx="4.3" cy="6.7" r=".7"/><circle class="f" cx="6.8" cy="6.7" r=".7"/><circle class="f" cx="9.2" cy="6.7" r=".7"/><circle class="f" cx="11.7" cy="6.7" r=".7"/><path d="M5.2 9.7h5.6"/>';
const DSTATES = [
  ['Listening', [dict({ rec: 'idle' }, CW)]],
  ['You speak', [dict({ rec: 'speak' }, CW)]],
  ['You speak, and the field cannot show the text (the optional row)', [dict({ rec: 'speak' }, CW), tcard('…' + PARTIAL.slice(4))]],
  ['Ended by silence (shown for 4 s)', [dict({ msg: 'Ended after 15 s of silence' }, CW)]],
  ['An error', [dict({ err: 'Kido cannot use the microphone.' }, CW)]],
  ['The field is gone, and words exist', [dict({ err: 'The field is gone.', keep: true }, CW), tcard('Run the release checks again and tell me which of them is slow on Linux, then write the notes for the release.', true)]],
  ['During a voice session: listening', [vcard({ word: 'Held' }), dict({ rec: 'idle' }, CW)]],
  ['During a voice session: you speak', [vcard({ word: 'Held' }), dict({ rec: 'speak' }, CW)]],
];
function dictStates(theme) {
  const box = document.createElement('div'); box.className = 'screen all dict ' + theme;
  box.innerHTML = DSTATES.map(([name, parts]) => `<div class="ln"><span class="nm">${name}</span><span class="stack">${parts.map(p => p.replace(/class="(c|card) /, 'class="$1 in ')).join('')}</span></div>`).join('');
  return box;
}
STATES.dict = { name: 'Dictation alone, you speak', dict: { rec: 'speak' } };
STATES.dictOver = { name: 'Dictation during a voice session', dict: { rec: 'speak' }, held: true };

// The card at the top right: the user's choice. The head line, both speeches at fixed heights, the requests while they run.
function capRow(who, text, lines, now) { return `<div class="cp" style="height:${lines * 16}px"><span class="who">${who}</span><span class="tx ${now ? '' : 'q'}">${text}</span></div>`; }
function vcard(s, o = {}) {
  const rq = REQUESTS.slice(0, s.requests || 0), youNow = s.you === 'speak';
  const pb = s.problem ? `<div class="pb">${s.problem}</div>` : '';
  const head = `<div class="hd">${meters(s)}${target({ ...s, problem: null })}<span class="cost">${COST}</span><span class="ib">${svg('stop')}</span></div>`;
  if (o.head) return `<div class="card vc" style="width:${CW}px;padding-bottom:6px">${head.replace('class="hd"', 'class="hd" style="margin-bottom:0"')}${pb}</div>`;
  return `<div class="card vc" style="width:${CW}px">${head}${pb}${capRow('You', CAPTION.you, 2, youNow)}${capRow('Voice', s.voice === 'speak' ? CAPTION.long : CAPTION.short, 3, !youNow)}
    ${rq.length ? '<hr>' + rq.map(([a, t]) => `<div class="rq"><div class="a">${a}<span class="x">Stop listening</span></div><div class="t">${t}</div></div>`).join('') : ''}</div>`;
}
function headStates(theme) {
  const box = document.createElement('div'); box.className = 'screen all ' + theme;
  box.innerHTML = ALL.map(([name, s]) => `<div class="ln"><span class="nm">${name}</span>${vcard(s, { head: true }).replace('class="card ', 'class="card in ')}</div>`).join('');
  return box;
}
