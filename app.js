'use strict';
/* Wapas v1: a shared lost and found board with no server of its own.
   Reports, accounts and messages are signed events on free public Nostr relays (github.com/nostr-protocol/nips, kind 30078).
   Each write goes to every relay and one success is enough. Reports are public. Messages and phone numbers are encrypted.
   ponytail: public relays make no storage promise, so each device re-sends its own reports. Move to Firebase or MySQL for a permanent record. */

const NT = NostrTools;
const RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.nostr.net', 'wss://nostr.mom', 'wss://relay.snort.social'];
const ADMIN = '01144aadf6dd3f0dac9f682ccd03d9eb70cc79ecee64db842bc0a25fe8fda290'; // public ID of the moderator account
const KIND = 30078;
const BOARD = (new URLSearchParams(location.search).get('board') || 'main').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30) || 'main';
const TOPIC = 'wapas-v1:' + BOARD, MSGS = 'wapas-v1-msg', USERS = 'wapas-v1-user';

const $ = (s, r = document) => r.querySelector(s);
const app = $('#app');

/* ---------- this device ---------- */
const KEY = 'wapas-v1';
const blank = () => ({ sk: null, name: '', user: '', phone: '', mine: {}, read: {}, samples: false });
const load = () => { try { return { ...blank(), ...JSON.parse(localStorage.getItem(KEY)) }; } catch { return blank(); } };
let db = load();
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(db)); }
  catch { toast('This browser is out of storage, so your login may not be remembered.'); }
}
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
const unhex = s => Uint8Array.from(s.match(/../g), x => parseInt(x, 16));
const sk = () => unhex(db.sk);
let me = db.sk ? NT.getPublicKey(sk()) : null;
const now = () => Math.floor(Date.now() / 1000);
const newId = () => hex(crypto.getRandomValues(new Uint8Array(6)));

/* ---------- relays ---------- */
const socks = new Map(), subs = new Map(), acks = new Map();
let ready = false; // true once at least one relay has sent the whole board

function connect(url, wait = 1000) {
  const ws = new WebSocket(url);
  ws.onopen = () => { wait = 1000; socks.set(url, ws); for (const [id, s] of subs) ws.send(JSON.stringify(['REQ', id, ...s.filters])); refresh(); };
  ws.onmessage = m => {
    let a; try { a = JSON.parse(m.data); } catch { return; }
    if (a[0] === 'EVENT') subs.get(a[1])?.onEvent(a[2], url);
    if (a[0] === 'EOSE') subs.get(a[1])?.onDone(url);
    if (a[0] === 'OK') acks.get(a[1])?.(a[2], url);
  };
  ws.onclose = () => { socks.delete(url); refresh(); setTimeout(() => connect(url, Math.min(wait * 2, 30000)), wait); };
}
function subscribe(id, filters, onEvent, onDone) {
  subs.set(id, { filters, onEvent, onDone });
  for (const ws of socks.values()) ws.send(JSON.stringify(['REQ', id, ...filters]));
}
// One-off read. Resolves early once `enough` is happy; otherwise after three relays answer or 8 seconds.
function query(filters, enough = () => false) {
  return new Promise(res => {
    const id = 'q' + newId(), got = new Map(), done = new Set();
    const end = () => { clearTimeout(t); subs.delete(id); for (const ws of socks.values()) ws.send(JSON.stringify(['CLOSE', id])); res({ events: [...got.values()], reached: done.size }); };
    const t = setTimeout(end, 8000);
    subscribe(id, filters,
      ev => { if (!got.has(ev.id) && NT.verifyEvent(ev)) { got.set(ev.id, ev); if (enough([...got.values()])) end(); } },
      url => { done.add(url); if (done.size >= 3) end(); });
  });
}
function publish(d, tags, content) {
  const prev = store.get(me + ':' + d);
  const ev = NT.finalizeEvent({ kind: KIND, created_at: Math.max(now(), (prev?.created_at || 0) + 1), tags: [['d', d], ...tags], content: typeof content === 'string' ? content : JSON.stringify(content) }, sk());
  return new Promise((ok, no) => {
    if (!socks.size) return no(new Error('You are offline. Check your internet and try again.'));
    let bad = 0;
    const end = () => { clearTimeout(t); setTimeout(() => acks.delete(ev.id), 15000); };
    const t = setTimeout(() => { end(); no(new Error('The board took too long to answer. Try again.')); }, 12000);
    acks.set(ev.id, good => {
      if (good) { end(); db.mine[d] = ev; save(); ingest(ev); ok(ev); }
      else if (++bad >= socks.size) { end(); no(new Error('The board did not accept this. Wait a minute and try again.')); }
    });
    for (const ws of socks.values()) ws.send(JSON.stringify(['EVENT', ev]));
  });
}

/* ---------- the board: latest version of every event ---------- */
const store = new Map(), seenIds = new Set(), has = new Map();
const items = new Map(), hidden = new Map(), flags = new Map(), msgs = new Map();
const tag = (ev, n) => ev.tags.find(t => t[0] === n)?.[1] || '';

