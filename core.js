// Pure logic: no DOM, no network. Shared by app.js and core.test.js.

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

const CATS = { phone: 'Phone', wallet: 'Wallet', id: 'ID card', bag: 'Bag', keys: 'Keys', book: 'Book', electronics: 'Electronics', bottle: 'Bottle', clothes: 'Clothing', other: 'Something else' };
const COLOURS = ['Black', 'White', 'Grey', 'Silver', 'Blue', 'Red', 'Green', 'Yellow', 'Orange', 'Pink', 'Purple', 'Brown', 'Gold', 'Many colours'];

const day = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
const niceDay = s => new Date(s + 'T00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });

// Returns +<country><number>, or null. Bare 10-digit numbers are treated as Indian mobiles.
function normPhone(raw) {
  const s = String(raw ?? '').trim();
  if (!/^\+?[\d\s().-]+$/.test(s)) return null;
  const d = s.replace(/\D/g, '');
  if (s.startsWith('+') && !d.startsWith('91')) return /^[1-9]\d{7,14}$/.test(d) ? '+' + d : null;
  const local = d.replace(/^(91(?=\d{10}$)|0(?=\d{10}$))/, '');
  return /^[6-9]\d{9}$/.test(local) ? '+91' + local : null;
}

// Reports arrive from the open internet, so nothing in them is trusted. Returns a tidy report, or null.
function cleanItem(o) {
  if (!o || typeof o !== 'object' || !['lost', 'found'].includes(o.type) || !isDay(o.date)) return null;
  const t = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const it = {
    type: o.type, cat: Object.hasOwn(CATS, o.cat) ? o.cat : 'other', name: t(o.name, 60), colour: COLOURS.includes(o.colour) ? o.colour : '',
    desc: t(o.desc, 600), date: o.date, place: t(o.place, 80), ask: t(o.ask, 140), by: t(o.by, 40) || 'Someone',
    status: o.status === 'returned' ? 'returned' : 'open', at: Number(o.at) || 0,
    photo: typeof o.photo === 'string' && o.photo.length < 70000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(o.photo) ? o.photo : '',
  };
  return it.name && it.place ? it : null;
}

/* ---------- matching ---------- */
const SAME = { cellphone: 'phone', smartphone: 'phone', mobile: 'phone', iphone: 'phone', purse: 'wallet', backpack: 'bag', rucksack: 'bag', handbag: 'bag', earbuds: 'earphone', headphone: 'earphone', airpod: 'earphone', identity: 'id', key: 'key', notebook: 'book', textbook: 'book' };
const SKIP = new Set('a an and are at by for found from had has have i in is it its lost me my near of on or the there this to was were with item college'.split(' '));
const stem = w => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const words = s => new Set(String(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1 && !SKIP.has(w)).map(stem).map(w => SAME[w] || w));
const shared = (a, b) => [...a].filter(w => b.has(w));

// How likely is it that a found item is this lost one? Returns { score, why } or null. Order of a and b does not matter.
// ponytail: counts shared facts, it does not look at photos. Swap in image matching if a board gets thousands of reports.
function match(a, b) {
  if (a.type === b.type || a.status !== 'open' || b.status !== 'open') return null;
  const [lost, found] = a.type === 'lost' ? [a, b] : [b, a];
  const gap = Math.round((Date.parse(found.date) - Date.parse(lost.date)) / 864e5);
  if (gap < -1) return null; // found before it was lost; one day of slack for a misremembered date
  const why = [];
  let score = 0;
  const names = shared(words(lost.name), words(found.name));
  if (lost.cat === found.cat && lost.cat !== 'other') { score += 3; why.push('same kind of item'); }
  else if (names.length) { score += 2; why.push('similar name'); }
  else return null;
  if (lost.colour && found.colour) { if (lost.colour === found.colour) { score += 2; why.push(lost.colour.toLowerCase()); } else score -= 2; }
  if (shared(words(lost.place), words(found.place)).length) { score += 2; why.push('same place'); }
  const said = shared(words(lost.name + ' ' + lost.desc), words(found.name + ' ' + found.desc)).filter(w => w !== lost.cat && w !== lost.colour.toLowerCase());
  if (said.length) { score += Math.min(said.length, 2); why.push('similar description'); }
  if (gap <= 7) { score += 1; why.push(gap <= 0 ? 'same day' : gap === 1 ? 'a day apart' : gap + ' days apart'); }
  return score >= 6 ? { score, why } : null;
}

const matchesFor = (it, all) => all.map(o => ({ it: o, m: match(it, o) })).filter(x => x.m).sort((x, y) => y.m.score - x.m.score);

// Every typed word must appear somewhere in the report; the place box looks at the place only.
function search(all, { q = '', type = '', cat = '', place = '', returned = false }) {
  const hit = (text, typed) => typed.toLowerCase().split(/\s+/).filter(Boolean).every(w => text.toLowerCase().includes(w));
  return all.filter(i => (returned || i.status === 'open') && (!type || i.type === type) && (!cat || i.cat === cat)
    && hit(i.place, place) && hit([i.name, CATS[i.cat], i.colour, i.desc, i.place].join(' '), q));
}

/* ---------- accounts ---------- */
const cleanUser = s => String(s ?? '').trim().toLowerCase();
const validUser = s => /^[a-z0-9][a-z0-9._-]{2,19}$/.test(s);

// The account key is worked out from the username and password, so the same login works on every device
// and no password is ever stored or sent. The cost: a forgotten password cannot be reset.
async function deriveKey(user, password) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('wapas:v1:' + cleanUser(user)), iterations: 600000 }, base, 256));
}

if (typeof module !== 'undefined') module.exports = { esc, CATS, COLOURS, day, isDay, niceDay, normPhone, cleanItem, match, matchesFor, search, cleanUser, validUser, deriveKey };
