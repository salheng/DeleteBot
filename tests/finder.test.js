const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('../js/lib.js');
global.DB = DB;
const F = require('../js/finder.js');
const GmailClient = require('../js/gmail.js');
const FakeBox = require('../js/fakebox.js');
const { buildInbox, DAY } = require('./fixtures/inbox.js');

const NOW = Date.parse('2026-12-14T00:00:00Z');

async function scan(opts = {}) {
  const { user, messages } = buildInbox(NOW, opts);
  const log = [];
  const box = new FakeBox(messages, { email: user.email, log });
  const g = new GmailClient({ getToken: () => 'T', fetch: box.fetch, rate: 1e6, backoff: 1 });
  const senders = {}, recs = [];
  const progress = [];
  const out = await g.scanBySender({
    keysOf: rec => F.partyKeys(rec, user).map(k => k.key),
    queryFor: F.queryFor,
    signals: F.SIGNALS,
    onRecord: rec => { recs.push(rec); F.addRecord(senders, rec, user); },
    onProgress: p => progress.push(p)
  });
  return { out, senders, recs, log, box, user, messages, progress };
}

test('by-sender scan accounts for every email, inbox and Sent, without reading each one', async () => {
  const r = await scan();
  const real = r.messages.filter(m => !m.draft).length;
  assert.equal(r.out.total, real);
  assert.equal(r.out.accounted, real, 'every email accounted for');
  assert.equal(r.out.complete, true);
  const gets = r.log.filter(l => /^GET messages\/m\d+/.test(l)).length;
  assert.ok(gets < real / 4, 'read far fewer emails than exist: ' + gets + ' of ' + real);
  assert.ok(r.progress.some(p => p.phase === 'senders') && r.progress.at(-1).phase === 'done');
  // Shared domains grouped by full address, businesses by domain.
  assert.ok(r.senders['sam.nguyen@gmail.com'] && r.senders['priya.r@outlook.com']);
  assert.ok(!r.senders['gmail.com']);
  assert.ok(r.senders['harbourside-realty.com.au'] && r.senders['kmart.com.au']);
  // Never reads attachments, only their names.
  assert.ok(!r.log.some(l => /attachments\//.test(l)));
});

test('a stopped scan says how far it got and is not complete', async () => {
  const { user, messages } = buildInbox(NOW);
  const box = new FakeBox(messages, { email: user.email });
  const g = new GmailClient({ getToken: () => 'T', fetch: box.fetch, rate: 1e6, backoff: 1 });
  let last = null, reads = 0;
  await assert.rejects(g.scanBySender({
    keysOf: rec => F.partyKeys(rec, user).map(k => k.key), queryFor: F.queryFor, signals: [],
    onRecord: () => { if (++reads === 20) g.stop(); }, onProgress: p => { last = p; }
  }), e => e.code === 'stopped');
  assert.ok(last.accounted > 0 && last.accounted < last.total);
});

test('finds the planted old businesses and gets the defaults right', async () => {
  const r = await scan();
  const j = k => F.judge(r.senders[k], NOW);

  const rental = j('harbourside-realty.com.au');
  assert.equal(rental.kind, 'business'); assert.equal(rental.type.id, 'rental');
  assert.equal(rental.choice, 'delete', 'finished rental application');
  assert.ok(rental.docs.filter(d => d.found).map(d => d.label).includes('ID copies'));
  assert.ok(rental.docs.some(d => d.label === 'References' && !d.found), 'may hold, shown differently');
  assert.match(F.evidence(r.senders['harbourside-realty.com.au']), /^You sent 3 attachments in March 2016, including ‘.*licence.*’\.$/);

  const broker = j('clearpath-mortgages.com.au');
  assert.equal(broker.type.id, 'broker'); assert.equal(broker.choice, 'delete');
  assert.equal(F.pickAddress(r.senders['clearpath-mortgages.com.au']), 'admin@clearpath-mortgages.com.au', 'shared address before staff');

  const employer = j('brightworks.com.au');
  assert.equal(employer.type.id, 'employer'); assert.equal(employer.choice, 'strip', 'ended job: strip it back');

  const recruiter = j('talentbridge.com.au');
  assert.equal(recruiter.type.id, 'job'); assert.equal(recruiter.choice, 'delete');

  assert.equal(j('seabreezehotel.com.au').type.id, 'hotel');
  assert.equal(j('seabreezehotel.com.au').choice, 'delete', 'past hotel stay');
  assert.equal(j('oakfieldrealty.com.au').choice, 'delete', 'rejected rental');
  assert.equal(j('oakfieldrealty.com.au').turnedDown, true);
  assert.equal(j('northgateproperty.com.au').choice, 'skip', 'current landlord');
  const doc = j('parkviewmedical.com.au');
  assert.equal(doc.type.id, 'medical'); assert.equal(doc.choice, 'skip');
  assert.equal(doc.reason, 'They may have to keep these records by law.');

  assert.equal(j('sam.nguyen@gmail.com').kind, 'person', 'friend is a person');
  assert.equal(j('priya.r@outlook.com').kind, 'person');
  const joe = j('joesplumbing.services@gmail.com');
  assert.equal(joe.kind, 'notsure'); assert.equal(joe.choice, null, 'not sure: nothing selected');
  assert.equal(j('shop7-store.com.au').kind, 'newsletter');
});

test('never picks a no-reply address and never guesses one', () => {
  const s = { addresses: { 'no-reply@x.com.au': { received: 9, sentTo: 0, replyTo: 0 } } };
  assert.equal(F.pickAddress(s), '');
  const t = { addresses: { 'jo@x.com.au': { received: 2, sentTo: 1, replyTo: 0 }, 'noreply@x.com.au': { received: 9, sentTo: 0, replyTo: 0 }, 'info@x.com.au': { received: 1, sentTo: 0, replyTo: 0 } } };
  assert.equal(F.pickAddress(t), 'info@x.com.au');
  assert.equal(F.pickAddress({ addresses: { 'jo@x.com.au': { received: 2, sentTo: 1, replyTo: 0 } } }), 'jo@x.com.au', 'staff only when no shared one');
});

test('forgotten-business emails: right wording per type, no numbers, asks about copies and outside systems', async () => {
  const r = await scan();
  const user = { name: 'Alex Nguyen', email: 'alex@example.com' };
  for (const [key, word] of [['harbourside-realty.com.au', 'renting a property'], ['clearpath-mortgages.com.au', 'about a loan'], ['brightworks.com.au', 'employment records'], ['talentbridge.com.au', 'about a job']]) {
    const s = r.senders[key], jd = F.judge(s, NOW);
    const body = F.draftForgotten(s, jd, jd.choice === 'skip' ? 'strip' : jd.choice, user);
    assert.ok(body.includes(word), key + ' wording');
    assert.ok(body.includes('email inboxes, shared drives'), 'copies in inboxes and drives');
    assert.ok(/another service/.test(body), 'outside systems');
    assert.ok(/what you’re keeping, why, and until when/.test(body));
    assert.ok(!/\d{4,}/.test(body.replace(/20\d\d|19\d\d/g, '')), 'no numbers from documents');
    assert.ok(!/breaking the law|illegal|must delete/i.test(body));
  }
  const rental = F.draftForgotten(r.senders['harbourside-realty.com.au'], F.judge(r.senders['harbourside-realty.com.au'], NOW), 'delete', user);
  assert.ok(rental.includes('around March 2016') && rental.includes('copies of my ID'));
});

test('display names never contain a link or address', () => {
  assert.equal(F.displayName({ names: { 'info@smith.com.au': 1 }, domain: 'smith-realty.com.au', shared: false, key: 'smith-realty.com.au' }), 'Smith Realty');
  assert.equal(F.displayName({ names: { 'Visit www.x.com': 1 }, domain: 'x.com', shared: false, key: 'x.com' }), 'X');
  assert.equal(F.displayName({ names: { 'Ray Smith Realty': 1 }, domain: 'rsr.com.au', shared: false, key: 'rsr.com.au' }), 'Ray Smith Realty');
});

test('breach notes: verified only, by domain only, latest year, count of earlier', () => {
  const hibp = [
    { Name: 'Acme', Title: 'Acme', Domain: 'acme.com.au', BreachDate: '2024-05-01', IsVerified: true, DataClasses: ['Email addresses', 'Names'] },
    { Name: 'Acme2019', Title: 'Acme', Domain: 'acme.com.au', BreachDate: '2019-02-01', IsVerified: true, DataClasses: ['Passwords'] },
    { Name: 'Fake', Domain: 'fake.com', BreachDate: '2023-01-01', IsVerified: true, IsFabricated: true },
    { Name: 'Unverified', Domain: 'unv.com', BreachDate: '2023-01-01', IsVerified: false },
    { Name: 'Stealer', Domain: 'st.com', BreachDate: '2023-01-01', IsVerified: true, IsStealerLog: true },
    { Name: 'Spam', Domain: 'sp.com', BreachDate: '2023-01-01', IsVerified: true, IsSpamList: true },
    { Name: 'Sens', Domain: 'se.com', BreachDate: '2023-01-01', IsVerified: true, IsSensitive: true },
    { Name: 'Gm', Domain: 'gmail.com', BreachDate: '2023-01-01', IsVerified: true }
  ];
  const au = [{ company: 'Bigco', domains: ['bigco.com.au', 'bigco.com'], breachDate: '2022-09-22', dataTypes: ['Names'], officialNotice: 'https://www.bigco.com.au/notice', checkedOn: '2026-12-14' },
    { company: 'NoSource', domains: ['ns.com'], breachDate: '2022-09-22', officialNotice: '' }];
  const idx = F.breachIndex(hibp, au);
  const a = F.breachFor(['acme.com.au'], idx);
  assert.equal(a.label, 'Breached in 2024 (and 1 earlier)');
  assert.deepEqual(a.latest.classes, ['Email addresses', 'Names']);
  assert.equal(F.breachFor(['mail.acme.com.au'], idx).label, 'Breached in 2024 (and 1 earlier)', 'subdomain of the same site');
  for (const d of ['fake.com', 'unv.com', 'st.com', 'sp.com', 'se.com', 'gmail.com', 'ns.com', 'acme.com', 'nothing.com']) assert.equal(F.breachFor([d], idx), null, d);
  assert.equal(F.breachFor(['bigco.com'], idx).label, 'Breached in 2022');
  assert.equal(F.breachFor(['x.com'], null), null, 'list not loaded: no labels');
});

test('initials tiles: stable, two letters, readable colours', () => {
  const a = F.tile('Harbourside Realty'), b = F.tile('Harbourside Realty');
  assert.deepEqual(a, b);
  assert.equal(a.initials, 'HR');
  assert.equal(F.tile('The Seabreeze Hotel').initials, 'SH');
  assert.equal(F.tile('kmart').initials, 'KM');
  function lum(hex) { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; }
  for (let i = 0; i < 200; i++) {
    const t = F.tile('Business ' + i), L1 = lum(t.bg), L2 = lum(t.fg);
    assert.ok((Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05) >= 4.5, 'contrast ' + t.bg);
  }
});

test('live find lines only describe real finds', async () => {
  const r = await scan();
  assert.equal(F.findLine(r.senders['harbourside-realty.com.au'], F.judge(r.senders['harbourside-realty.com.au'], NOW).type), 'Found ID you sent with a rental application in 2016');
  assert.equal(F.findLine(r.senders['seabreezehotel.com.au'], F.judge(r.senders['seabreezehotel.com.au'], NOW).type), 'Found a hotel booking from 2019');
  assert.equal(F.findLine(r.senders['kmart.com.au'], null), '');
});

test('a staff member\'s name is replaced by the business name', () => {
  assert.equal(F.displayName({ names: { 'Ken Lee': 3 }, domain: 'brightline-mortgages.com.au', shared: false, key: 'brightline-mortgages.com.au' }), 'Brightline Mortgages');
  assert.equal(F.displayName({ names: { 'Harbourview Realty': 2 }, domain: 'harbourview-realty.com.au', shared: false, key: 'harbourview-realty.com.au' }), 'Harbourview Realty');
});

test('names come from the main domain, not a mail subdomain', () => {
  assert.equal(F.displayName({ names: { 'Shop 7': 3 }, domain: 'mail.shop7-store.com.au', shared: false, key: 'shop7-store.com.au' }), 'Shop 7');
  assert.equal(F.displayName({ names: { 'Ken Lee': 1 }, domain: 'e.brightline-mortgages.com.au', shared: false, key: 'brightline-mortgages.com.au' }), 'Brightline Mortgages');
});

test('one unreadable email or bad search does not stop the scan', async () => {
  const { buildInbox } = require('./fixtures/inbox.js');
  const FakeBox = require('../js/fakebox.js');
  const GmailClient = require('../js/gmail.js');
  const NOW2 = Date.now();
  const inbox = buildInbox(NOW2, { newsletters: 10, perNewsletter: 3 });
  const box = new FakeBox(inbox.messages, { email: 'alex@example.com' });
  const gone = inbox.messages[5].id;
  const handle = box.handle.bind(box);
  box.handle = (m, url, body) => {
    if (url.includes('/messages/' + gone + '?')) return { ok: false, status: 404, headers: { get: () => null }, json: () => Promise.resolve({ error: { status: 'NOT_FOUND' } }) };
    if (/q=.*kmart/.test(decodeURIComponent(url))) return { ok: false, status: 400, headers: { get: () => null }, json: () => Promise.resolve({ error: { status: 'INVALID_ARGUMENT' } }) };
    return handle(m, url, body);
  };
  const c = new GmailClient({ getToken: () => 't', fetch: box.fetch, rate: 10000, retries: 0 });
  const senders = {};
  const r = await c.scanBySender({ keysOf: rec => F.partyKeys(rec, inbox.user).map(k => k.key), queryFor: F.queryFor, signals: F.SIGNALS,
    onRecord: rec => F.addRecord(senders, rec, inbox.user) });
  assert.equal(r.complete, true);
  assert.equal(r.accounted, r.total);
  assert.ok(senders['harbourside-realty.com.au'], 'still finds the planted rental');
});

test('a sender key with nothing searchable gives no query', () => {
  assert.equal(F.queryFor(';:'), '');
});

test('searches include the other web addresses a business uses', () => {
  assert.equal(F.queryFor('kmart.com.au', ['e.kmart.com.au']), '(from:kmart.com.au OR to:kmart.com.au OR from:e.kmart.com.au OR to:e.kmart.com.au) -in:chats -in:drafts');
  assert.equal(F.queryFor('kmart.com.au', ['kmart.com.au']), '(from:kmart.com.au OR to:kmart.com.au) -in:chats -in:drafts');
  const s = { key: 'kmart.com.au', shared: false, addresses: { 'news@e.kmart.com.au': { sentTo: 0 }, 'help@kmart.com.au': { sentTo: 0 } } };
  assert.deepEqual(F.hostsOf(s), ['e.kmart.com.au']);
  assert.deepEqual(F.hostsOf({ key: 'sam@gmail.com', shared: true, addresses: { 'sam@gmail.com': {} } }), []);
});

test('bulk mail skips the extra reads, everything else keeps them', async () => {
  const { buildInbox } = require('./fixtures/inbox.js');
  const FakeBox = require('../js/fakebox.js');
  const GmailClient = require('../js/gmail.js');
  const inbox = buildInbox(Date.now(), { newsletters: 60, perNewsletter: 4 });
  async function run(withBulk) {
    const box = new FakeBox(inbox.messages, { email: 'alex@example.com' });
    const c = new GmailClient({ getToken: () => 't', fetch: box.fetch, rate: 10000 });
    const senders = {};
    const r = await c.scanBySender({ keysOf: rec => F.partyKeys(rec, inbox.user).map(k => k.key),
      queryFor: k => F.queryFor(k, F.hostsOf(senders[k])), signals: F.SIGNALS,
      needsHistory: withBulk ? k => !F.isBulk(senders[k]) : undefined,
      onRecord: rec => F.addRecord(senders, rec, inbox.user) });
    return { r, reads: c.stats.reads, senders };
  }
  const plain = await run(false), bulk = await run(true);
  assert.equal(bulk.r.complete, true);
  assert.ok(bulk.r.bulk >= 50, 'newsletters counted as bulk: ' + bulk.r.bulk);
  assert.ok(bulk.reads < plain.reads * 0.75, 'fewer reads: ' + bulk.reads + ' vs ' + plain.reads);
  assert.equal(bulk.r.notCovered, 0);
  // The planted businesses are judged the same either way.
  const NOW = Date.now();
  for (const k of ['harbourside-realty.com.au', 'clearpath-mortgages.com.au', 'brightworks.com.au', 'talentbridge.com.au', 'seabreezehotel.com.au', 'northgateproperty.com.au', 'parkviewmedical.com.au', 'oakfieldrealty.com.au']) {
    assert.equal(F.judge(bulk.senders[k], NOW).choice, F.judge(plain.senders[k], NOW).choice, k);
    assert.equal(F.isBulk(bulk.senders[k]), false, k + ' is not bulk');
  }
});

test('after Gmail asks us to slow down, the speed climbs back to the limit', () => {
  const GmailClient = require('../js/gmail.js');
  const c = new GmailClient({ getToken: () => 't', fetch: () => null, rate: 35 });
  const realNow = Date.now; let t = 1e9; Date.now = () => t;
  try {
    for (let i = 0; i < 6; i++) c.slowDown(null, 0);
    assert.equal(c.rate, 17.5, 'a burst of complaints counts once');
    for (let i = 0; i < 5; i++) { t += 1500; c.slowDown(null, 0); }
    assert.equal(c.rate, 3, 'separate complaints keep halving, down to the floor');
    assert.equal(c.stats.slowestRate, 3);
    for (let i = 0; i < 9; i++) c.noteOk();
    assert.equal(c.rate, 3, 'not before 10 in a row');
    for (let i = 0; i < 200; i++) c.noteOk();
    assert.equal(c.rate, 35, 'back to the limit, never above it');
    // Gmail named a time to wait until: wait exactly that long.
    t += 5000; const before = c.stats.pausedMs;
    c.slowDown(null, 0, t + 20000);
    assert.equal(c.pausedUntil, t + 20250);
    assert.equal(c.stats.penalties, 1);
    assert.equal(c.stats.pausedMs - before, 20250, 'pause time counted once');
    c.slowDown(null, 0, t + 10000);
    assert.equal(c.pausedUntil, t + 20250, 'an earlier time never shortens the pause');
  } finally { Date.now = realNow; }
});

test('a "Retry after" time in Gmail\'s message is waited out, and the message is recorded without the time', async () => {
  const GmailClient = require('../js/gmail.js');
  let calls = 0; const times = [];
  const until = new Date(Date.now() + 400).toISOString();
  const fetch = async () => {
    calls++; times.push(Date.now());
    if (calls === 1) return { ok: false, status: 403, headers: { get: () => null },
      json: async () => ({ error: { message: 'User-rate limit exceeded.  Retry after ' + until, errors: [{ reason: 'rateLimitExceeded' }] } }) };
    return { ok: true, status: 200, json: async () => ({ messages: [], resultSizeEstimate: 0 }) };
  };
  const c = new GmailClient({ getToken: () => 't', fetch, rate: 1000 });
  await c.search('from:x.com', 10);
  assert.equal(calls, 2);
  assert.ok(times[1] >= Date.parse(until), 'second try waited until Gmail\'s time');
  assert.equal(c.stats.penalties, 1);
  assert.equal(c.stats.message, 'User-rate limit exceeded.  Retry after [time]');
});

test('with Gmail-style ids, dates come from the ids once proven, with the same judgements and far fewer reads', async () => {
  const { buildInbox } = require('./fixtures/inbox.js');
  const FakeBox = require('../js/fakebox.js');
  const GmailClient = require('../js/gmail.js');
  const NOW = Date.now();
  const inbox = buildInbox(NOW, { newsletters: 300, perNewsletter: 6 });
  // Ids like Gmail's: arrival time in hex, then a counter.
  inbox.messages.forEach((m, i) => { m.id = Math.round(m.date).toString(16).padStart(11, '0') + (i % 0xfffff).toString(16).padStart(5, '0'); });
  async function run(useIds) {
    const box = new FakeBox(inbox.messages, { email: 'alex@example.com' });
    const c = new GmailClient({ getToken: () => 't', fetch: box.fetch, rate: 1e5 });
    const senders = {};
    const r = await c.scanBySender({ keysOf: rec => F.partyKeys(rec, inbox.user).map(k => k.key),
      queryFor: k => F.queryFor(k, F.hostsOf(senders[k])), signals: F.SIGNALS, needsHistory: k => !F.isBulk(senders[k]),
      onDates: useIds ? (k, lo, hi) => { const s = senders[k]; if (s) { s.first = s.first ? Math.min(s.first, lo) : lo; s.last = Math.max(s.last, hi); } } : undefined,
      onRecord: rec => F.addRecord(senders, rec, inbox.user) });
    return { r, reads: c.stats.reads, senders };
  }
  const plain = await run(false), ids = await run(true);
  assert.equal(ids.r.complete, true);
  assert.ok(ids.r.idCheck.n >= 40 && ids.r.idCheck.ok === ids.r.idCheck.n, 'ids checked against real dates');
  assert.ok(ids.r.datedByIds > 0, 'some senders dated from ids');
  assert.ok(ids.reads <= plain.reads, 'no more reads: ' + ids.reads + ' vs ' + plain.reads);
  for (const k of Object.keys(plain.senders)) {
    const a = F.judge(plain.senders[k], NOW), b = F.judge(ids.senders[k], NOW);
    assert.equal(b.choice, a.choice, k + ' choice');
    assert.equal(b.kind, a.kind, k + ' kind');
  }
});

test('ids that don\'t match real dates are never used for dates', async () => {
  const { buildInbox } = require('./fixtures/inbox.js');
  const FakeBox = require('../js/fakebox.js');
  const GmailClient = require('../js/gmail.js');
  const inbox = buildInbox(Date.now(), { newsletters: 100, perNewsletter: 4 });
  inbox.messages.forEach((m, i) => { m.id = (0x10000000000 + i * 977).toString(16).padStart(11, '0') + '00000'; });
  const box = new FakeBox(inbox.messages, { email: 'alex@example.com' });
  const c = new GmailClient({ getToken: () => 't', fetch: box.fetch, rate: 1e5 });
  const senders = {}; let dated = 0;
  const r = await c.scanBySender({ keysOf: rec => F.partyKeys(rec, inbox.user).map(k => k.key), queryFor: k => F.queryFor(k), signals: F.SIGNALS,
    onDates: () => { dated++; }, onRecord: rec => F.addRecord(senders, rec, inbox.user) });
  assert.equal(dated, 0); assert.equal(r.datedByIds, 0);
});

/* ---------- Is the address worth writing to (run of 18 Dec 2026: 180 sent, about 48 to nobody) ---------- */

const NOW2 = Date.parse('2026-12-18');
const ME = { email: 'alex@example.com' };
// One sender built from a list of emails: [{ from, to, sent, unsub, years (ago) }]
function senderOf(mails) {
  const senders = {};
  mails.forEach(m => F.addRecord(senders, { from: m.sent ? 'Alex <alex@example.com>' : m.from, to: m.sent ? m.to : 'alex@example.com', replyTo: m.replyTo || '',
    subject: 'Your application', date: NOW2 - (m.years === undefined ? 3 : m.years) * 365 * 864e5, sent: !!m.sent, listUnsubscribe: !!m.unsub }, ME));
  const keys = Object.keys(senders);
  assert.equal(keys.length, 1, 'one sender: ' + keys.join(','));
  return senders[keys[0]];
}
const contact = (mails, dir) => F.contactFor(senderOf(mails), NOW2, dir);

test('addresses nobody reads are never offered: no-reply anywhere in the name, bounce handlers, placeholders', () => {
  for (const a of ['au_htl_noreply@trip.example', 'noreplysf@dfp.example', 'do-not-reply@shop.example', 'spamproc-p03@us.fbl.mailer.example', 'careers@invalidemail.com', 'bounce-77@shop.example']) {
    assert.equal(F.isNoReply(a), true, a);
    const c = contact([{ from: a }]);
    assert.equal(c.status, 'blocked', a); assert.equal(c.email, '', a);
  }
  assert.equal(F.isNoReply('reply@shop.example'), false);
});

test('tracking and relay addresses made for one email are blocked', () => {
  for (const a of ['reply-fec51770706d037f-272_html-49146308-536006679-1@nextstep.uni.example', '82d5aeae-ef03-45cd-857f-7665096c9751@recruitment.shop.example',
    'c20260303081633bcjdjjiakonnrwlz@mail.jobs.example', 'ticketbooth+l23w24@events.example', 'recruitment-627@mail.hiring.example', 'brand-careers-yjs0iapaav8@return.talent.example',
    '520f3ee.a85766.79490106oc.1@research.example']) {
    assert.equal(F.isMachine(a), true, a);
    assert.equal(contact([{ from: a }]).status, 'blocked', a);
  }
  for (const a of ['kamal.qazi2@toll.example', 'info@1300tempfence.example', 'sales2024@shop.example', 'talentattractionandacquisition@big.example', 'd.pham@octec.example']) assert.equal(F.isMachine(a), false, a);
});

test('another company\'s software is not the business: blocked, and the reason names it', () => {
  const c = contact([{ from: 'Wesfarmers <wesfarmerscorporate-connect@livehire.com>' }]);
  assert.equal(c.status, 'blocked');
  assert.match(c.reason, /LiveHire, recruiting software that another business used/);
  assert.equal(contact([{ from: 'x@workflow.mail.ap1.cloud.oracle.com' }]).status, 'blocked', 'host ending, not the whole of oracle.com');
  assert.equal(F.platformOf('oracle.com'), null);
  assert.equal(F.platformOf('careers.hays.example'), null);
  assert.equal(contact([{ from: 'ats-notifications@atsmail.employmenthero.com' }]).status, 'blocked');
});

test('ready: a privacy address, a shared mailbox, or an address the person wrote to recently', () => {
  let c = contact([{ from: 'Kim Lee <kim.lee@agency.example>' }, { from: 'Agency <privacy@agency.example>' }]);
  assert.deepEqual([c.status, c.email], ['ready', 'privacy@agency.example']);
  c = contact([{ from: 'Agency <info@agency.example>' }]);
  assert.deepEqual([c.status, c.email, c.grade], ['ready', 'info@agency.example', 'B']);
  c = contact([{ sent: true, to: 'kim.lee@agency.example', years: 1 }]);
  assert.deepEqual([c.status, c.grade], ['ready', 'A']);
  c = contact([{ from: 'Kim <kim.lee@agency.example>' }, { sent: true, to: 'admin@agency.example' }]);
  assert.equal(c.email, 'admin@agency.example', 'the one they wrote to, and shared');
});

test('check, never selected: staff who may have left, bulk-only senders, mailing hosts, government, personal mailboxes', () => {
  let c = contact([{ from: 'Kim Lee <kim.lee@agency.example>', years: 5 }]);
  assert.equal(c.status, 'check'); assert.match(c.reason, /last seen in 2021\. The person may have left/);
  c = contact([{ sent: true, to: 'kim.lee@agency.example', years: 4 }]);
  assert.equal(c.status, 'check', 'written to, but years ago');
  c = contact([{ from: 'Shop <hello@shop.example>', unsub: true }, { from: 'Shop <hello@shop.example>', unsub: true }]);
  assert.deepEqual([c.status, c.grade], ['check', 'C']); assert.match(c.reason, /only ever sent you bulk mail/);
  c = contact([{ from: 'Lender <hello@m.lender.example>' }]);
  assert.equal(c.status, 'check'); assert.match(c.reason, /set up for sending mail/);
  c = contact([{ from: 'Recruitment <recruitment@agency.gov.au>' }]);
  assert.equal(c.status, 'check'); assert.match(c.reason, /government agency/);
  assert.equal(contact([{ from: 'Sam <sam.jones1987@gmail.com>' }]).status, 'blocked', 'a personal mailbox never written to');
  c = contact([{ from: 'Sam <samsplumbing@gmail.com>' }, { sent: true, to: 'samsplumbing@gmail.com' }]);
  assert.deepEqual([c.status, c.email], ['check', 'samsplumbing@gmail.com']);
});

test('a contact confirmed on the business\'s own page beats anything found in the mailbox', () => {
  const dir = { 'uni.example': { name: 'Example University', privacyEmail: 'privacy@uni.example' } };
  const c = contact([{ from: 'reply-fec51770706d037f-272_html-49146308@nextstep.uni.example', unsub: true }], dir);
  assert.deepEqual([c.status, c.email, c.grade, c.known], ['ready', 'privacy@uni.example', 'P', 'Example University']);
  assert.equal(contact([{ from: 'Sam <sam@gmail.com>' }], { 'gmail.com': { privacyEmail: 'x@gmail.com' } }).status, 'blocked', 'never for shared providers');
});

test('the same business under two web addresses is offered once', () => {
  const mk = (key, domain, status, grade, last) => ({ key, domain, contact: { status, grade }, last });
  const d = F.duplicates([mk('a', 'hays.com', 'blocked', '', 3), mk('b', 'hays.co.jp', 'ready', 'B', 1), mk('c', 'primerecruit.net.au', 'ready', 'B', 1),
    mk('d', 'primerecruit.com.au', 'check', 'B', 9), mk('e', 'abc.com', 'ready', 'B', 1), mk('f', 'abc.net', 'ready', 'B', 1), mk('g', 'other.com.au', 'ready', 'B', 1)]);
  assert.deepEqual(d, { a: 'b', d: 'c' }, 'best contact kept; names under 4 letters are left alone');
});

test('rules never select a business whose address we would not select ourselves', () => {
  assert.equal(DB.ruleExempt({ contact: { status: 'check' }, company: {} }), true);
  assert.equal(DB.ruleExempt({ contact: { status: 'check' }, addressEdited: true, company: {} }), false);
  assert.equal(DB.ruleExempt({ contact: { status: 'ready' }, company: {} }), false);
});

test('found by testing a varied made-up mailbox: hosted help desks are their own business, numbered shared mailboxes are shared', () => {
  const senders = {};
  F.addRecord(senders, { from: 'Parcel Help <support@parcelhelp.zendesk.com>', to: 'alex@example.com', date: NOW2 }, ME);
  F.addRecord(senders, { from: 'Bike Shop <support@bikeshop.zendesk.com>', to: 'alex@example.com', date: NOW2 }, ME);
  assert.deepEqual(Object.keys(senders).sort(), ['bikeshop.zendesk.com', 'parcelhelp.zendesk.com']);
  assert.equal(F.displayName(senders['parcelhelp.zendesk.com']), 'Parcel Help');
  assert.equal(contact([{ from: 'Clinic <reception2@eastclinic.example>' }]).status, 'ready');
  assert.equal(contact([{ from: 'Sale <sale2024@barn.example>' }]).status, 'check');
});