function ingest(ev, url) {
  if (ev?.kind !== KIND || !Array.isArray(ev.tags)) return;
  const d = tag(ev, 'd'), key = ev.pubkey + ':' + d;
  if (url && ev.pubkey === me) { if (!has.has(url)) has.set(url, new Map()); const h = has.get(url); h.set(d, Math.max(h.get(d) || 0, ev.created_at)); }
  if (seenIds.has(ev.id)) { if (ev.pubkey === me && store.get(key)?.id === ev.id) db.mine[d] = store.get(key); return; }
  if ((store.get(key)?.created_at || 0) >= ev.created_at || ev.created_at > now() + 600) return;
  if (!NT.verifyEvent(ev)) return; // ponytail: about 1 ms each; move to a worker past a few thousand reports
  seenIds.add(ev.id); store.set(key, ev);
  if (ev.pubkey === me) db.mine[d] = ev;
  const [, what, id] = d.split(':');
  let c;
  if (what === 'msg') {
    const to = tag(ev, 'p'), other = ev.pubkey === me ? to : ev.pubkey;
    if (!me || (to !== me && ev.pubkey !== me)) return;
    try { c = JSON.parse(NT.nip44.decrypt(ev.content, NT.nip44.getConversationKey(sk(), other))); } catch { return; }
    if (typeof c?.item === 'string' && typeof c.text === 'string') msgs.set(key, { id: key, item: c.item, other, mine: ev.pubkey === me, text: c.text.slice(0, 1000), by: String(c.by || 'Someone').slice(0, 40), at: ev.created_at });
    return refresh();
  }
  try { c = JSON.parse(ev.content); } catch { return; }
  if (what === 'item') {
    const it = cleanItem(c), k = ev.pubkey + ':' + id;
    if (it) items.set(k, { ...it, at: Math.min(it.at || ev.created_at, ev.created_at), key: k, id, pk: ev.pubkey }); else items.delete(k);
  } else if (what === 'flag' && typeof c?.key === 'string') {
    if (!flags.has(c.key)) flags.set(c.key, new Map());
    flags.get(c.key).set(ev.pubkey, String(c.why).slice(0, 60));
  } else if (what === 'hide' && ev.pubkey === ADMIN && c) hidden.set(c.key, !!c.on);
  refresh();
}

function listen() {
  const f = [{ kinds: [KIND], '#t': [TOPIC], limit: 500 }];
  if (me) f.push({ kinds: [KIND], '#t': [MSGS], '#p': [me], limit: 500 }, { kinds: [KIND], authors: [me], limit: 500 });
  subscribe('board', f, ingest, url => {
    ready = true; if (me) save();
    // Relays may forget old events, so give each one back anything of mine it no longer has.
    if (me) for (const [d, ev] of Object.entries(db.mine)) if ((has.get(url)?.get(d) || 0) < ev.created_at) socks.get(url)?.send(JSON.stringify(['EVENT', ev]));
    refresh();
  });
}

/* ---------- reads ---------- */
const ago = n => day(new Date(Date.now() - n * 864e5));
const SAMPLES = [
  ['found', 'phone', 'Black mobile phone', 'Black', 'Found on a reading table near the window. The screen has a small crack.', 1, 'College Library', 'What picture is on the lock screen?'],
  ['lost', 'phone', 'Mobile phone', 'Black', 'Black mobile phone lost in library. It has a clear back cover.', 2, 'College Library', ''],
  ['found', 'id', 'College ID card', 'Blue', 'Blue lanyard. The name is kept off this report on purpose.', 0, 'Bus stop, main gate', 'What is your roll number?'],
  ['lost', 'keys', 'Bike keys', 'Silver', 'Two keys on a ring with a small wooden fish.', 3, 'Parking area', ''],
  ['found', 'bottle', 'Steel water bottle', 'Silver', 'One litre, dent near the base.', 4, 'Computer lab 2', 'What sticker is on it?'],
  ['lost', 'book', 'Engineering Maths textbook', 'Red', 'Name written inside the front cover.', 5, 'Classroom 204', ''],
].map(([type, cat, name, colour, desc, n, place, ask], i) => ({ ...cleanItem({ type, cat, name, colour, desc, date: ago(n), place, ask, by: 'Example' }), key: 'sample:' + i, id: String(i), pk: 'sample', at: Date.now() / 1000 - n * 86400 - i }));

const board = () => [...items.values()].filter(i => !hidden.get(i.key)).concat(db.samples ? SAMPLES : []).sort((a, b) => b.at - a.at);
const itemAt = k => items.get(k) || SAMPLES.find(s => s.key === k);
const mine = () => [...items.values()].filter(i => i.pk === me).sort((a, b) => b.at - a.at);
function chats() {
  const m = new Map();
  for (const x of [...msgs.values()].sort((a, b) => a.at - b.at)) { const k = x.item + '/' + x.other; if (!m.has(k)) m.set(k, { k, item: x.item, other: x.other, list: [] }); m.get(k).list.push(x); }
  for (const c of m.values()) { c.last = c.list.at(-1); c.name = c.list.find(x => !x.mine)?.by || itemAt(c.item)?.by || 'Someone'; c.unread = c.list.filter(x => !x.mine && x.at > (db.read[c.k] || 0)).length; }
  return [...m.values()].sort((a, b) => b.last.at - a.last.at);
}

