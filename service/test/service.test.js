import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createService, checkItems, isoDay } from '../src/service.js';
import { memoryStore } from '../src/store.js';
import { verifyGoogleIdToken, clearKeyCache, GOOGLE_CERTS } from '../src/jwt.js';
import { signedRequest } from '../src/ses.js';

const require = createRequire(import.meta.url);
const DB = require('../../js/lib.js');
const companies = JSON.parse(readFileSync(new URL('../../data/companies.json', import.meta.url))).companies;
const ORIGIN = 'https://site.example', CLIENT = 'client.apps.googleusercontent.com';
const DAY = 864e5, T0 = Date.parse('2026-12-14T09:00:00Z');

function decodeMime(raw) {
  // Decode base64 parts so tests can read the text.
  return raw.replace(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/g, (m, b) => Buffer.from(b.replace(/\r\n/g, ''), 'base64').toString('utf8') + '\r\n--');
}

function setup(over = {}) {
  const store = memoryStore(), sent = [], logs = [];
  let t = T0;
  const svc = createService({
    companies, store, now: () => t,
    send: async m => { if (over.failSend) throw new Error('x'); sent.push({ ...m, text: decodeMime(m.raw) }); },
    verify: async tok => { if (tok === 'good') return 'alex@example.com'; if (tok === 'other') return 'sam@example.com'; throw new Error('bad'); },
    cfg: { siteOrigin: ORIGIN, siteUrl: 'https://site.example/', serviceUrl: 'https://svc.example', from: 'summary@ours.example', hmacKey: 'k', dailyLimit: 3 }
  });
  return { svc, store, sent, logs, setTime: v => { t = v; } };
}
const item = (over = {}) => ({ ref: 'DB-7K2Q9', companyId: companies[0].id, ask: 'strip', date: '2026-12-14', status: 'sent', ...over });
function post(body, headers = {}) {
  return new Request('https://svc.example/v1/summary', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

test('summary goes only to the address Google confirmed, with no extra details', async () => {
  const { svc, sent, store } = setup();
  const r = await svc.fetch(post({ idToken: 'good', items: [item(), item({ ref: 'DB-ABCDE', companyId: companies[1].id, ask: 'delete', status: 'failed' })], summary: true, checkins: false }));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'alex@example.com');
  assert.match(sent[0].text, /^To: alex@example\.com/m);
  assert.match(sent[0].text, /Subject: You asked these companies to delete your data/);
  assert.ok(sent[0].text.includes(companies[0].name) && sent[0].text.includes('DB-ABCDE') && sent[0].text.includes('Not sent'));
  assert.ok(sent[0].text.includes('<table'), 'has the HTML layout');
  // The summary it sends must be readable by the site next time.
  const parsed = DB.parseSummary(sent[0].text, companies);
  assert.equal(parsed.length, 2);
  assert.equal(store.checkins.size, 0, 'no check-in record unless asked');
});

test('refuses bad origin, bad token, unknown companies, extra fields and free text', async () => {
  const { svc, sent } = setup();
  assert.equal((await svc.fetch(post({ idToken: 'good', items: [item()], summary: true }, { Origin: 'https://evil.example' }))).status, 403);
  assert.equal((await svc.fetch(post({ idToken: 'nope', items: [item()], summary: true }))).status, 401);
  assert.equal((await svc.fetch(post({ idToken: 'good', items: [item({ companyId: 'not-ours' })], summary: true }))).status, 400);
  assert.equal((await svc.fetch(post({ idToken: 'good', items: [{ ...item(), member: '1234' }], summary: true }))).status, 400);
  assert.equal((await svc.fetch(post({ idToken: 'good', items: [item({ ask: 'strip\nBcc: x@y' })], summary: true }))).status, 400);
  assert.equal((await svc.fetch(post({ idToken: 'good', items: [item(), item()], summary: true }))).status, 400, 'duplicate refs');
  assert.equal((await svc.fetch(post({ idToken: 'good', items: [item()] }))).status, 400, 'nothing asked for');
  assert.equal((await svc.fetch(post({ idToken: 'good', items: [item()], summary: true, to: 'evil@x.example' }))).status, 200);
  assert.equal(sent.at(-1).to, 'alex@example.com', 'a "to" field is ignored');
  const big = await svc.fetch(new Request('https://svc.example/v1/summary', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: 'x'.repeat(20000) }));
  assert.equal(big.status, 413);
});

