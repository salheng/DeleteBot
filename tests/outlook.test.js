const test = require('node:test');
const assert = require('node:assert/strict');
global.DB = require('../js/lib.js');
global.DBFind = require('../js/finder.js');
const OutlookClient = require('../js/outlook.js');

function res(status, body, headers) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: n => (headers || {})[n] } };
}
const who = (address, name) => ({ emailAddress: { address, name: name || '' } });

// A pretend Graph mailbox. msgs: [{ id, from, to, subject, date, folder, attach: [names], unsub, isDraft }]
function fakeGraph(msgs, opts) {
  opts = opts || {};
  const calls = [];
  const folders = { sentitems: 'F-SENT', drafts: 'F-DRAFT', deleteditems: 'F-DEL', junkemail: 'F-JUNK' };
  const fetch = async (url, init) => {
    calls.push({ url, init });
    assert.ok(url.startsWith('https://graph.microsoft.com/v1.0/me'), 'only Graph: ' + url);
    assert.equal(init.headers.Authorization, 'Bearer T');
    if (opts.throttleFirst && calls.length === 1) return res(429, { error: { code: 'ApplicationThrottled', message: 'slow down' } }, { 'Retry-After': '0' });
    const u = new URL(url);
    const p = u.pathname.replace('/v1.0/me', '');
    if (p === '' ) return res(200, { mail: null, userPrincipalName: 'Me@Outlook.com' });
    let m;
    if ((m = p.match(/^\/mailFolders\/(\w+)$/))) return res(200, { id: folders[m[1]] });
    if (p === '/messages') {
      const size = opts.pageSize || 1000;
      const skip = +(u.searchParams.get('$skip') || 0);
      const sorted = msgs.slice().sort((a, b) => b.date - a.date);
      const page = sorted.slice(skip, skip + size).map(x => ({
        id: x.id, conversationId: 'c-' + x.id, receivedDateTime: new Date(x.date).toISOString(), sentDateTime: new Date(x.date).toISOString(),
        from: x.from ? who(x.from, x.name) : null, toRecipients: (x.to || ['me@outlook.com']).map(a => who(a)), ccRecipients: [], replyTo: [],
        subject: x.subject || '', hasAttachments: !!(x.attach && x.attach.length), parentFolderId: x.folder ? folders[x.folder] : 'F-INBOX', isDraft: !!x.isDraft
      }));
      const body = { value: page };
      if (skip + size < sorted.length) body['@odata.nextLink'] = 'https://graph.microsoft.com/v1.0/me/messages?$skip=' + (skip + size);
      return res(200, body);
    }
    if ((m = p.match(/^\/messages\/([^/]+)\/attachments$/))) {
      const x = msgs.find(y => y.id === decodeURIComponent(m[1]));
      return res(200, { value: (x.attach || []).map(name => ({ name })) });
    }
    if ((m = p.match(/^\/messages\/([^/]+)$/))) {
      const x = msgs.find(y => y.id === decodeURIComponent(m[1]));
      if (!x) return res(404, { error: { code: 'ErrorItemNotFound' } });
      if (u.searchParams.get('$select') === 'internetMessageHeaders') return res(200, { internetMessageHeaders: x.unsub ? [{ name: 'List-Unsubscribe', value: '<mailto:u@x>' }] : [] });
      if (u.searchParams.get('$select') === 'body') return res(200, { body: { contentType: 'text', content: x.body || '' } });
    }
    if (p === '/sendMail') return opts.sendStatus ? res(opts.sendStatus, {}) : { ok: true, status: 202, json: async () => { throw new Error('no body'); } };
    return res(400, { error: { code: 'BadRequest' } });
  };
  return { fetch, calls };
}

