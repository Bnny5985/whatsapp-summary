// Phone numbers typed on the linking screen -> what WhatsApp gets (public/phone.js).
const test = require('node:test');
const assert = require('node:assert');
const { COUNTRIES, DEFAULT_COUNTRY, normalize } = require('../public/phone');

const cases = (list) => { for (const [input, iso, want] of list) assert.strictEqual(normalize(input, iso), want, `${input} (${iso})`); };

test('Israel is the default, and the country code is never doubled', () => {
  assert.strictEqual(DEFAULT_COUNTRY, 'IL');
  assert.strictEqual(normalize('0501234567'), '972501234567');
  cases(['0501234567', '050-123-4567', '501234567', '972501234567', '+972501234567', '+972 50-123-4567', '00972501234567',
    '9720501234567', '+972 (0)50 123 4567', '+972972501234567', '\u2066+972 50-123-4567\u2069'].map((n) => [n, 'IL', '972501234567']));
});

test('the selected country is used for a local number', () => {
  cases([
    ['(212) 555-0123', 'US', '12125550123'], ['1 212 555 0123', 'US', '12125550123'],
    ['07700 900123', 'GB', '447700900123'], ['447700900123', 'GB', '447700900123'],
    ['0170 1234567', 'DE', '491701234567'], ['06 12 34 56 78', 'FR', '33612345678'],
    ['8 916 123-45-67', 'RU', '79161234567'], ['06 20 123 4567', 'HU', '36201234567'],
    ['9198765432', 'IN', '919198765432'], ['919876543210', 'IN', '919876543210'], // a local number may start like the country code
    ['0612345678', 'IT', '390612345678'], // Italy keeps the 0
  ]);
});

test('an explicit international number wins over the selected country', () => {
  cases([
    ['+1 212 555 0123', 'IL', '12125550123'], ['0044 7700 900123', 'IL', '447700900123'],
    ['+972501234567', 'US', '972501234567'],
    ['+64 21 123 4567', 'IL', '64211234567'], // a country that is not in the list
  ]);
});

test('impossible numbers are refused', () => {
  for (const bad of ['', '   ', null, undefined, {}, '12345', '05012345678', '12125550123', '050123456x', '++972501234567', '97250+1234567', '+0501234567', '+97250123456789', '+6421123456789012']) {
    assert.strictEqual(normalize(bad, 'IL'), null, String(bad));
  }
  assert.strictEqual(normalize('0501234567', 'XX'), null);
});

test('for every listed country: local, full and + forms give the same number', () => {
  for (const c of COUNTRIES) {
    assert.ok(c.dial.length + c.min > c.max, `${c.iso}: lengths are ambiguous`);
    for (const len of [c.min, c.max]) {
      const n = '5'.repeat(len);
      cases([[n, c.iso, c.dial + n], [c.dial + n, c.iso, c.dial + n], [`+${c.dial}${n}`, 'IL', c.dial + n], [`00${c.dial}${n}`, 'IL', c.dial + n]]);
    }
  }
  for (const a of COUNTRIES) for (const b of COUNTRIES) assert.ok(a.dial === b.dial || !a.dial.startsWith(b.dial), `${a.iso}/${b.iso}`);
});
