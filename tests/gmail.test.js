const test = require('node:test');
const assert = require('node:assert/strict');
global.DB = require('../js/lib.js');
const GmailClient = require('../js/gmail.js');

function res(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}
function b64url(s) { return Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }

test('scanHeaders pages through the list, reads headers only, and keeps order', async () => {
  const urls = [];
  const fetch = async url => {
    urls.push(url);
    if (url.includes('messages?')) {
      return url.includes('pageToken=p2') ? res(200, { messages: [{ id: 'c' }] }) : res(200, { messages: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'p2' });
    }
    const id = url.match(/messages\/(\w+)\?/)[1];
    return res(200, { id, internalDate: '1700000000000', payload: { headers: [{ name: 'From', value: id + ' <x@' + id + '.com>' }, { name: 'Subject', value: 'S' + id }, { name: 'List-Unsubscribe', value: '<mailto:u@x>' }] } });
  };
  const seen = [];
  const g = new GmailClient({ getToken: () => 'T', fetch, concurrency: 2, backoff: 1 });
  const out = await g.scanHeaders(100, null, r => seen.push(r.id));
  assert.deepEqual(out.map(m => m.id), ['a', 'b', 'c']);
  assert.equal(out[0].listUnsubscribe, true);
  assert.equal(out[0].subject, 'Sa');
  assert.equal(seen.length, 3);
  const gets = urls.filter(u => /messages\/\w+\?/.test(u));
  assert.ok(gets.every(u => u.includes('format=metadata')));
  assert.ok(!urls.some(u => u.includes('format=full')));
  assert.ok(urls.every(u => u.startsWith('https://gmail.googleapis.com/')));
});

test('scanHeaders stops at the maximum', async () => {
  const fetch = async url => url.includes('messages?') ? res(200, { messages: Array.from({ length: 500 }, (_, i) => ({ id: 'm' + i })), nextPageToken: 'more' })
    : res(200, { id: 'x', payload: { headers: [] } });
  const g = new GmailClient({ getToken: () => 'T', fetch, concurrency: 4, backoff: 1, rate: 1000 });
  const out = await g.scanHeaders(30);
  assert.equal(out.length, 30);
});

test('retries on 429 and 503, then succeeds', async () => {
  let n = 0;
  const fetch = async () => { n++; return n === 1 ? res(429, {}) : n === 2 ? res(503, {}) : res(200, { emailAddress: 'a@b.com' }); };
  const g = new GmailClient({ getToken: () => 'T', fetch, backoff: 1 });
  assert.equal((await g.profile()).emailAddress, 'a@b.com');
  assert.equal(n, 3);
});

test('gives up after the retry limit, and reports 401 as ended access', async () => {
  const g = new GmailClient({ getToken: () => 'T', fetch: async () => res(429, {}), backoff: 1, retries: 2, rate: 1000 });
  await assert.rejects(g.profile(), e => e.code === 'rate');
  const g2 = new GmailClient({ getToken: () => 'T', fetch: async () => res(401, {}), backoff: 1 });
  await assert.rejects(g2.profile(), e => e.code === 'auth');
});

test('sends the token as a header only, never in the URL', async () => {
  let seen;
  const g = new GmailClient({ getToken: () => 'SECRET', fetch: async (url, init) => { seen = { url, init }; return res(200, {}); } });
  await g.profile();
  assert.equal(seen.init.headers.Authorization, 'Bearer SECRET');
  assert.ok(!seen.url.includes('SECRET'));
});

test('bodies decodes plain text, falls back to HTML', async () => {
  const fetch = async url => {
    if (url.includes('/p?')) return res(200, { payload: { mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: b64url('Member number: AB123456') } }, { mimeType: 'text/html', body: { data: b64url('<p>ignored</p>') } }] } });
    return res(200, { payload: { mimeType: 'text/html', body: { data: b64url('<p>Rewards number: <b>ZX998877</b></p>') } } });
  };
  const g = new GmailClient({ getToken: () => 'T', fetch, backoff: 1 });
  const texts = await g.bodies(['p', 'h']);
  assert.equal(texts.length, 2);
  assert.equal(DB.findMemberNumber([texts.find(t => t.includes('AB'))]), 'AB123456');
  assert.match(texts.find(t => t.includes('ZX')), /Rewards number:\s+ZX998877/);
});

test('send marks 4xx as definite (safe to retry) and network/5xx as uncertain', async () => {
  const g = n => new GmailClient({ getToken: () => 'T', fetch: async () => { if (n === 0) throw new TypeError('net'); return res(n, {}); } });
  await assert.rejects(g(400).send('r'), e => e.definite === true);
  await assert.rejects(g(403).send('r'), e => e.definite === true);
  await assert.rejects(g(500).send('r'), e => e.definite === false);
  await assert.rejects(g(0).send('r'), e => e.definite === false);
});

