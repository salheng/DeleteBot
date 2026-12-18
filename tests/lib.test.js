const test = require('node:test');
const assert = require('node:assert/strict');
const DB = require('../js/lib.js');

const COS = [
  { id: 'coles', name: 'Coles', type: 'Supermarket', domains: ['coles.com.au', 'liquorland.com.au'], privacyEmail: 'privacy@coles.com.au' },
  { id: 'kmart', name: 'Kmart', type: 'Department store', domains: ['kmart.com.au'], privacyEmail: 'kmartprivacyofficer@kmart.com.au' },
  { id: 'tpg', name: 'TPG', type: 'Phone and internet', domains: ['tpg.com.au', 'iinet.net.au'], privacyEmail: 'privacy@tpgtelecom.com.au' },
  { id: 'bank', name: 'Bank', type: 'Bank', domains: ['bank.com.au'], privacyEmail: 'p@bank.com.au', sensitive: true }
];
const ME = 'alex@example.com';
const DAY = 864e5, NOW = Date.now();
const m = (id, from, subject, daysAgo, unsub, to) => ({ id, from, subject, date: NOW - daysAgo * DAY, listUnsubscribe: !!unsub, to: to || 'Alex Nguyen <alex@example.com>' });

/* ---------- sender grouping ---------- */

test('parseFrom handles names, bare addresses and junk', () => {
  assert.deepEqual(DB.parseFrom('"Coles" <Hello@Email.Coles.com.au>'), { name: 'Coles', email: 'hello@email.coles.com.au', domain: 'email.coles.com.au' });
  assert.equal(DB.parseFrom('news@kmart.com.au').domain, 'kmart.com.au');
  assert.equal(DB.parseFrom('not an address'), null);
  assert.equal(DB.parseFrom(''), null);
});

test('baseDomain groups subdomains under the main domain', () => {
  assert.equal(DB.baseDomain('email.coles.com.au'), 'coles.com.au');
  assert.equal(DB.baseDomain('e.qantas.com'), 'qantas.com');
  assert.equal(DB.baseDomain('mail.foo.org.au'), 'foo.org.au');
  assert.equal(DB.baseDomain('foo.co.uk'), 'foo.co.uk');
  assert.equal(DB.baseDomain('a.b.c.example.com'), 'example.com');
});

test('groupInbox puts several domains of one company together', () => {
  const g = DB.groupInbox([
    m('1', 'Coles <news@email.coles.com.au>', 'This week', 3, true),
    m('2', 'Liquorland <hi@liquorland.com.au>', 'Your receipt', 5),
    m('3', 'Coles <orders@coles.com.au>', 'Your order has shipped', 400)
  ], COS, ME);
  assert.equal(g.matched.length, 1);
  assert.equal(g.matched[0].company.id, 'coles');
  assert.equal(g.matched[0].count, 3);
  assert.equal(g.matched[0].marketing, 1);
  assert.equal(g.matched[0].orders, 2);
});

test('groupInbox ignores friends on personal mailboxes and the user themselves', () => {
  const g = DB.groupInbox([
    m('1', 'Sam <sam@gmail.com>', 'Lunch?', 1),
    m('2', 'Me <alex@example.com>', 'note to self', 1),
    m('3', 'Priya <priya@iinet.net.au>', 'hi', 2)
  ], COS, ME);
  assert.equal(g.matched.length, 0);
  assert.equal(g.unmatched.length, 0);
});

test('a system sender on a domain that is also personal mail still matches the company', () => {
  const g = DB.groupInbox([m('1', 'iiNet <noreply@iinet.net.au>', 'Your bill', 3)], COS, ME);
  assert.equal(g.matched.length, 1);
  assert.equal(g.matched[0].company.id, 'tpg');
});

