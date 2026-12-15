// Adds a content fingerprint to every local script and stylesheet link in the HTML pages
// (js/app.js -> js/app.js?v=3f9a1c2b), so browsers never run a stale copy after a change.
// Run after editing: node tools/stamp.js
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const root = path.resolve(__dirname, '..');
const pages = fs.readdirSync(root).filter(f => f.endsWith('.html'));
let changed = 0;
for (const page of pages) {
  const file = path.join(root, page);
  const html = fs.readFileSync(file, 'utf8');
  const out = html.replace(/(<(?:script[^>]*\ssrc|link[^>]*\shref)=")((?:js|css)\/[^"?]+)(?:\?v=[a-f0-9]+)?"/g, (m, pre, rel) => {
    const target = path.join(root, rel);
    if (!fs.existsSync(target)) return m;
    const v = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex').slice(0, 8);
    return pre + rel + '?v=' + v + '"';
  });
  if (out !== html) { fs.writeFileSync(file, out); changed++; }
}
console.log(changed ? 'Stamped ' + changed + ' page(s).' : 'Already up to date.');