const DAY = 86400000, NOW = Date.UTC(2026, 11, 1);
function mailbox() {
  return [
    { id: 'k1', from: 'news@e.kmart.com.au', name: 'Kmart', subject: 'Big sale this week', date: NOW - DAY, unsub: true },
    { id: 'k2', from: 'orders@kmart.com.au', name: 'Kmart', subject: 'Your order has shipped', date: NOW - 30 * DAY },
    { id: 'k3', from: 'hello@kmart.com.au', name: 'Kmart', subject: 'Welcome to Kmart', date: NOW - 900 * DAY },
    { id: 's1', from: 'me@outlook.com', to: ['leasing@rayre.com.au'], subject: 'Rental application', date: NOW - 400 * DAY, folder: 'sentitems', attach: ['drivers_licence.pdf', 'notes.txt'] },
    { id: 's2', from: 'me@outlook.com', to: ['friend@gmail.com'], subject: 'Photos', date: NOW - 5 * DAY, folder: 'sentitems', attach: ['beach.jpg'] },
    { id: 'r1', from: 'leasing@rayre.com.au', subject: 'Re: Rental application', date: NOW - 399 * DAY },
    { id: 'd1', from: 'me@outlook.com', subject: 'draft', date: NOW, isDraft: true },
    { id: 'j1', from: 'spam@spam.example', subject: 'You won', date: NOW - 2 * DAY, folder: 'junkemail' },
    { id: 'x1', from: 'promo@deleted.example', subject: 'gone', date: NOW - 3 * DAY, folder: 'deleteditems' }
  ];
}

test('parse understands the search words the scan uses', () => {
  const r = OutlookClient.toRec({ id: '1', from: who('a@e.kmart.com.au'), toRecipients: [who('me@x.com')], subject: 'Your order #12 has shipped', receivedDateTime: '2026-01-01T00:00:00Z', parentFolderId: 'I' }, { sentitems: 'S' });
  const t = q => OutlookClient.test(OutlookClient.parse(q), r, []);
  assert.equal(t('(from:kmart.com.au) -in:chats'), true);
  assert.equal(t('from:e.kmart.com.au'), true);
  assert.equal(t('from:mart.com.au'), false, 'a domain only matches whole labels');
  assert.equal(t('from:a@e.kmart.com.au'), true);
  assert.equal(t('(from:coles.com.au OR to:coles.com.au) -in:chats -in:drafts'), false);
  assert.equal(t('from:kmart.com.au subject:(order OR receipt OR "pre-approval")'), true);
  assert.equal(t('from:kmart.com.au subject:(welcome OR password)'), false);
  assert.equal(t('subject:("has shipped")'), true);
  assert.equal(t('subject:("shipped has")'), false);
  assert.equal(t('in:sent'), false);
  assert.equal(t('-in:sent'), true);
  assert.equal(t('subject:ord'), false, 'whole words only');
});

test('lists the mailbox once, newest first, without drafts, Junk or Deleted, and pages through', async () => {
  const g = fakeGraph(mailbox(), { pageSize: 3 });
  const c = new OutlookClient({ getToken: () => 'T', fetch: g.fetch, backoff: 1 });
  const all = await c.search('-in:chats -in:drafts', 100);
  assert.deepEqual(all.ids.map(x => x.id), ['k1', 's2', 'k2', 'r1', 's1', 'k3']);
  const again = await c.search('from:kmart.com.au', 2);
  assert.deepEqual(again.ids.map(x => x.id), ['k1', 'k2']);
  assert.equal(again.estimate, 3, 'estimate counts every match, not just those returned');
  const lists = g.calls.filter(x => /\/messages\?|\$skip/.test(x.url));
  assert.equal(lists.length, 3, 'nine emails at three a page, listed once for both searches');
  assert.ok(lists[0].url.includes('$top=') && lists[0].url.includes('$select='));
  assert.ok(!g.calls.some(x => /body|attachments/.test(x.url)), 'no email opened for plain searches');
});

test('filename: looks at attachment names only for sent emails with attachments', async () => {
  const g = fakeGraph(mailbox());
  const c = new OutlookClient({ getToken: () => 'T', fetch: g.fetch, backoff: 1 });
  const r = await c.search(DBFind.SIGNALS[0].q, 300);
  assert.deepEqual(r.ids.map(x => x.id), ['s1']);
  const looked = g.calls.filter(x => x.url.includes('/attachments')).map(x => x.url);
  assert.equal(looked.length, 2, 'only s1 and s2 (sent, with attachments)');
  const m = await c.meta('s1', true);
  assert.deepEqual(m.attachments, ['drivers_licence.pdf', 'notes.txt']);
  assert.equal(m.sent, true);
  assert.equal(g.calls.filter(x => x.url.includes('/attachments')).length, 2, 'names are remembered, not fetched twice');
});

test('unsubscribe links are checked once per sending address', async () => {
  const msgs = mailbox().concat([{ id: 'k4', from: 'news@e.kmart.com.au', name: 'Kmart', subject: 'Another sale', date: NOW - 2 * DAY, unsub: true }]);
  const g = fakeGraph(msgs);
  const c = new OutlookClient({ getToken: () => 'T', fetch: g.fetch, backoff: 1 });
  assert.equal((await c.headerRecord('k1')).listUnsubscribe, true);
  assert.equal((await c.headerRecord('k4')).listUnsubscribe, true);
  assert.equal((await c.headerRecord('k2')).listUnsubscribe, false);
  assert.equal(g.calls.filter(x => x.url.includes('internetMessageHeaders')).length, 2);
  await assert.rejects(c.meta('nope'), e => e.status === 404);
});