test('rate limited per address per day, counter cleared next day', async () => {
  const { svc, store, setTime } = setup();
  const b = { idToken: 'good', items: [item()], summary: true };
  for (let i = 0; i < 3; i++) assert.equal((await svc.fetch(post(b))).status, 200);
  assert.equal((await svc.fetch(post(b))).status, 429);
  assert.equal((await svc.fetch(post({ ...b, idToken: 'other' }))).status, 200, 'other people unaffected');
  assert.ok([...store.counts.keys()].every(k => /^[0-9a-f]{64}$/.test(k)), 'counter keys are HMACs, not addresses');
  setTime(T0 + DAY);
  await svc.daily();
  assert.equal(store.counts.size, 0);
  assert.equal((await svc.fetch(post(b))).status, 200);
});

test('check-ins: stores only email, date, flags and code; day 7, day 30, then deleted', async () => {
  const { svc, store, sent, setTime } = setup();
  await svc.fetch(post({ idToken: 'good', items: [item()], summary: false, checkins: true }));
  assert.equal(sent.length, 0, 'summary off: none sent');
  const rows = [...store.checkins.values()];
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['code', 'email', 'sent30', 'sent7', 'sentOn']);
  assert.equal(rows[0].sentOn, '2026-12-14');
  const code = rows[0].code;

  setTime(T0 + 6 * DAY); await svc.daily(); assert.equal(sent.length, 0);
  setTime(T0 + 7 * DAY); let out = await svc.daily();
  assert.equal(out.day7, 1); assert.equal(sent.length, 1);
  assert.match(sent[0].text, /List-Unsubscribe: <https:\/\/svc\.example\/u\/[A-Za-z0-9_-]{24}>/);
  assert.match(sent[0].text, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  assert.ok(sent[0].text.includes('https://site.example/?check'), 'Check my replies link carries no details');
  assert.ok(!sent[0].text.includes(companies[0].name), 'no company names in check-ins');
  setTime(T0 + 8 * DAY); await svc.daily(); assert.equal(sent.length, 1, 'day 7 sent once');
  setTime(T0 + 30 * DAY); out = await svc.daily();
  assert.equal(out.day30, 1); assert.equal(sent.length, 2);
  assert.equal(store.checkins.size, 0, 'record deleted after day 30');
  assert.ok(!store.checkins.has(code));
});

test('unsubscribe: GET only asks, POST (one-click) deletes straight away', async () => {
  const { svc, store } = setup();
  await svc.fetch(post({ idToken: 'good', items: [item()], checkins: true }));
  const code = [...store.checkins.keys()][0];
  const g = await svc.fetch(new Request('https://svc.example/u/' + code));
  assert.equal(g.status, 200); assert.equal(store.checkins.size, 1, 'link scanners do not unsubscribe');
  const p = await svc.fetch(new Request('https://svc.example/u/' + code, { method: 'POST', body: 'List-Unsubscribe=One-Click', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }));
  assert.equal(p.status, 200); assert.equal(store.checkins.size, 0);
  assert.equal((await svc.fetch(new Request('https://svc.example/u/<script>'))).status, 404);
});

test('failed check-in emails are retried, but no record is kept past 37 days', async () => {
  const { svc, store, setTime } = setup({ failSend: true });
  await svc.fetch(post({ idToken: 'good', items: [item()], checkins: true }));
  setTime(T0 + 30 * DAY); await svc.daily(); assert.equal(store.checkins.size, 1);
  setTime(T0 + 37 * DAY); await svc.daily(); assert.equal(store.checkins.size, 0);
});

test('service never logs', async () => {
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const seen = [];
  for (const k in orig) console[k] = (...a) => seen.push(a.join(' '));
  try {
    const { svc, setTime } = setup({ failSend: true });
    await svc.fetch(post({ idToken: 'good', items: [item()], summary: true, checkins: true }));
    setTime(T0 + 7 * DAY); await svc.daily();
  } finally { Object.assign(console, orig); }
  assert.deepEqual(seen, []);
});

test('checkItems keeps exactly the five fields', () => {
  assert.deepEqual(checkItems([item()], companies), [item()]);
  assert.equal(checkItems([], companies), null);
  assert.equal(checkItems('x', companies), null);
  assert.equal(isoDay(T0), '2026-12-14');
});