test('headers-only mode sends no search query and reads no bodies', async () => {
  const urls = [];
  const fetch = async url => { urls.push(url); return url.includes('messages?') ? res(200, { messages: [{ id: 'a' }] }) : res(200, { id: 'a', payload: { headers: [] } }); };
  const g = new GmailClient({ getToken: () => 'T', fetch, headersOnly: true });
  await g.scanHeaders(10);
  assert.deepEqual(await g.bodies(['a']), []);
  assert.ok(!urls.some(u => u.includes('q=') || u.includes('format=full')));
});

test('all parallel requests together stay under the speed limit', async () => {
  const times = [];
  const fetch = async url => { times.push(Date.now()); return url.includes('messages?') ? res(200, { messages: Array.from({ length: 30 }, (_, i) => ({ id: 'm' + i })) }) : res(200, { id: 'x', payload: { headers: [] } }); };
  const g = new GmailClient({ getToken: () => 'T', fetch, concurrency: 8, rate: 50 });
  const t0 = Date.now();
  await g.scanHeaders(30);
  // 31 requests at 50 per second need at least ~600ms, however many run in parallel.
  assert.ok(Date.now() - t0 >= 550, 'took ' + (Date.now() - t0) + 'ms');
});

test('on 429 it slows down for everyone and honours Retry-After', async () => {
  let n = 0;
  const fetch = async () => { n++; if (n === 1) return { ok: false, status: 429, headers: { get: h => h === 'Retry-After' ? '0.2' : null }, json: async () => ({}) }; return res(200, { emailAddress: 'a@b.com' }); };
  const g = new GmailClient({ getToken: () => 'T', fetch, rate: 40 });
  const t0 = Date.now();
  await g.profile();
  assert.ok(Date.now() - t0 >= 190, 'waited for Retry-After');
  assert.equal(g.rate, 20);
});

test('403 rateLimitExceeded is treated as slow down, not an error', async () => {
  let n = 0;
  const fetch = async () => { n++; return n < 3 ? res(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }) : res(200, { emailAddress: 'a@b.com' }); };
  const g = new GmailClient({ getToken: () => 'T', fetch, backoff: 1, rate: 1000 });
  assert.equal((await g.profile()).emailAddress, 'a@b.com');
});

test('fast scan searches per company and only reads matching emails', async () => {
  const urls = [];
  const fetch = async url => {
    urls.push(decodeURIComponent(url));
    if (url.includes('messages?')) {
      const q = decodeURIComponent(url.match(/q=([^&]*)/)[1]);
      if (q.startsWith('(from:kmart.com.au)')) return res(200, { messages: q.includes('subject:') ? [{ id: 'k9', threadId: 't' }] : [{ id: 'k1', threadId: 't' }, { id: 'k2', threadId: 't' }], resultSizeEstimate: 120 });
      return res(200, { resultSizeEstimate: 0 });
    }
    const id = url.match(/messages\/(\w+)\?/)[1];
    return res(200, { id, internalDate: '1700000000000', payload: { headers: [{ name: 'From', value: 'Kmart <news@kmart.com.au>' }] } });
  };
  const g = new GmailClient({ getToken: () => 'T', fetch, rate: 1000 });
  const out = await g.scanCompanies([{ id: 'kmart', domains: ['kmart.com.au'] }, { id: 'coles', domains: ['coles.com.au', 'liquorland.com.au'] }], 20);
  assert.deepEqual(out.messages.map(m => m.id).sort(), ['k1', 'k2', 'k9']);
  assert.equal(out.estimates.kmart, 120);
  assert.ok(urls.some(u => u.includes('q=(from:coles.com.au OR from:liquorland.com.au) -in:chats')));
  assert.ok(!urls.some(u => u.includes('pageToken')), 'no paging through the whole inbox');
});

test('search refuses to run in limited mode', async () => {
  const g = new GmailClient({ getToken: () => 'T', fetch: async () => res(200, {}), headersOnly: true });
  await assert.rejects(g.search('from:x.com', 5), e => e.code === 'limited');
});

test('ensureLabel reuses an existing label, case-insensitively', async () => {
  const calls = [];
  const g = new GmailClient({ getToken: () => 'T', rate: 1000, fetch: async (url, init) => { calls.push(init.method + ' ' + url); return res(200, { labels: [{ id: 'L9', name: 'deletebot' }] }); } });
  assert.deepEqual(await g.ensureLabel('DeleteBot'), { id: 'L9', created: false });
  assert.ok(!calls.some(c => c.startsWith('POST')));
});