test('profile uses mail, or the sign-in name for personal accounts', async () => {
  const g = fakeGraph([]);
  const c = new OutlookClient({ getToken: () => 'T', fetch: g.fetch, backoff: 1 });
  assert.deepEqual(await c.profile(), { emailAddress: 'me@outlook.com' });
});

test('waits when Microsoft says so (429 with Retry-After), then carries on', async () => {
  const g = fakeGraph(mailbox(), { throttleFirst: true });
  const c = new OutlookClient({ getToken: () => 'T', fetch: g.fetch, backoff: 1 });
  const r = await c.search('from:kmart.com.au', 10);
  assert.equal(r.ids.length, 3);
  assert.equal(c.stats.slowdowns, 1);
  assert.deepEqual(Object.keys(c.stats.reasons), ['429 ApplicationThrottled']);
});

test('a list page that keeps timing out (504) is asked for again in smaller pieces', async () => {
  const g = fakeGraph(mailbox());
  const seen = [];
  const fetch = async (url, init) => {
    if (/\/messages\?/.test(url)) { seen.push(url); if (/\$top=1000/.test(url)) return res(504, { error: { code: 'GatewayTimeout' } }); }
    return g.fetch(url, init);
  };
  const c = new OutlookClient({ getToken: () => 'T', fetch, backoff: 1, retries: 1 });
  const r = await c.search('from:kmart.com.au', 10);
  assert.equal(r.ids.length, 3);
  assert.ok(seen.some(u => u.includes('$top=250')), 'asked again with $top=250');
});

test('never more than four requests at once', async () => {
  let now = 0, most = 0;
  const msgs = Array.from({ length: 40 }, (_, i) => ({ id: 'm' + i, from: 'a' + i + '@shop' + i + '.com', subject: 'x', date: NOW - i * DAY, unsub: true }));
  const g = fakeGraph(msgs);
  const slow = async (url, init) => { now++; most = Math.max(most, now); await new Promise(r => setTimeout(r, 2)); try { return await g.fetch(url, init); } finally { now--; } };
  const c = new OutlookClient({ getToken: () => 'T', fetch: slow, backoff: 1, concurrency: 8 });
  await Promise.all(msgs.map(m => c.headerRecord(m.id)));
  assert.ok(most <= 4, 'peak was ' + most);
});

test('401 ends the scan with an auth error; 403 is a permission error', async () => {
  const c = new OutlookClient({ getToken: () => 'T', fetch: async () => res(401, {}), backoff: 1 });
  await assert.rejects(c.search('from:a.com', 1), e => e.code === 'auth');
  const d = new OutlookClient({ getToken: () => 'T', fetch: async () => res(403, {}), backoff: 1 });
  await assert.rejects(d.profile(), e => e.code === 'scope');
});

test('scanCompanies finds a company on our list with a few reads', async () => {
  const g = fakeGraph(mailbox());
  const c = new OutlookClient({ getToken: () => 'T', fetch: g.fetch, backoff: 1 });
  const seen = [];
  const out = await c.scanCompanies([{ id: 'kmart', domains: ['kmart.com.au'] }, { id: 'coles', domains: ['coles.com.au'] }], 3, null, r => seen.push(r.id));
  assert.equal(out.estimates.kmart, 3);
  assert.equal(out.estimates.coles, undefined);
  assert.deepEqual(seen.sort(), ['k1', 'k2', 'k3']);
});

test('scanBySender accounts for every email and counts each sender', async () => {
  const g = fakeGraph(mailbox());
  const c = new OutlookClient({ getToken: () => 'T', fetch: g.fetch, backoff: 1 });
  const user = { email: 'me@outlook.com' };
  const r = await c.scanBySender({
    keysOf: rec => DBFind.partyKeys(rec, user).map(k => k.key),
    queryFor: key => DBFind.queryFor(key, []),
    signals: DBFind.SIGNALS, workers: 4
  });
  assert.equal(r.total, 6);
  assert.equal(r.accounted, 6);
  assert.equal(r.complete, true);
  assert.equal(r.counts['kmart.com.au'], 3);
  assert.equal(r.counts['rayre.com.au'], 2, 'the sent application and the reply');
});