test('unmatched senders are grouped by main domain and named by the sender name', () => {
  const g = DB.groupInbox([
    m('1', 'Fernbrook <news@mail.fernbrook.com.au>', 'News', 1, true),
    m('2', 'Fernbrook <hi@fernbrook.com.au>', 'News', 2, true)
  ], COS, ME);
  assert.equal(g.unmatched.length, 1);
  assert.equal(g.unmatched[0].domain, 'fernbrook.com.au');
  assert.equal(g.unmatched[0].displayName, 'Fernbrook');
});

test('recipient name is taken from To only when the address is the user\'s', () => {
  assert.equal(DB.recipientName('"Alex Nguyen" <alex@example.com>', ME), 'Alex Nguyen');
  assert.equal(DB.recipientName('"Someone" <other@example.com>', ME), '');
  assert.equal(DB.recipientName('"Bob, Jr" <bob@x.com>, "Alex N" <ALEX@example.com>', ME), 'Alex N');
  const g = DB.groupInbox([m('1', 'Kmart <a@kmart.com.au>', 'Hi', 1, false, '"Alex Nguyen" <alex@example.com>')], COS, ME);
  assert.equal(g.matched[0].recipientName, 'Alex Nguyen');
});

/* ---------- company matching ---------- */

test('matchCompany matches exact and parent domains, never partial labels', () => {
  const idx = DB.domainIndex(COS);
  assert.equal(DB.matchCompany('coles.com.au', idx).id, 'coles');
  assert.equal(DB.matchCompany('mail.e.coles.com.au', idx).id, 'coles');
  assert.equal(DB.matchCompany('notcoles.com.au', idx), null);
  assert.equal(DB.matchCompany('coles.com.au.evil.com', idx), null);
  assert.equal(DB.matchCompany('com.au', idx), null);
});

/* ---------- sorting and defaults ---------- */

test('classify: recent account is active, old is old, orders without account signs is a guest guess, sensitive is safe', () => {
  const grp = msgs => DB.groupInbox(msgs, COS, ME).matched[0];
  assert.equal(DB.classify(grp([m('1', 'k <a@kmart.com.au>', 'Welcome to Kmart', 900), m('2', 'k <a@kmart.com.au>', 'Your receipt', 20)]), NOW), 'active');
  assert.equal(DB.classify(grp([m('1', 'k <a@kmart.com.au>', 'Welcome to Kmart', 900), m('2', 'k <a@kmart.com.au>', 'Big sale', 10, true)]), NOW), 'old');
  assert.equal(DB.classify(grp([m('1', 'k <a@kmart.com.au>', 'Order confirmation #123', 900)]), NOW), 'guest');
  assert.equal(DB.classify(grp([m('1', 'b <a@bank.com.au>', 'Your statement', 1)]), NOW), 'safe');
  assert.equal(DB.DEFAULT_CHOICE.active, 'strip');
  assert.equal(DB.DEFAULT_CHOICE.old, 'delete');
  assert.equal(DB.DEFAULT_CHOICE.guest, 'delete');
  assert.equal(DB.DEFAULT_CHOICE.safe, 'skip');
});

test('bodiesToFetch takes a few, account emails first, no duplicates', () => {
  const g = DB.groupInbox([
    m('a', 'k <a@kmart.com.au>', 'Your order has shipped', 1),
    m('b', 'k <a@kmart.com.au>', 'Welcome to Kmart', 900),
    m('c', 'k <a@kmart.com.au>', 'Sale', 5, true),
    m('d', 'k <a@kmart.com.au>', 'Your account password', 30)
  ], COS, ME).matched[0];
  assert.deepEqual(DB.bodiesToFetch(g, 3), ['d', 'b', 'a']);
});

/* ---------- membership numbers ---------- */

test('finds a membership number written in common ways', () => {
  assert.equal(DB.findMemberNumber(['Your member number: PP 0000 1234\nThanks']), 'PP 0000 1234');
  assert.equal(DB.findMemberNumber(['Frequent Flyer number 1234567890 is now active']), '1234567890');
  assert.equal(DB.findMemberNumber(['Membership No. AB12345']), 'AB12345');
  assert.equal(DB.findMemberNumber(['Member #: 99887766']), '99887766');
});

