// Run: node core.test.js
const assert = require('node:assert/strict');
const c = require('./core.js');
const base = { type: 'lost', cat: 'phone', name: 'Mobile Phone', colour: 'Black', desc: 'Black mobile phone lost in library', date: '2026-12-24', place: 'College Library' };
const lost = c.cleanItem(base), found = (o = {}) => c.cleanItem({ ...base, type: 'found', name: 'Smartphone', desc: 'Cracked corner', date: '2026-12-25', ...o });

// matching: the example in the project brief must match, and near misses must not
assert.ok(c.match(lost, found()));
assert.deepEqual(c.match(lost, found()), c.match(found(), lost));
assert.deepEqual(c.match(lost, found()).why, ['same kind of item', 'black', 'same place', 'a day apart']);
assert.equal(c.match(lost, lost), null);
assert.equal(c.match(lost, found({ date: '2026-12-20' })), null);
assert.equal(c.match(lost, found({ status: 'returned' })), null);
assert.equal(c.match(lost, found({ cat: 'keys', name: 'Bike keys' })), null);
assert.equal(c.match(lost, found({ colour: 'Pink', place: 'Canteen' })), null);
assert.ok(c.match(c.cleanItem({ ...base, cat: 'other', name: 'Umbrella' }), found({ cat: 'other', name: 'Umbrella' })));
assert.equal(c.matchesFor(lost, [found({ place: 'Canteen' }), found()])[0].it.place, 'College Library');

// search
const all = [lost, found({ place: 'Main Canteen' }), found({ status: 'returned' })];
assert.equal(c.search(all, {}).length, 2);
assert.equal(c.search(all, { returned: true }).length, 3);
assert.equal(c.search(all, { q: 'black LIBRARY' }).length, 1);
assert.equal(c.search(all, { place: 'canteen', type: 'found', cat: 'phone' }).length, 1);
assert.equal(c.search(all, { q: 'umbrella' }).length, 0);

// untrusted reports
for (const bad of [null, 'x', {}, { ...base, type: 'x' }, { ...base, date: '2026-02-31' }, { ...base, name: ' ' }, { ...base, place: 5 }]) assert.equal(c.cleanItem(bad), null);
assert.equal(c.cleanItem({ ...base, photo: 'data:image/jpeg;base64,AA"onerror=' }).photo, '');
assert.equal(c.cleanItem({ ...base, photo: 'data:image/jpeg;base64,/9j/AA==' }).photo, 'data:image/jpeg;base64,/9j/AA==');
assert.equal(c.cleanItem({ ...base, cat: 'constructor' }).cat, 'other');
assert.equal(c.esc('<b a="1">&\''), '&#60;b a=&#34;1&#34;&#62;&#38;&#39;');

assert.equal(c.normPhone('098765 43210'), '+919876543210');
assert.equal(c.normPhone('12345'), null);
assert.ok(c.validUser('asha.p') && !c.validUser('ab') && !c.validUser('a b c') && !c.validUser('<b>'));

(async () => {
  const hex = async (u, p) => Buffer.from(await c.deriveKey(u, p)).toString('hex');
  const [k, same, other] = await Promise.all([hex('Asha ', 'password1'), hex('asha', 'password1'), hex('asha', 'password2')]);
  assert.equal(k, same);
  assert.notEqual(k, other);
  assert.equal(k.length, 64);
  console.log('all checks passed');
})();