test('ensureLabel creates it when missing', async () => {
  let posted;
  const g = new GmailClient({ getToken: () => 'T', rate: 1000, fetch: async (url, init) => {
    if (init.method === 'POST') { posted = JSON.parse(init.body); return res(200, { id: 'L1' }); }
    return res(200, { labels: [{ id: 'INBOX', name: 'INBOX' }] });
  } });
  assert.deepEqual(await g.ensureLabel('DeleteBot'), { id: 'L1', created: true });
  assert.equal(posted.name, 'DeleteBot');
});

test('ensureFilter reuses a matching filter or creates one that skips the inbox', async () => {
  let posted = null;
  const mk = existing => new GmailClient({ getToken: () => 'T', rate: 1000, fetch: async (url, init) => {
    if (init.method === 'POST') { posted = JSON.parse(init.body); return res(200, { id: 'F2' }); }
    return res(200, { filter: existing });
  } });
  const same = [{ id: 'F1', criteria: { to: 'alex+deletebot@gmail.com' }, action: { addLabelIds: ['L1'], removeLabelIds: ['INBOX'] } }];
  assert.deepEqual(await mk(same).ensureFilter('alex+deletebot@gmail.com', 'L1'), { id: 'F1', created: false });
  assert.equal(posted, null);
  assert.deepEqual(await mk([]).ensureFilter('alex+deletebot@gmail.com', 'L1'), { id: 'F2', created: true });
  assert.deepEqual(posted, { criteria: { to: 'alex+deletebot@gmail.com' }, action: { addLabelIds: ['L1'], removeLabelIds: ['INBOX'] } });
});

test('ensureQueryFilter reuses an identical search filter or creates one that skips the inbox', async () => {
  let posted = null;
  const mk = existing => new GmailClient({ getToken: () => 'T', rate: 1000, fetch: async (url, init) => {
    if (init.method === 'POST') { posted = JSON.parse(init.body); return res(200, { id: 'F3' }); }
    return res(200, { filter: existing });
  } });
  const q = 'subject:("DB-7K2Q9")';
  const same = [{ id: 'F1', criteria: { query: q }, action: { addLabelIds: ['L1'], removeLabelIds: ['INBOX'] } }];
  assert.deepEqual(await mk(same).ensureQueryFilter(q, 'L1'), { id: 'F1', created: false });
  assert.equal(posted, null);
  assert.deepEqual(await mk([]).ensureQueryFilter(q, 'L1'), { id: 'F3', created: true });
  assert.deepEqual(posted, { criteria: { query: q }, action: { addLabelIds: ['L1'], removeLabelIds: ['INBOX'] } });
});

test('no filters yet: Gmail answers 204 with no body, and both filters are still made', async () => {
  const posted = [];
  const g = new GmailClient({ getToken: () => 'T', rate: 1000, fetch: async (url, init) => {
    if (init.method === 'POST') { posted.push(JSON.parse(init.body)); return res(200, { id: 'F' + posted.length }); }
    return { ok: true, status: 204, headers: { get: () => null }, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } };
  } });
  assert.deepEqual(await g.ensureFilter('alex+deletebot@gmail.com', 'L1'), { id: 'F1', created: true });
  assert.deepEqual(await g.ensureQueryFilter('subject:("DB-7K2Q9")', 'L1'), { id: 'F2', created: true });
  assert.equal(posted.length, 2);
});

test('read returns headers in order, text and the Message-ID', async () => {
  const g = new GmailClient({ getToken: () => 'T', rate: 1000, fetch: async () => res(200, { id: 'r1', threadId: 't1', internalDate: '5', payload: {
    mimeType: 'text/plain', headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass' }, { name: 'Message-ID', value: '<a@b.com>' }, { name: 'Subject', value: 'Re: x [DB-7K2Q9]' }],
    body: { data: Buffer.from('We have deleted your data').toString('base64url') } } }) });
  const m = await g.read('r1');
  assert.equal(m.threadId, 't1');
  assert.equal(m.messageId, '<a@b.com>');
  assert.equal(m.headers[0].name, 'Authentication-Results');
  assert.equal(m.text, 'We have deleted your data');
});

test('send puts the message in the given thread', async () => {
  let body;
  const g = new GmailClient({ getToken: () => 'T', fetch: async (u, init) => { body = JSON.parse(init.body); return res(200, { id: 'x' }); } });
  await g.send('RAW', 't123');
  assert.deepEqual(body, { raw: 'RAW', threadId: 't123' });
});