test('same number written two ways counts once', () => {
  assert.equal(DB.findMemberNumber(['Member number: 1234 5678', 'member no 12345678']), '1234 5678');
});

test('leaves it out when unsure: two different numbers, or none', () => {
  assert.equal(DB.findMemberNumber(['Member number: 11112222', 'Member number: 33334444']), null);
  assert.equal(DB.findMemberNumber(['Thanks for being a member!']), null);
  assert.equal(DB.findMemberNumber(['Your member number is below']), null);
});

test('never treats a card number, phone or date as a member number', () => {
  assert.equal(DB.findMemberNumber(['Account number: 4111 1111 1111 1111']), null); // passes Luhn: a card
  assert.equal(DB.findMemberNumber(['Customer number: 0491570006']), null); // mobile
  assert.equal(DB.findMemberNumber(['Member ID: 19940314']), null); // date
});

test('saved card hint', () => {
  assert.equal(DB.hasSavedCardHint(['Paid with Visa ending 4242']), true);
  assert.equal(DB.hasSavedCardHint(['Card ending in ****1234']), true);
  assert.equal(DB.hasSavedCardHint(['Thanks for shopping']), false);
});

test('htmlToText strips tags, scripts and styles', () => {
  const t = DB.htmlToText('<style>x{}</style><p>Member number: <b>AB123456</b></p><script>alert(1)</script>');
  assert.match(t, /Member number:\s+AB123456/);
  assert.doesNotMatch(t, /alert|x\{\}/);
});

/* ---------- email wording ---------- */

const USER = { name: 'Alex Nguyen', email: 'alex@example.com' };
const KMART = COS[1];
const facts = info => DB.factsFor(KMART, Object.assign({ scanned: true }, info), USER);