test('send posts the MIME message as standard base64 and treats 202 as sent', async () => {
  const g = fakeGraph([]);
  const c = new OutlookClient({ getToken: () => 'T', fetch: g.fetch });
  const raw = DB.rawForGmail('privacy@kmart.com.au', 'Delete my data ✓', 'Hi there', { replyTo: ['me@outlook.com'] });
  await c.send(raw);
  const call = g.calls.find(x => x.url.endsWith('/sendMail'));
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['Content-Type'], 'text/plain');
  assert.match(call.init.body, /^[A-Za-z0-9+/]+=*$/);
  const mime = Buffer.from(call.init.body, 'base64').toString('utf8');
  assert.match(mime, /^To: privacy@kmart\.com\.au\r\n/);
  assert.match(mime, /Reply-To: me@outlook\.com/);
});

test('send: a refusal can be retried, an unclear failure cannot', async () => {
  const refused = new OutlookClient({ getToken: () => 'T', fetch: fakeGraph([], { sendStatus: 400 }).fetch });
  await assert.rejects(refused.send(DB.rawForGmail('a@b.com', 's', 'b')), e => e.definite === true);
  const unclear = new OutlookClient({ getToken: () => 'T', fetch: fakeGraph([], { sendStatus: 503 }).fetch });
  await assert.rejects(unclear.send(DB.rawForGmail('a@b.com', 's', 'b')), e => e.definite === false && /Sent Items/.test(e.message));
  const offline = new OutlookClient({ getToken: () => 'T', fetch: async () => { throw new TypeError('offline'); } });
  await assert.rejects(offline.send(DB.rawForGmail('a@b.com', 's', 'b')), e => e.definite === false);
});

test('the shared send queue never sends twice through Outlook', async () => {
  const g = fakeGraph([], { sendStatus: 503 });
  const c = new OutlookClient({ getToken: () => 'T', fetch: g.fetch });
  const q = new DB.SendQueue([{ key: 'DB-AAAAA' }], () => c.send(DB.rawForGmail('a@b.com', 's', 'b')));
  await q.run();
  await q.run();
  assert.equal(g.calls.filter(x => x.url.endsWith('/sendMail')).length, 1);
  assert.equal(q.counts().unknown, 1);
});

test('picker: provider guessed from the address, and compose links per provider', () => {
  assert.equal(DB.providerFor('a@gmail.com'), 'gmail');
  assert.equal(DB.providerFor('a@hotmail.com.au'), 'outlook');
  assert.equal(DB.providerFor('a@outlook.com'), 'outlook');
  assert.equal(DB.providerFor('a@live.com.au'), 'outlook');
  assert.equal(DB.providerFor('a@yahoo.com.au'), 'yahoo');
  assert.equal(DB.providerFor('a@ymail.com'), 'yahoo');
  assert.equal(DB.providerFor('a@icloud.com'), 'app');
  assert.equal(DB.providerFor('a@bigpond.com'), 'app');
  assert.equal(DB.providerFor('a@gmail.com.evil.example'), 'app');
  const body = 'Hi,\n\nPlease delete & stop.\n\nThanks';
  const y = new URL(DB.composeHref('yahoo', 'privacy@kmart.com.au', 'Delete my data', body));
  assert.equal(y.origin, 'https://compose.mail.yahoo.com');
  assert.equal(y.searchParams.get('body'), body);
  assert.equal(y.searchParams.get('to'), 'privacy@kmart.com.au');
  const o = new URL(DB.composeHref('outlook', 'privacy@kmart.com.au', 'Line\r\nBcc: x@y.com', body));
  assert.equal(o.origin, 'https://outlook.live.com');
  assert.ok(!/[\r\n]/.test(o.searchParams.get('subject')), 'no line breaks in the subject');
  assert.equal(new URL(DB.composeHref('gmail', 'p@k.com', 's', 'b')).searchParams.get('su'), 's');
  assert.match(DB.composeHref('app', 'p@k.com', 's', 'b'), /^mailto:p@k\.com\?/);
  assert.equal(DB.composeHref('yahoo', 'not an email', 's', 'b'), '');
});

