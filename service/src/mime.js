// A small MIME builder for our own emails: plain text plus a fixed HTML layout.
function clean(s) { return String(s == null ? '' : s).replace(/[\r\n\u2028\u2029]+/g, ' ').trim(); }
function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/.{1,76}/g, '$&\r\n');
}
function encWord(s) { s = clean(s); return /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + b64(s).replace(/\r\n/g, '') + '?='; }

export function buildMime({ from, to, subject, text, html, headers = {}, boundary }) {
  const b = boundary || 'db-' + crypto.randomUUID();
  const lines = [
    'From: ' + clean(from), 'To: ' + clean(to), 'Subject: ' + encWord(subject),
    'MIME-Version: 1.0', 'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + crypto.randomUUID() + '@' + clean(from).replace(/.*@|>.*$/g, '') + '>'
  ];
  for (const k of Object.keys(headers)) lines.push(clean(k) + ': ' + clean(headers[k]));
  lines.push('Content-Type: multipart/alternative; boundary="' + b + '"', '',
    '--' + b, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(text),
    '--' + b, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(html),
    '--' + b + '--', '');
  return lines.join('\r\n');
}

export function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
