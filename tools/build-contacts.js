#!/usr/bin/env node
/*
 * Builds data/contacts.json from research files: privacy contacts for businesses outside the main company list.
 * Usage: node tools/build-contacts.js research/contacts-2026-12-18.json
 * Only entries marked "confirmed" (address read on the business's own page) and not held back go in.
 */
const fs = require('fs'), path = require('path');
const DB = require('../js/lib.js');
const src = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = [];
for (const c of src.contacts) {
  if (c.status !== 'confirmed' || c.heldBack) continue;
  if (!DB.isEmail(c.privacyEmail) || !/^https:\/\//.test(c.sourceUrl)) throw new Error('bad entry: ' + c.name);
  out.push({ name: c.name, domains: c.domains.map(d => DB.baseDomain(d)).filter((d, i, a) => a.indexOf(d) === i), privacyEmail: c.privacyEmail,
    requestFormUrl: c.requestFormUrl || null, sourceUrl: c.sourceUrl, checkedOn: src.checkedOn, note: c.appNote || '' });
}
out.sort((a, b) => a.name.localeCompare(b.name));
const file = path.join(__dirname, '..', 'data', 'contacts.json');
fs.writeFileSync(file, JSON.stringify({ meta: { about: "Privacy contacts for businesses outside the main company list. Every address was read on the business's own page (sourceUrl) on checkedOn. Never guessed.", updated: src.checkedOn }, contacts: out }, null, 2) + '\n');
console.log(out.length + ' contacts written');