test('odd search words never throw, and a query left with nothing matches nothing', () => {
  const r = OutlookClient.toRec({ id: '1', from: who('a@kmart.com.au'), toRecipients: [who('me@x.com')], subject: 'Big sale', receivedDateTime: '2026-01-01T00:00:00Z', parentFolderId: 'I' }, { sentitems: 'S' });
  const t = q => OutlookClient.test(OutlookClient.parse(q), r, []);
  for (const q of ['-', 'x -', ') a', 'OR', '()', 'OR OR', 'subject:', '- )', '((']) assert.doesNotThrow(() => OutlookClient.parse(q), q);
  assert.equal(t('-'), false, 'a lone minus matches nothing');
  assert.equal(t('OR'), false);
  assert.equal(t('()'), false);
  assert.equal(t(''), false, 'an empty query matches nothing');
  assert.equal(t('sale -'), true, 'a trailing minus is ignored');
  assert.equal(t(') from:coles.com.au'), false, 'a stray ) does not hide the words after it');
  assert.equal(t(') from:kmart.com.au'), true);
  assert.equal(t('OR from:coles.com.au'), false, 'OR at the edge adds no match-all branch');
  assert.equal(t('from:coles.com.au OR ()'), false);
  assert.equal(t('-in:chats -in:drafts'), true, 'the whole-mailbox search still matches');
});

test('an address field holding more than one address, or junk, becomes no address', () => {
  const r = OutlookClient.toRec({ id: '1', from: who('evil@x.com, ceo@bank.com.au', 'CEO'), toRecipients: [who('me@x.com'), who('a?cc=b@c.com')], subject: 's', receivedDateTime: '2026-01-01T00:00:00Z', parentFolderId: 'I' }, { sentitems: 'S' });
  assert.equal(r.fromAddr, '');
  assert.equal(r.from, '');
  assert.deepEqual(r.toAddrs, ['me@x.com']);
  const n = OutlookClient.toRec({ id: '2', from: who('Hi@Shop.com', 'Shop\u0000\u0007\u001b\u007fName'), toRecipients: [], subject: 's', receivedDateTime: '2026-01-01T00:00:00Z', parentFolderId: 'I' }, { sentitems: 'S' });
  assert.equal(n.from, '"Shop Name" <hi@shop.com>');
});

test('a long Retry-After is capped at two minutes; a stopped scan stops waiting at once', async () => {
  let n = 0;
  const fetch = async () => (++n === 1 ? res(429, { error: { code: 'TooMany' } }, { 'Retry-After': '86400' }) : res(200, { mail: 'a@b.com' }));
  const c = new OutlookClient({ getToken: () => 'T', fetch, backoff: 1 });
  const ac = new AbortController();
  const p = c.call('https://graph.microsoft.com/v1.0/me', { method: 'GET' }, ac.signal);
  await new Promise(r => setTimeout(r, 20));
  assert.ok(c.pausedUntil - Date.now() <= 120000 && c.pausedUntil - Date.now() > 100000, 'paused about two minutes, not a day');
  ac.abort();
  await assert.rejects(p, e => e.code === 'stopped');
  const already = new AbortController(); already.abort();
  await assert.rejects(c.call('https://graph.microsoft.com/v1.0/me', { method: 'GET' }, already.signal), e => e.code === 'stopped');
});

test('Microsoft sign-in: the return page is found with or without .html, and the answer is read from the # part', () => {
  const M = require('../js/mslogin.js');
  const redirect = 'https://deletebot.example/ms-done.html';
  assert.ok(M.isReturn('https://deletebot.example/ms-done.html#code=1&state=s', redirect));
  assert.ok(M.isReturn('https://deletebot.example/ms-done#code=1&state=s', redirect), 'Cloudflare drops .html');
  assert.ok(!M.isReturn('https://evil.example/ms-done.html#code=1', redirect), 'other sites never count');
  assert.ok(!M.isReturn('https://deletebot.example/ms-done.html.evil#x', redirect));
  assert.ok(!M.isReturn('https://deletebot.example/other.html', redirect));
  assert.ok(!M.isReturn('not a url', redirect));
  const a = M.answerFrom('https://deletebot.example/ms-done#code=C1&state=S1');
  assert.equal(a.get('code'), 'C1'); assert.equal(a.get('state'), 'S1');
  const e = M.answerFrom('https://deletebot.example/ms-done.html?error=access_denied&state=S2');
  assert.equal(e.get('error'), 'access_denied');
  assert.equal(M.explain('access_denied', 'AADSTS65004: User declined to consent'), 'denied', 'declining is not an admin block');
  assert.equal(M.explain('access_denied', 'AADSTS90094: Admin approval required'), 'admin');
});
