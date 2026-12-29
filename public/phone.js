// Phone number -> the digits WhatsApp expects (country code first, no "+"). Shared by the linking screen and web.js.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Phone = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  // [ISO code, country code, shortest, longest number without the country code and the leading 0].
  // The lengths tell "972501234567" (code already typed) from a local number. For that to be unambiguous,
  // country code + shortest must be longer than longest (checked in test/phone.test.js).
  // A country that is not here can still be typed in full: +64 21 123 4567.
  const COUNTRIES = [
    ['IL', '972', 8, 9], ['PS', '970', 8, 9], ['US', '1', 10, 10], ['CA', '1', 10, 10], ['GB', '44', 9, 10], ['FR', '33', 9, 9],
    ['DE', '49', 10, 11], ['ES', '34', 9, 9], ['IT', '39', 9, 10], ['NL', '31', 9, 9], ['BE', '32', 8, 9], ['CH', '41', 9, 9],
    ['AT', '43', 10, 11], ['PT', '351', 9, 9], ['IE', '353', 7, 9], ['GR', '30', 10, 10], ['CY', '357', 8, 8], ['RO', '40', 9, 9],
    ['BG', '359', 8, 9], ['HU', '36', 8, 9], ['PL', '48', 9, 9], ['CZ', '420', 9, 9], ['SK', '421', 9, 9], ['UA', '380', 9, 9],
    ['RU', '7', 10, 10], ['KZ', '7', 10, 10], ['BY', '375', 9, 9], ['MD', '373', 8, 8], ['GE', '995', 9, 9], ['AM', '374', 8, 8],
    ['AZ', '994', 9, 9], ['UZ', '998', 9, 9], ['LT', '370', 8, 8], ['LV', '371', 8, 8], ['EE', '372', 7, 8], ['SE', '46', 8, 9],
    ['NO', '47', 8, 8], ['DK', '45', 8, 8], ['FI', '358', 8, 10], ['TR', '90', 10, 10], ['RS', '381', 8, 9], ['HR', '385', 8, 9],
    ['SI', '386', 8, 8], ['AE', '971', 8, 9], ['SA', '966', 8, 9], ['JO', '962', 8, 9], ['EG', '20', 9, 10], ['MA', '212', 9, 9],
    ['TN', '216', 8, 8], ['IN', '91', 10, 10], ['TH', '66', 8, 9], ['CN', '86', 11, 11], ['HK', '852', 8, 8], ['JP', '81', 9, 10],
    ['KR', '82', 9, 10], ['SG', '65', 8, 8], ['PH', '63', 10, 10], ['VN', '84', 9, 10], ['AU', '61', 9, 9], ['BR', '55', 10, 11],
    ['AR', '54', 10, 11], ['MX', '52', 10, 11], ['CL', '56', 9, 9], ['CO', '57', 10, 10], ['PE', '51', 9, 9], ['UY', '598', 8, 8],
    ['PA', '507', 7, 8], ['CR', '506', 8, 8], ['ZA', '27', 9, 9], ['ET', '251', 9, 9], ['NG', '234', 8, 10], ['KE', '254', 9, 9],
    ['GH', '233', 9, 9],
  ].map(([iso, dial, min, max]) => ({ iso, dial, min, max }));
  const DEFAULT_COUNTRY = 'IL';
  // Digits dialled before a number inside the country, where it is not simply 0. Italy keeps its 0 abroad too.
  const TRUNK = { RU: '8', KZ: '8', BY: '80', LT: '8', HU: '06', IT: null };

  const byIso = (iso) => COUNTRIES.find((c) => c.iso === iso);
  const byDial = (digits) => COUNTRIES.find((c) => digits.startsWith(c.dial)); // no country code is the beginning of another

  /** Number without its country code -> without a leading 0 and without a country code typed twice. */
  function localPart(digits, c) {
    let n = digits;
    const dropTrunk = () => {
      const trunk = TRUNK[c.iso];
      if (trunk && n.length > c.max && n.startsWith(trunk)) n = n.slice(trunk.length);
      else if (trunk !== null && n.startsWith('0')) n = n.slice(1);
    };
    dropTrunk();
    if (n.length > c.max && n.startsWith(c.dial)) { n = n.slice(c.dial.length); dropTrunk(); }
    return n.length >= c.min && n.length <= c.max ? n : null;
  }

  /**
   * "050-123-4567" + IL -> "972501234567". A number that starts with + or 00 is international and wins over `iso`.
   * Returns null when it is not a possible phone number.
   */
  function normalize(input, iso = DEFAULT_COUNTRY) {
    // Spaces, dashes, dots, slashes, brackets and the invisible direction marks that come with copied text.
    const text = String(input ?? '').replace(/[\s\-\u2010-\u2015./()\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
    if (!/^\+?\d+$/.test(text)) return null;
    const international = text.startsWith('+') ? text.slice(1) : text.startsWith('00') ? text.slice(2) : null;
    const c = international === null ? byIso(iso) : byDial(international);
    if (!c) { // a country we have no details for: the general rule (E.164) only
      return international !== null && /^[1-9]\d{8,14}$/.test(international) ? international : null;
    }
    const n = localPart(international === null ? text : international.slice(c.dial.length), c);
    return n && c.dial + n;
  }

  return { COUNTRIES, DEFAULT_COUNTRY, normalize, isCountry: (iso) => Boolean(byIso(iso)) };
});