/* ---------- small UI helpers ---------- */
// One outline per kind of thing. Lost draws it hollow and dashed, found draws it solid.
const SHAPES = {
  phone: ['M36 5h28a8 8 0 018 8v74a8 8 0 01-8 8H36a8 8 0 01-8-8V13a8 8 0 018-8z', 'M44 14h12M46 85h8'],
  wallet: ['M15 24h64a8 8 0 018 8v46a8 8 0 01-8 8H17a9 9 0 01-9-9V31a7 7 0 017-7z', 'M87 46H64a9 9 0 000 18h23M20 36h50'],
  id: ['M44 8h12v12h30a7 7 0 017 7v52a7 7 0 01-7 7H14a7 7 0 01-7-7V27a7 7 0 017-7h30z', 'M30 46a8 8 0 10.1 0zM16 74q14-16 28 0M56 44h24M56 56h24M56 68h14'],
  bag: ['M33 21v-3a17 13 0 0134 0v3a24 24 0 0117 23v40a10 10 0 01-10 10H26a10 10 0 01-10-10V44a24 24 0 0117-23z', 'M30 62h40v20H30zM36 42h28'],
  keys: ['M43 50.500A22 22 0 1157 50.500V60h13v11H57v6h10v10H57v8H43z', 'M50 22a7 7 0 10.1 0z'],
  book: ['M22 7h56a6 6 0 016 6v74a6 6 0 01-6 6H25a9 9 0 01-9-9V13a6 6 0 016-6z', 'M17 83a8 8 0 018-7h58M34 27h32M34 40h20'],
  electronics: ['M7 56a43 43 0 0186 0v24a10 10 0 01-10 10h-8a6 6 0 01-6-6V60a6 6 0 016-6h5a30 30 0 00-60 0h5a6 6 0 016 6v24a6 6 0 01-6 6h-8A10 10 0 017 80z', ''],
  bottle: ['M39 5h22v15a19 19 0 0111 17v50a8 8 0 01-8 8H36a8 8 0 01-8-8V37a19 19 0 0111-17z', 'M39 19h22M29 48h42M29 70h42'],
  clothes: ['M34 9q16 13 32 0l28 15-11 25-13-6v48H30V43l-13 6L6 24z', ''],
  other: ['M33 7h34l19 20v59a7 7 0 01-7 7H21a7 7 0 01-7-7V27z', 'M50 22a6 6 0 10.1 0zM32 56h36M32 70h22'],
};
const shape = (cat, how) => `<svg class="sil ${how}" viewBox="0 0 100 100" aria-hidden="true"><path class="o" d="${SHAPES[cat][0]}"/><g><path class="s" d="${SHAPES[cat][0]}"/><path class="d" d="${SHAPES[cat][1]}"/></g></svg>`;
const how = i => (i.status === 'returned' ? 'back' : i.type);
const LABEL = { lost: 'Lost', found: 'Found', back: 'Returned' };
const label = i => `<span class="tag ${how(i)}">${LABEL[how(i)]}</span>`;
const pic = i => (i.photo ? `<img src="${i.photo}" alt="Photo of ${esc(i.name)}">` : shape(i.cat, how(i)));
const hrefOf = i => '#/item/' + encodeURIComponent(i.key);
const tile = i => `<li><a class="tile" href="${hrefOf(i)}"><span class="hang">${pic(i)}</span><span class="strip">${label(i)}${i.pk === 'sample' ? '<span class="eg">Example</span>' : ''}<b>${esc(i.name)}</b><span>${esc(i.place)}</span><span>${niceDay(i.date)}</span></span></a></li>`;
const field = (id, text, attrs = '', hint = '') => `<div class="field"><label for="${id}">${text}</label><input id="${id}" name="${id}" aria-describedby="${id}-e ${id}-h" ${attrs}>${hint && `<small id="${id}-h">${hint}</small>`}<p class="err" id="${id}-e"></p></div>`;
const val = id => $('#' + id)?.value.trim() ?? '';

let toastTimer;
function toast(text) { $('#toast').textContent = text; clearTimeout(toastTimer); toastTimer = setTimeout(() => ($('#toast').textContent = ''), 5000); }
function showErrors(errors) { // { inputId: message }; true when the form is clean
  for (const p of document.querySelectorAll('.err')) { const id = p.id.slice(0, -2); p.textContent = errors[id] || ''; $('#' + id)?.toggleAttribute('aria-invalid', !!errors[id]); }
  const first = Object.keys(errors).find(k => errors[k]);
  if (first) $('#' + first).focus();
  return !first;
}
// Yes/no or pick-one question. Resolves to the chosen value, or null.
function ask(title, text, yes, options = []) {
  const dlg = $('#ask');
  dlg.innerHTML = `<form method="dialog"><h2>${title}</h2><p>${text}</p>${options.map((o, i) => `<label class="opt"><input type="radio" name="o" value="${o}" ${i ? '' : 'checked'}> ${o}</label>`).join('')}<div class="row"><button class="btn" value="yes">${yes}</button><button class="btn line" value="">Cancel</button></div></form>`;
  dlg.returnValue = ''; dlg.showModal();
  return new Promise(r => (dlg.onclose = () => r(dlg.returnValue ? dlg.querySelector(':checked')?.value ?? true : null)));
}
async function busy(btn, text, fn) {
  const was = btn.textContent; btn.disabled = true; btn.textContent = text;
  try { return await fn(); } catch (e) { toast(e.message); } finally { btn.disabled = false; btn.textContent = was; }
}