/* ---------- Google ID token check, with our own test key ---------- */
async function makeKey() {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  return { kp, jwk: { ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' } };
}
const b64u = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
async function sign(kp, claims, head = { alg: 'RS256', kid: 'k1', typ: 'JWT' }) {
  const data = b64u(head) + '.' + b64u(claims);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(data));
  return data + '.' + Buffer.from(sig).toString('base64url');
}

test('Google sign-in token: valid passes, anything off fails', async () => {
  clearKeyCache();
  const { kp, jwk } = await makeKey();
  const other = await makeKey();
  let fetched = 0;
  const fetchFn = async u => { assert.equal(u, GOOGLE_CERTS); fetched++; return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'cache-control': 'max-age=600' } }); };
  const now = T0, t = Math.floor(now / 1000);
  const good = { iss: 'https://accounts.google.com', aud: CLIENT, sub: '1', email: 'Alex@Example.com', email_verified: true, iat: t, exp: t + 600 };
  const v = (tok) => verifyGoogleIdToken(tok, CLIENT, { fetch: fetchFn, now });
  assert.equal(await v(await sign(kp, good)), 'alex@example.com');
  await assert.rejects(v(await sign(kp, { ...good, aud: 'someone-else' })));
  await assert.rejects(v(await sign(kp, { ...good, iss: 'https://evil.example' })));
  await assert.rejects(v(await sign(kp, { ...good, exp: t - 1 })));
  await assert.rejects(v(await sign(kp, { ...good, email_verified: false })));
  await assert.rejects(v(await sign(other.kp, good)), 'signed by a different key');
  await assert.rejects(v(await sign(kp, good, { alg: 'none', kid: 'k1' })));
  const tok = await sign(kp, good), parts = tok.split('.');
  await assert.rejects(v(parts[0] + '.' + b64u({ ...good, email: 'evil@x.example' }) + '.' + parts[2]), 'tampered claims');
  assert.equal(fetched, 1, 'keys cached');
});

test('SES request signing matches the AWS SigV4 shape', async () => {
  const h = await signedRequest({ region: 'ap-southeast-2', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', host: 'email.ap-southeast-2.amazonaws.com', path: '/v2/email/outbound-emails', body: '{}', now: new Date('2026-12-14T00:00:00Z') });
  assert.equal(h['X-Amz-Date'], '20261214T000000Z');
  assert.match(h.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261214\/ap-southeast-2\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
});

/* ---------- Review mailbox clean-up ---------- */
test('review mailbox clean-up permanently deletes everything past 6 days, including Bin and Spam', () => {
  // Load the Apps Script file as it is, in a sandbox.
  const mod = { exports: {} };
  vm.runInNewContext(readFileSync(new URL('../review-mailbox/cleanup.gs', import.meta.url), 'utf8'), { module: mod, console });
  const { cleanup_, proof_, QUERY } = mod.exports;
  const day = 864e5, now = Date.now();
  const box = new Map();
  for (let i = 0; i < 1203; i++) box.set('old' + i, { age: 7 + (i % 5), label: i % 3 === 0 ? 'TRASH' : i % 3 === 1 ? 'SPAM' : 'INBOX' });
  for (let i = 0; i < 4; i++) box.set('new' + i, { age: i, label: 'INBOX' });
  const calls = [];
  const api = {
    list(user, o) {
      assert.equal(o.includeSpamTrash, true);
      const days = +o.q.match(/older_than:(\d+)d/)[1];
      const ids = [...box].filter(([, m]) => m.age > days).map(([id]) => ({ id }));
      const start = +(o.pageToken || 0), page = ids.slice(start, start + o.maxResults);
      return { messages: page, nextPageToken: start + o.maxResults < ids.length ? String(start + o.maxResults) : undefined };
    },
    batchDelete(body) { calls.push(body.ids.length); body.ids.forEach(id => box.delete(id)); },
    get(user, id) { if (!box.has(id)) throw new Error('Requested entity was not found.'); return { id }; }
  };
  assert.equal(QUERY, 'in:anywhere older_than:6d');
  const ids = cleanup_(api);
  assert.equal(ids.length, 1203);
  assert.deepEqual(calls, [1000, 203], 'batches of 1000');
  assert.equal(box.size, 4, 'newer mail kept');
  assert.deepEqual(JSON.parse(JSON.stringify(proof_(api, ids.slice(0, 5)))), { olderThanLimitLeft: 0, sampleChecked: 5, sampleAllGone: true });
});