test('strip it back keeps the account and lists only extras', () => {
  const f = facts({ member: 'AB123456', marketing: true, savedCard: true, orders: 3 });
  const body = DB.draft(KMART, f, 'strip', USER, {});
  assert.match(body, /^Hi Kmart privacy team,\n\nI'd like to keep my account with Kmart open, but please delete any personal information you no longer need\.\n\n/);
  assert.match(body, /\n\nMy details:\nName: Alex Nguyen\nEmail on the account: alex@example\.com\nMember number: AB123456\n\n/);
  assert.match(body, /\n\nThat includes my marketing profile, saved payment cards, .* and any past records you aren't legally required to keep\.\n\n/);
  assert.doesNotMatch(body.split('My details:')[1].split('\n\n')[1], /my name|email address/, 'what the account needs is not on the list');
  assert.match(body, /stop sending me marketing, and stop sharing my information with third parties for marketing/);
  assert.match(body, /let me know what you deleted, what you kept and why, and when the rest will be deleted\?/);
  assert.match(body, /Thanks for your help,\nAlex Nguyen$/);
});

test('delete everything closes the account and includes name and email', () => {
  const body = DB.draft(KMART, facts({}), 'delete', USER, {});
  assert.match(body, /^Hi Kmart privacy team,\n\nPlease close my account with Kmart and delete my personal information\.\n\nMy details:\nName: Alex Nguyen\nEmail on the account: alex@example\.com\n\n/);
  assert.match(body, /Please delete everything you aren't legally required to keep, including my name, email address, .* and past records\./);
  assert.equal(body.match(/legally required/g).length, 1, 'said once');
});

test('guest checkout wording asks what they hold', () => {
  const body = DB.draft(KMART, facts({ orders: 1 }), 'delete', USER, { guest: true });
  assert.match(body, /I shopped with Kmart as a guest\. Please tell me what personal information you hold about me, then delete everything you aren't legally required to keep\./);
  assert.match(body, /\nEmail I used: alex@example\.com\n/);
  assert.doesNotMatch(body, /Member number|my account/);
  assert.equal(DB.subjectFor('delete', true), 'Privacy request: please delete my guest checkout details');
});

test('the email is plain text a help desk can read anywhere: no curly quotes, dashes or links', () => {
  for (const choice of ['strip', 'delete']) {
    const body = DB.draft(KMART, facts({ member: 'AB123456', savedCard: true, marketing: true, orders: 2 }), choice, USER, {});
    assert.match(body, /^[\x20-\x7e\n]+$/, 'plain ASCII');
    assert.doesNotMatch(body, /https?:|www\./);
    assert.ok(body.length < 1100, choice + ' is ' + body.length + ' chars');
  }
});

test('emails never contain card numbers, passwords, ID numbers or birth dates', () => {
  for (const choice of ['strip', 'delete']) {
    const body = DB.draft(KMART, facts({ member: 'AB123456', savedCard: true, marketing: true, orders: 2 }), choice, USER, {});
    assert.doesNotMatch(body, /\b\d{13,19}\b/);
    assert.doesNotMatch(body, /password|passport|licen[cs]e|medicare|birth/i);
  }
});

test('DeleteBot line is added only when switched on, once', () => {
  const b = DB.draft(KMART, facts({}), 'strip', USER, {});
  assert.ok(!b.includes(DB.TAG_LINE));
  const tagged = DB.withTag(b, true);
  assert.ok(tagged.endsWith('\n\n' + DB.TAG_LINE));
  assert.equal(DB.withTag(b, false), b);
  assert.equal(DB.TAG_LINE, 'Sent by me, from my own email, using Stickybeak.');
});

test('facts mark what we found differently from what they might hold', () => {
  const f = facts({ member: 'AB123456' });
  assert.equal(f.find(x => x.label === 'Member number').found, true);
  assert.equal(f.find(x => x.label === 'Phone').found, false);
  assert.equal(f.find(x => x.label === 'Address').found, false);
});

test('factState follows the demo rules', () => {
  assert.equal(DB.factState('need', 'skip'), 'keep');
  assert.equal(DB.factState('law', 'delete'), 'maybe');
  assert.equal(DB.factState('need', 'strip'), 'keep');
  assert.equal(DB.factState('need', 'delete'), 'gone');
  assert.equal(DB.factState('', 'strip'), 'gone');
});

/* ---------- escaping and header safety ---------- */

test('esc escapes HTML special characters', () => {
  assert.equal(DB.esc('<img src=x onerror="a()">&\''), '&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;&#39;');
});

test('cleanHeader strips line breaks so nothing can be injected into headers', () => {
  assert.equal(DB.cleanHeader('Alex\r\nBcc: evil@x.com'), 'Alex Bcc: evil@x.com');
  assert.equal(DB.cleanHeader('a\u2028b\u0000c'), 'a b c');
});

test('names and member numbers from the inbox cannot add headers to the email', () => {
  const evilUser = { name: 'Alex\r\nBcc: evil@x.com', email: 'alex@example.com\nCc: x@y.com' };
  const body = DB.draft(KMART, DB.factsFor(KMART, { scanned: true }, evilUser), 'strip', evilUser, { member: 'AB1\r\nX-Evil: 1' });
  assert.doesNotMatch(body, /\r|\nBcc:|\nCc:|\nX-Evil/);
  const mime = DB.buildMime('privacy@kmart.com.au', 'Subject\r\nBcc: evil@x.com', body);
  const headers = mime.split('\r\n\r\n')[0];
  assert.doesNotMatch(headers, /^Bcc:/m);
  assert.equal(headers.split('\r\n').length, 5);
});

const unQP = q => Buffer.from(q.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8').replace(/\r\n/g, '\n');

test('the body is sent as readable text (quoted-printable), not base64, in lines of 76 at most', () => {
  const body = DB.draft(KMART, facts({ member: 'AB123456' }), 'delete', { name: 'Zoë Nguyễn', email: 'zoe@example.com' }, {}) + '\n1 + 1 = 2 \n';
  const mime = DB.buildMime('privacy@kmart.com.au', 'Privacy request', body);
  const wire = mime.split('\r\n\r\n').slice(1).join('\r\n\r\n');
  assert.ok(wire.split('\r\n').every(l => l.length <= 76 && /^[\x20-\x7e]*$/.test(l)));
  assert.ok(wire.includes('Please close my account with Kmart'), 'readable on the wire');
  assert.doesNotMatch(wire, /=[0-9A-F]?\r\n[0-9A-F]/, 'an escape is never split across lines');
  assert.equal(unQP(wire), body);
});

test('buildMime refuses a bad recipient and encodes the body', () => {
  assert.throws(() => DB.buildMime('privacy@kmart.com.au\r\nBcc: a@b.com', 's', 'b'));
  assert.throws(() => DB.buildMime('not-an-email', 's', 'b'));
  const mime = DB.buildMime('privacy@kmart.com.au', 'Privacy request', 'Hi ’ there');
  assert.match(mime, /^To: privacy@kmart\.com\.au\r\nSubject: Privacy request\r\n/);
  assert.match(mime, /\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nHi =E2=80=99 there$/);
  assert.doesNotMatch(DB.rawForGmail('privacy@kmart.com.au', 's', 'b'), /[+/=]/);
});

test('mailto link encodes subject and body and rejects bad addresses', () => {
  const href = DB.mailtoHref('privacy@kmart.com.au', 'Hi\nthere', 'Line 1\nLine & 2');
  assert.equal(href, 'mailto:privacy@kmart.com.au?subject=Hi%20there&body=Line%201%0ALine%20%26%202');
  assert.equal(DB.mailtoHref('a@b.com?bcc=c@d.com', 's', 'b'), '');
});

/* ---------- no double sending ---------- */

test('SendQueue sends one at a time, in order', async () => {
  let inFlight = 0, maxInFlight = 0; const order = [];
  const q = new DB.SendQueue([{ key: 'a' }, { key: 'b' }, { key: 'c' }], async it => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(r => setTimeout(r, 5));
    order.push(it.key); inFlight--;
  });
  await q.run();
  assert.equal(maxInFlight, 1);
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.equal(q.counts().sent, 3);
});

test('SendQueue retry only resends definite failures, never sent or uncertain ones', async () => {
  const calls = {};
  let firstRound = true;
  const q = new DB.SendQueue([{ key: 'ok' }, { key: 'refused' }, { key: 'unclear' }], async it => {
    calls[it.key] = (calls[it.key] || 0) + 1;
    if (firstRound && it.key === 'refused') { const e = new Error('no'); e.definite = true; throw e; }
    if (it.key === 'unclear') throw new Error('network'); // may have gone
  });
  await q.run();
  assert.deepEqual(q.items.map(e => e.status), ['sent', 'failed', 'unknown']);
  firstRound = false;
  await q.run();
  await q.run();
  assert.deepEqual(calls, { ok: 1, refused: 2, unclear: 1 });
  assert.deepEqual(q.items.map(e => e.status), ['sent', 'sent', 'unknown']);
});

test('SendQueue ignores a second run while the first is still going', async () => {
  let n = 0;
  const q = new DB.SendQueue([{ key: 'a' }], async () => { n++; await new Promise(r => setTimeout(r, 10)); });
  await Promise.all([q.run(), q.run(), q.run()]);
  assert.equal(n, 1);
});

test('parseFrom takes the address from the last angle brackets', () => {
  const f = DB.parseFrom('<script>alert(1)</script> <hi@weird-shop.com.au>');
  assert.equal(f.email, 'hi@weird-shop.com.au');
  assert.equal(f.name, '<script>alert(1)</script>');
});

test('banks show account records, not order emails', () => {
  const f = DB.factsFor(COS[3], { scanned: true, orders: 40 }, USER);
  assert.ok(f.some(x => x.label === 'Account records' && !x.found));
  assert.ok(!f.some(x => x.label === 'Order records'));
});