/* ---------- photo: shrink to fit a relay message; re-drawing also strips the hidden GPS tag ---------- */
async function shrink(file) {
  let img; try { img = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw new Error('That file is not a photo this browser can open. Try a JPG or PNG.'); }
  for (let size = 640; ; size *= 0.8) {
    const k = Math.min(1, size / Math.max(img.width, img.height)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
    for (const q of [0.75, 0.6, 0.45]) { const u = c.toDataURL('image/jpeg', q); if (u.length < 48000) return u; }
  }
}

/* ---------- pages ---------- */
let onData = () => {}, flash = '', after = '#/';
const flt = { q: '', type: '', cat: '', place: '', returned: false };
let photo = '';

const nav = [['', 'Board', 'M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7z'], ['mine', 'My reports', 'M6 3h9l4 4v14H6zM9 11h7M9 15h7'], ['chats', 'Messages', 'M4 5h16v11H10l-4 4v-4H4z']];
function shell(html, page, cls = '') {
  const n = me ? chats().reduce((s, c) => s + c.unread, 0) : 0;
  app.innerHTML = `<a class="skip" href="#main">Skip to content</a><header class="bar"><a class="logo" href="#/"><img src="icon.svg" alt="" width="38" height="38">Wapas</a>
    <nav aria-label="Main">${nav.map(([p, t, d]) => `<a href="#/${p}" ${page === p ? 'aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg><span>${t}</span>${p === 'chats' ? `<i id="unread" ${n ? '' : 'hidden'}>${n}</i>` : ''}</a>`).join('')}</nav>
    ${me ? `<a class="btn small" href="#/me">${esc(db.name.split(' ')[0])}</a>` : '<a class="btn small" href="#/login">Log in</a>'}</header>
    <p id="net" role="status"></p><main id="main" tabindex="-1" class="${cls}">${html}</main>`;
  netLine();
}
function netLine() {
  const el = $('#net'); if (!el) return;
  el.textContent = socks.size ? (BOARD === 'main' ? '' : `You are on the "${BOARD}" board.`) : 'Connecting to the board…';
  const n = me ? chats().reduce((s, c) => s + c.unread, 0) : 0, u = $('#unread');
  if (u) { u.hidden = !n; u.textContent = n; }
}
let queued;
function refresh() { clearTimeout(queued); queued = setTimeout(() => { netLine(); onData(); }, 80); }

const WALL = ['keys', 'book', 'bottle', 'phone', 'wallet', 'electronics', 'bag', 'id'];
const WALLHOW = ['found', 'lost', 'found', 'lost', 'found', 'lost', 'found', 'lost'];
function home() {
  shell(`<section class="hero"><div class="say"><h1>Lost something? See if it has been found.</h1>
      <p>Wapas is a shared board for lost and found things. <i>Wapas</i> means "back" in Hindi.</p>
      <div class="row"><a class="btn big lostb" href="#/report/lost">I lost something</a><a class="btn big foundb" href="#/report/found">I found something</a></div></div>
      <div class="wall" aria-hidden="true">${WALL.map((c, i) => `<span class="${c === 'phone' ? 'slot' : ''}">${shape(c, WALLHOW[i])}${c === 'phone' ? shape(c, 'found fly') : ''}</span>`).join('')}</div></section>
    <section class="board"><form id="f-search" role="search" class="find">
      <div class="field grow"><label for="q">Search reports</label><input id="q" type="search" placeholder="Try: black phone" value="${esc(flt.q)}"></div>
      <div class="field"><label for="place">Place</label><input id="place" list="places" placeholder="Library, canteen" value="${esc(flt.place)}"><datalist id="places"></datalist></div>
      <div class="field"><label for="cat">Kind of item</label><select id="cat"><option value="">Everything</option>${Object.entries(CATS).map(([k, v]) => `<option value="${k}" ${flt.cat === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      <fieldset class="seg"><legend>Show</legend>${[['', 'All'], ['lost', 'Lost'], ['found', 'Found']].map(([v, t]) => `<label><input type="radio" name="type" value="${v}" ${flt.type === v ? 'checked' : ''}><span>${t}</span></label>`).join('')}</fieldset>
      <label class="opt"><input type="checkbox" id="returned" ${flt.returned ? 'checked' : ''}> Include returned</label></form>
      <div id="list"></div></section>
    <section class="how"><h2>How a thing gets back</h2><ol>
      <li>${shape('bag', 'lost')}<b>Someone reports it lost</b><p>It goes on the board as an empty outline.</p></li>
      <li>${shape('bag', 'found')}<b>Someone reports it found</b><p>Wapas compares kind, colour, place and date, and shows both people the match.</p></li>
      <li>${shape('bag', 'back')}<b>They talk and check</b><p>The owner proves it is theirs, collects it, and the report is marked returned.</p></li></ol>
      <h2>Before you hand anything over</h2><ul class="tips"><li>Ask for a detail that is not in the report, such as the lock screen picture or a scratch.</li><li>Meet in a public place on campus, in daylight. The security desk or library counter works well.</li><li>Do not put phone numbers, roll numbers or addresses in a report. Everyone can read it.</li><li>For bank cards, passports or anything with an ID number, hand it to the college office or police.</li></ul></section>`, '', 'home');
  onData = list; list();
}
function list() {
  const all = board(), el = $('#list'), out = search(all, flt); if (!el) return;
  $('#places').innerHTML = [...new Set(all.map(i => i.place))].slice(0, 40).map(p => `<option value="${esc(p)}">`).join('');
  const filtered = flt.q || flt.type || flt.cat || flt.place;
  el.innerHTML = out.length ? `<p class="count" role="status">${out.length} ${out.length === 1 ? 'report' : 'reports'}${db.samples ? ' <button class="txt" data-act="samples">Hide the examples</button>' : ''}</p><ul class="tiles">${out.map(tile).join('')}</ul>`
    : !ready ? '<p class="note" role="status">Loading reports…</p>'
    : `<div class="note" role="status"><h2>${filtered ? 'Nothing matches that search' : 'The board is empty'}</h2><p>${filtered ? 'Try fewer words. If it is not here yet, report it so the finder can reach you.' : 'Post the first report, or look at a few examples to see how it works.'}</p><div class="row">${filtered ? '<button class="btn" data-act="clear">Clear search</button>' : db.samples ? '' : '<button class="btn" data-act="samples">Show examples</button>'}</div></div>`;
}

const pair = (i, { it, m }) => `<li><a class="pair" href="${hrefOf(it)}"><span class="hang">${it.photo ? pic(it) : shape(it.cat, it.type)}</span><span><b>${esc(it.name)}</b> ${label(it)}${it.pk === 'sample' ? '<span class="eg">Example</span>' : ''}<br>${esc(it.place)}, ${niceDay(it.date)}<small>Why: ${m.why.join(', ')}</small></span></a></li>`;
function item(key) {
  const msg = flash;
  const draw = () => {
    const i = itemAt(key), own = i && i.pk === me;
    if (!i || (hidden.get(key) && !own && me !== ADMIN)) return shell(`<div class="page"><h1>${ready ? 'This report is gone' : 'Loading the report…'}</h1>${ready ? '<p>It was deleted or taken down.</p><a class="btn" href="#/">Back to the board</a>' : ''}</div>`, '');
    const ms = matchesFor(i, board());
    shell(`${msg ? `<p class="done" role="status">${msg}</p>` : ''}<article class="item"><div class="show">${pic(i)}</div><div class="facts"><p class="row">${label(i)}${i.pk === 'sample' ? '<span class="eg">Example</span>' : ''}${hidden.get(key) ? '<span class="eg">Hidden by the moderator</span>' : ''}</p><h1 tabindex="-1">${esc(i.name)}</h1>
      <dl><dt>Kind</dt><dd>${CATS[i.cat]}</dd>${i.colour ? `<dt>Colour</dt><dd>${i.colour}</dd>` : ''}<dt>${i.type === 'lost' ? 'Lost at' : 'Found at'}</dt><dd>${esc(i.place)}</dd><dt>Date</dt><dd>${niceDay(i.date)}</dd><dt>Status</dt><dd>${i.status === 'returned' ? 'Returned to its owner' : i.type === 'lost' ? 'Lost, still looking' : 'Found, waiting for its owner'}</dd><dt>Reported by</dt><dd>${esc(i.by)}${own ? ' (you)' : ''}</dd></dl>
      ${i.desc ? `<p class="desc">${esc(i.desc)}</p>` : ''}
      ${own ? `<div class="row"><button class="btn" data-act="status" data-k="${esc(key)}">${i.status === 'open' ? 'Mark as returned' : 'Open it again'}</button><a class="btn line" href="#/edit/${i.id}">Edit</a><button class="btn line" data-act="del" data-k="${esc(key)}">Delete</button></div>`
        : i.pk === 'sample' ? '<p class="soft">This is an example, so there is nobody to message.</p>'
        : `${i.status === 'open' ? `<div class="row"><a class="btn" href="#/chat/${encodeURIComponent(key)}/${i.pk}">${i.type === 'found' ? 'This is mine' : 'I have found this'}</a></div><p class="soft">Opens a private message to ${esc(i.by)}. Neither of you sees a phone number unless it is shared.</p>` : ''}<button class="txt" data-act="flag" data-k="${esc(key)}">Report a problem with this post</button>`}
      ${me === ADMIN && !own ? `<button class="txt" data-act="hide" data-k="${esc(key)}">${hidden.get(key) ? 'Put back on the board' : 'Hide from the board'}</button>` : ''}</div></article>
      ${i.status === 'open' ? `<section class="matches"><h2>${ms.length ? `${ms.length} possible ${ms.length === 1 ? 'match' : 'matches'}` : 'No match yet'}</h2>${ms.length ? `<ul>${ms.slice(0, 8).map(x => pair(i, x)).join('')}</ul>` : `<p>${i.type === 'lost' ? 'Nobody has reported finding one like this.' : 'Nobody has reported losing one like this.'} ${own ? 'Check back here. New matches show up by themselves.' : ''}</p>`}</section>` : ''}`, '');
  };
  let last = ''; const sig = () => JSON.stringify([itemAt(key), hidden.get(key), ready, matchesFor(itemAt(key) || {}, board()).map(x => [x.it.key, x.m.score])]);
  draw(); last = sig();
  onData = () => { const s = sig(); if (s !== last && !$('#ask').open) { last = s; draw(); } };
}

const needLogin = () => { after = location.hash; flash = 'Log in or create an account first. It takes less than a minute.'; location.hash = '#/login'; };
function form(type, id) {
  const e = id && items.get(me + ':' + id);
  if (id && !e) { shell(`<div class="page"><h1>${ready ? 'This report is gone' : 'Loading…'}</h1></div>`, ''); onData = () => { if (items.get(me + ':' + id)) form(type, id); }; return; }
  const v = e || { type, cat: '', name: '', colour: '', desc: '', date: day(), place: '', ask: '' }, lost = v.type === 'lost';
  photo = v.photo || '';
  shell(`<div class="page form"><h1 tabindex="-1">${e ? 'Edit your report' : lost ? 'What did you lose?' : 'What did you find?'}</h1>
    <form id="f-item" data-id="${id || ''}" novalidate>
    <fieldset class="seg"><legend>Report type</legend>${[['lost', 'Lost item'], ['found', 'Found item']].map(([k, t]) => `<label><input type="radio" name="type" value="${k}" ${v.type === k ? 'checked' : ''}><span>${t}</span></label>`).join('')}</fieldset>
    <fieldset class="kinds" id="kind" tabindex="-1"><legend>Kind of item</legend><div>${Object.entries(CATS).map(([k, t]) => `<label><input type="radio" name="kind" value="${k}" ${v.cat === k ? 'checked' : ''}><span>${shape(k, v.type)}${t}</span></label>`).join('')}</div><p class="err" id="kind-e"></p></fieldset>
    ${field('name', 'Item name', `maxlength="60" value="${esc(v.name)}" placeholder="Mobile phone"`)}
    <div class="two"><div class="field"><label for="colour">Colour</label><select id="colour"><option value="">Not sure</option>${COLOURS.map(c => `<option ${v.colour === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
    ${field('date', lost ? 'Date you lost it' : 'Date you found it', `type="date" max="${day()}" value="${v.date}"`)}</div>
    ${field('place', lost ? 'Where you last had it' : 'Where you found it', `maxlength="80" value="${esc(v.place)}" placeholder="College Library" list="places"`)}<datalist id="places">${[...new Set(board().map(i => i.place))].slice(0, 40).map(p => `<option value="${esc(p)}">`).join('')}</datalist>
    <div class="field"><label for="desc">Description</label><textarea id="desc" rows="4" maxlength="600" aria-describedby="desc-h">${esc(v.desc)}</textarea><small id="desc-h" class="hint">${hint(v.type)}</small></div>
    <div class="field"><label for="photo">Photo (optional)</label><input id="photo" type="file" accept="image/*" aria-describedby="photo-e"><p class="err" id="photo-e"></p><div id="prev">${prev()}</div></div>
    <div class="field" id="askbox" ${lost ? 'hidden' : ''}><label for="askq">Question only the owner can answer</label><input id="askq" maxlength="140" value="${esc(v.ask)}" placeholder="What picture is on the lock screen?" aria-describedby="askq-h"><small id="askq-h">Anyone who says it is theirs will be asked this.</small></div>
    ${field('phone', 'Your phone number (optional)', `type="tel" autocomplete="tel" value="${esc(db.phone)}"`, 'Never shown on the board. People reach you by private message, and you can share the number there with one tap.')}
    <button class="btn big">${e ? 'Save changes' : 'Submit report'}</button></form></div>`, 'form');
  onData = () => {};
}
const hint = t => (t === 'lost' ? 'Say what makes it yours, but keep one detail back so you can prove it later.' : 'Describe it, but leave out one detail so you can check who the real owner is.');
const prev = () => (photo ? `<img src="${photo}" alt="Your photo"><button type="button" class="txt" data-act="nophoto">Remove photo</button>` : '');

function minePage() {
  const draw = () => {
    const l = mine();
    shell(`<div class="page wide"><h1 tabindex="-1">My reports</h1>${l.length ? `<ul class="rows">${l.map(i => { const n = matchesFor(i, board()).length; return `<li><a class="pair" href="${hrefOf(i)}"><span class="hang">${pic(i)}</span><span><b>${esc(i.name)}</b> ${label(i)}<br>${esc(i.place)}, ${niceDay(i.date)}${n ? `<small class="hot">${n} possible ${n === 1 ? 'match' : 'matches'}</small>` : i.status === 'open' ? '<small>No match yet</small>' : ''}</span></a></li>`; }).join('')}</ul>` : ready ? '<p>You have not reported anything yet.</p>' : '<p role="status">Loading your reports…</p>'}
      <div class="row"><a class="btn lostb" href="#/report/lost">I lost something</a><a class="btn foundb" href="#/report/found">I found something</a></div></div>`, 'mine');
  };
  draw(); onData = draw;
}
const when = t => new Date(t * 1000).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
function chatsPage() {
  const draw = () => {
    const l = chats();
    shell(`<div class="page wide"><h1 tabindex="-1">Messages</h1>${l.length ? `<ul class="rows">${l.map(c => { const i = itemAt(c.item); return `<li><a class="pair" href="#/chat/${encodeURIComponent(c.item)}/${c.other}"><span class="hang">${i ? pic(i) : shape('other', 'lost')}</span><span><b>${esc(c.name)}</b> about ${i ? esc(i.name) : 'a deleted report'}${c.unread ? ` <span class="tag lost">${c.unread} new</span>` : ''}<br>${c.last.mine ? 'You: ' : ''}${esc(c.last.text.slice(0, 80))}<small>${when(c.last.at)}</small></span></a></li>`; }).join('')}</ul>` : ready ? '<p>No messages yet. Open a report and tap "This is mine" or "I have found this" to start one.</p>' : '<p role="status">Loading your messages…</p>'}</div>`, 'chats');
  };
  draw(); onData = draw;
}
function chat(key, other) {
  const k = key + '/' + other;
  let i, last;
  const log = () => {
    const c = chats().find(x => x.k === k), el = $('#log'); if (!el) return;
    if (c && c.last.at > (db.read[k] || 0)) { db.read[k] = c.last.at; save(); netLine(); }
    const sig = (c?.list.length || 0) + ''; if (sig === last) return; last = sig;
    el.innerHTML = c ? c.list.map(m => `<li class="${m.mine ? 'me' : ''}"><p>${esc(m.text).replace(/\+91\d{10}/g, n => `<a href="tel:${n}">${n}</a>`)}</p><small>${m.mine ? 'You' : esc(m.by)}, ${when(m.at)}</small></li>`).join('') : '';
    el.scrollTop = el.scrollHeight;
  };
  const draw = () => {
    i = itemAt(key); last = null;
    if (!i) return shell(`<div class="page"><h1>${ready ? 'This report is gone' : 'Loading…'}</h1></div>`, 'chats');
    const own = i.pk === me, name = own ? chats().find(x => x.k === k)?.name || 'Someone' : i.by;
    shell(`<div class="page wide chat"><h1 tabindex="-1">${esc(name)}</h1><a class="pair" href="${hrefOf(i)}"><span class="hang">${pic(i)}</span><span><b>${esc(i.name)}</b> ${label(i)}<br>${esc(i.place)}, ${niceDay(i.date)}</span></a>
      ${i.ask ? `<p class="askq">${own ? 'You ask the owner' : `${esc(i.by)} asks`}: <b>${esc(i.ask)}</b></p>` : `<p class="askq">${own === (i.type === 'found') ? 'Before you hand it over, ask for a detail that is not in the report.' : 'Be ready to describe a detail that is not in the report.'}</p>`}
      <ul id="log" aria-live="polite" aria-label="Messages" tabindex="0"></ul>
      <form id="f-msg" data-item="${esc(key)}" data-to="${other}"><div class="field grow"><label for="text">Your message</label><textarea id="text" rows="2" maxlength="1000" required></textarea></div><div class="row"><button class="btn">Send</button><button type="button" class="btn line" data-act="sharenum">Share my number</button>${own && i.status === 'open' ? `<button type="button" class="btn line" data-act="status" data-k="${esc(key)}">Mark as returned</button>` : ''}</div></form>
      <p class="soft">Messages are encrypted. Only the two of you can read them.</p></div>`, 'chats');
    log();
  };
  draw();
  onData = () => { const n = itemAt(key); if (n !== i && !val('text')) draw(); else log(); };
}

function login(reg) {
  shell(`<div class="page form"><h1 tabindex="-1">${reg ? 'Create your account' : 'Log in'}</h1>${flash ? `<p class="done" role="status">${flash}</p>` : ''}<form id="${reg ? 'f-reg' : 'f-login'}" novalidate>
    ${reg ? field('full', 'Your name', 'maxlength="40" autocomplete="name"', 'Shown on your reports. A first name is enough.') : ''}
    ${field('user', 'Username', 'maxlength="20" autocomplete="username" autocapitalize="none" spellcheck="false"', reg ? 'Small letters and numbers, 3 to 20 long.' : '')}
    ${field('pass', 'Password', `type="password" autocomplete="${reg ? 'new' : 'current'}-password"`, reg ? 'At least 8 characters. Keep it safe: it cannot be reset.' : '')}
    <button class="btn big">${reg ? 'Create account' : 'Log in'}</button></form>
    <p>${reg ? 'Already have an account? <a href="#/login">Log in</a>' : 'New here? <a href="#/register">Create an account</a>'}</p></div>`, 'form');
  onData = () => {};
}
function profile() {
  shell(`<div class="page"><h1 tabindex="-1">${esc(db.name)}</h1><dl><dt>Username</dt><dd>${esc(db.user)}</dd><dt>Reports</dt><dd>${mine().length}</dd></dl>
    <form id="f-me" novalidate>${field('full', 'Your name', `maxlength="40" value="${esc(db.name)}"`)}${field('phone', 'Phone number (optional)', `type="tel" value="${esc(db.phone)}"`, 'Kept encrypted. Shared only when you tap Share my number in a message.')}<button class="btn">Save</button></form>
    ${me === ADMIN ? '<p><a href="#/admin">Open the moderator page</a></p>' : ''}<div class="row"><button class="btn line" data-act="logout">Log out</button></div>
    <p class="soft">Log in with the same username and password on any phone or computer to see your reports.</p></div>`, 'me');
  onData = () => {};
}
function admin() {
  const draw = () => {
    const all = [...items.values()].sort((a, b) => (flags.get(b.key)?.size || 0) - (flags.get(a.key)?.size || 0) || b.at - a.at), n = f => all.filter(f).length;
    shell(`<div class="page wide"><h1 tabindex="-1">Moderator</h1><p>${n(i => i.type === 'lost' && i.status === 'open')} lost, ${n(i => i.type === 'found' && i.status === 'open')} found, ${n(i => i.status === 'returned')} returned, ${n(i => hidden.get(i.key))} hidden. Reports with problems come first.</p>
      <ul class="rows">${all.map(i => { const f = [...(flags.get(i.key)?.values() || [])]; return `<li class="mod"><a class="pair" href="${hrefOf(i)}"><span class="hang">${pic(i)}</span><span><b>${esc(i.name)}</b> ${label(i)}${hidden.get(i.key) ? '<span class="eg">Hidden</span>' : ''}<br>${esc(i.place)}, by ${esc(i.by)}${f.length ? `<small class="hot">${f.length} ${f.length === 1 ? 'person' : 'people'} reported this: ${esc([...new Set(f)].join(', '))}</small>` : ''}</span></a><button class="btn line small" data-act="hide" data-k="${esc(i.key)}">${hidden.get(i.key) ? 'Put back' : 'Hide'}</button></li>`; }).join('')}</ul>${all.length ? '' : '<p>No reports yet.</p>'}</div>`, 'me');
  };
  draw(); onData = draw;
}

function route() {
  const [p = '', a = '', b = ''] = location.hash.replace(/^#\/?/, '').split('/').map(x => { try { return decodeURIComponent(x); } catch { return ''; } });
  if (p === 'main') return $('#main')?.focus();
  $('#toast').textContent = '';
  if (['report', 'edit', 'mine', 'chats', 'chat', 'me', 'admin'].includes(p) && !me) return needLogin();
  if (p === 'item') item(a);
  else if (p === 'report') form(a === 'found' ? 'found' : 'lost');
  else if (p === 'edit') form('', a);
  else if (p === 'mine') minePage();
  else if (p === 'chats') chatsPage();
  else if (p === 'chat' && /^[0-9a-f]{64}$/.test(b)) chat(a, b);
  else if (p === 'login' || p === 'register') { if (me) return void (location.hash = '#/'); login(p === 'register'); }
  else if (p === 'me') profile();
  else if (p === 'admin' && me === ADMIN) admin();
  else home();
  flash = '';
  scrollTo(0, 0);
  const h = $('main h1'); if (p && h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
  document.title = (p && h ? h.textContent + ' | ' : '') + 'Wapas';
}

/* ---------- actions ---------- */
const itemTags = [['t', TOPIC]];
const strip = ({ key, id, pk, ...o }) => o;
async function signIn(key, prof, msg) {
  db = { ...blank(), samples: db.samples, sk: hex(key), ...prof }; me = NT.getPublicKey(key); msgs.clear(); has.clear(); save(); listen();
  const to = after; after = '#/'; flash = '';
  if (location.hash === to) route(); else location.hash = to;
  setTimeout(() => toast(msg), 60);
}
const saveProfile = () => publish('wapas:user', [['t', USERS], ['t', 'wapas-u:' + db.user]], { user: db.user, name: db.name, priv: NT.nip44.encrypt(JSON.stringify({ phone: db.phone }), NT.nip44.getConversationKey(sk(), me)) });

const submit = {
  async 'f-reg'(f, btn) {
    const name = val('full'), user = cleanUser(val('user')), pass = $('#pass').value;
    if (!showErrors({ full: name ? '' : 'Enter your name.', user: validUser(user) ? '' : 'Use 3 to 20 small letters or numbers, with no spaces.', pass: pass.length >= 8 ? '' : 'Use at least 8 characters.' })) return;
    await busy(btn, 'Creating…', async () => {
      const { events, reached } = await query([{ kinds: [KIND], '#t': ['wapas-u:' + user] }], e => e.length > 0);
      if (!events.length && !reached) throw new Error('Could not reach the board. Check your internet and try again.');
      if (events.length) return void showErrors({ user: 'That username is taken. Try another, or log in if it is yours.' });
      const key = await deriveKey(user, pass), old = db, oldMe = me;
      db = { ...blank(), samples: old.samples, sk: hex(key), name, user }; me = NT.getPublicKey(key);
      try { await saveProfile(); } catch (e) { db = old; me = oldMe; throw e; }
      const mineNow = db.mine;
      await signIn(key, { name, user, mine: mineNow }, `Account created. Welcome, ${name}.`);
    });
  },
  async 'f-login'(f, btn) {
    const user = cleanUser(val('user')), pass = $('#pass').value;
    if (!showErrors({ user: user ? '' : 'Enter your username.', pass: pass ? '' : 'Enter your password.' })) return;
    await busy(btn, 'Logging in…', async () => {
      const key = await deriveKey(user, pass), pk = NT.getPublicKey(key);
      const { events, reached } = await query([{ kinds: [KIND], authors: [pk], '#t': [USERS] }], e => e.length > 0);
      if (!events.length && !reached) throw new Error('Could not reach the board. Check your internet and try again.');
      if (!events.length) return void showErrors({ pass: 'That username and password do not match an account.' });
      const c = JSON.parse(events.sort((a, b) => b.created_at - a.created_at)[0].content);
      let phone = ''; try { phone = JSON.parse(NT.nip44.decrypt(c.priv, NT.nip44.getConversationKey(key, pk))).phone || ''; } catch { /* no saved number */ }
      await signIn(key, { name: String(c.name), user, phone }, `Login successful. Welcome back, ${c.name}.`);
    });
  },
  async 'f-me'(f, btn) {
    const name = val('full'), ph = val('phone'), n = ph && normPhone(ph);
    if (!showErrors({ full: name ? '' : 'Enter your name.', phone: ph && !n ? 'Enter a 10-digit mobile number.' : '' })) return;
    await busy(btn, 'Saving…', async () => { const old = { ...db }; Object.assign(db, { name, phone: n || '' }); try { await saveProfile(); } catch (e) { Object.assign(db, old); throw e; } save(); route(); toast('Saved.'); });
  },
  async 'f-item'(f, btn) {
    const id = f.dataset.id, old = id && items.get(me + ':' + id), cat = f.kind.value, ph = val('phone'), n = ph && normPhone(ph), date = val('date');
    if (!showErrors({ kind: cat ? '' : 'Pick the closest one.', name: val('name') ? '' : 'Say what the item is.', date: !isDay(date) ? 'Pick a date.' : date > day() ? 'The date cannot be in the future.' : '', place: val('place') ? '' : 'Say where, even roughly.', phone: ph && !n ? 'Enter a 10-digit mobile number, or leave it empty.' : '' })) return;
    await busy(btn, id ? 'Saving…' : 'Submitting…', async () => {
      if ((n || '') !== db.phone) { const was = db.phone; db.phone = n || ''; try { await saveProfile(); } catch (e) { db.phone = was; throw e; } }
      const type = f.type.value, key = id || newId();
      await publish('wapas:item:' + key, itemTags, { type, cat, name: val('name'), colour: val('colour'), desc: val('desc'), date, place: val('place'), ask: type === 'found' ? val('askq') : '', photo, by: db.name, status: old?.status || 'open', at: old?.at || now() });
      flash = id ? 'Changes saved.' : 'Report submitted successfully.';
      location.hash = hrefOf({ key: me + ':' + key });
    });
  },
  async 'f-msg'(f, btn) { const t = val('text'); if (t && await send(f, btn, t)) { const b = $('#text'); if (b) { b.value = ''; b.focus(); } } },
};
const send = (f, btn, text) => busy(btn, 'Sending…', async () => {
  const to = f.dataset.to;
  await publish('wapas:msg:' + newId(), [['t', MSGS], ['p', to]], NT.nip44.encrypt(JSON.stringify({ item: f.dataset.item, text, by: db.name }), NT.nip44.getConversationKey(sk(), to)));
  return true;
});

const act = {
  samples() { db.samples = !db.samples; save(); list(); },
  clear() { Object.assign(flt, { q: '', type: '', cat: '', place: '' }); home(); $('#q').focus(); },
  nophoto() { photo = ''; $('#photo').value = ''; $('#prev').innerHTML = ''; },
  async status(b) {
    const i = items.get(b.dataset.k), to = i.status === 'open' ? 'returned' : 'open';
    await busy(b, 'Saving…', async () => { await publish('wapas:item:' + i.id, itemTags, { ...strip(i), status: to }); toast(to === 'returned' ? 'Marked as returned. Glad it is back.' : 'The report is open again.'); });
  },
  async del(b) {
    const i = items.get(b.dataset.k);
    if (!await ask('Delete this report?', 'It will come off the board for everyone. You cannot undo this.', 'Delete report')) return;
    await busy(b, 'Deleting…', async () => { await publish('wapas:item:' + i.id, itemTags, { gone: true }); location.hash = '#/mine'; setTimeout(() => toast('Report deleted.'), 60); });
  },
  async flag(b) {
    if (!me) return needLogin();
    const why = await ask('What is wrong with this post?', 'A moderator will look at it. The person who posted it is not told who reported it.', 'Send', ['Spam or fake', 'Shows private information', 'Offensive']);
    if (why) await busy(b, 'Sending…', async () => { await publish('wapas:flag:' + b.dataset.k, itemTags, { key: b.dataset.k, why }); toast('Thank you. The moderator will see this.'); });
  },
  async hide(b) { const k = b.dataset.k, on = !hidden.get(k); await busy(b, 'Saving…', async () => { await publish('wapas:hide:' + k, itemTags, { key: k, on }); toast(on ? 'Hidden from the board.' : 'Back on the board.'); }); },
  async sharenum(b) {
    if (!db.phone) return void toast('Add your phone number in your profile first.');
    if (await ask('Share your number?', `${esc(db.phone)} will be sent in this chat.`, 'Share number')) send($('#f-msg'), b, 'My number is ' + db.phone);
  },
  async logout() {
    if (!await ask('Log out?', 'Your reports stay on the board. You can log in again on any device.', 'Log out')) return;
    db = { ...blank(), samples: db.samples }; me = null; msgs.clear(); has.clear(); seenIds.clear(); store.clear(); save(); listen(); location.hash = '#/'; setTimeout(() => toast('You are logged out.'), 60);
  },
};

document.addEventListener('click', e => { const b = e.target.closest('[data-act]'); if (b) act[b.dataset.act](b); });
document.addEventListener('submit', e => { const f = e.target; if (f.method === 'dialog') return; e.preventDefault(); submit[f.id]?.(f, e.submitter || $('button', f)); });
document.addEventListener('input', e => {
  const t = e.target, box = t.closest('.field, .kinds'), er = box && $('.err', box);
  if (er?.textContent) { er.textContent = ''; box.removeAttribute('aria-invalid'); $('[aria-invalid]', box)?.removeAttribute('aria-invalid'); }
  if (t.closest('#f-search')) { if (t.id === 'returned') flt.returned = t.checked; else if (t.name === 'type') flt.type = t.value; else flt[t.id] = t.value; list(); }
  if (t.closest('#f-item') && t.name === 'type') { // same form, other side of the story
    const lost = t.value === 'lost';
    if (!t.form.dataset.id) $('main h1').textContent = lost ? 'What did you lose?' : 'What did you find?';
    $('#askbox').hidden = lost; $('.hint').textContent = hint(t.value);
    $('label[for=date]').textContent = lost ? 'Date you lost it' : 'Date you found it';
    $('label[for=place]').textContent = lost ? 'Where you last had it' : 'Where you found it';
    for (const s of document.querySelectorAll('.kinds .sil')) s.setAttribute('class', 'sil ' + t.value);
  }
});
document.addEventListener('change', async e => {
  if (e.target.id !== 'photo' || !e.target.files[0]) return;
  try { photo = await shrink(e.target.files[0]); $('#photo-e').textContent = ''; } catch (x) { photo = ''; $('#photo-e').textContent = x.message; }
  $('#prev').innerHTML = prev();
});
addEventListener('hashchange', route);
addEventListener('storage', e => { if (e.key === KEY && load().sk !== db.sk) location.reload(); else if (e.key === KEY) db = load(); });

listen();
RELAYS.forEach(u => connect(u));
route();
