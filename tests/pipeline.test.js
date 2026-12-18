const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const DB = require('../js/lib.js');
const companies = require('../data/companies.json').companies;

const USER = { name: 'Alex Nguyen', email: 'alex@example.com' };
const KMART = companies.find(c => c.id === 'kmart');
const facts = info => DB.factsFor(KMART, Object.assign({ scanned: true }, info), USER);

/* ---------- stronger first email ---------- */

test('first email asks for everything in one reply', () => {
  const b = DB.draft(KMART, facts({}), 'strip', USER, {});
  assert.match(b, /If you need anything else from me, please ask for it all in one reply\./);
  assert.doesNotMatch(b, /guarantee|everything you need/i);
});

test('playbook extra lines are added, cleaned of control characters', () => {
  const b = DB.draft(KMART, facts({}), 'strip', USER, { extraLines: ['Please include my OnePass account.\u0007'] });
  assert.match(b, /\n\nPlease include my OnePass account\.\n\nPlease also stop/);
});

/* ---------- references ---------- */

test('references look like DB-XXXXX, use unambiguous characters and are found in subjects', () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const r = DB.makeRef(n => crypto.randomBytes(n));
    assert.match(r, /^DB-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{5}$/);
    seen.add(r);
  }
  assert.ok(seen.size > 1990, 'mostly unique');
  const subj = DB.subjectFor('strip', false, 'DB-7K2Q9');
  assert.ok(subj.endsWith(' [DB-7K2Q9]'));
  assert.equal(DB.refIn('Re: ' + subj), 'DB-7K2Q9');
  assert.equal(DB.refIn('Re: hello DB-0O1IL'), '');
});

/* ---------- reply address ---------- */

test('plus address is built from the normal address, including ones that already have a plus', () => {
  assert.equal(DB.plusAddress('alex@gmail.com'), 'alex+deletebot@gmail.com');
  assert.equal(DB.plusAddress('Alex.N@Gmail.com'), 'alex.n+deletebot@gmail.com');
  assert.equal(DB.plusAddress('alex+shop@gmail.com'), 'alex+deletebot@gmail.com');
  assert.equal(DB.plusAddress('alex@gmail.com\r\nBcc: x@y.com'), '');
  assert.equal(DB.plusAddress('+x@gmail.com'), '');
});

test('Reply-To has the plus address, and our review address only when sharing is on', () => {
  assert.deepEqual(DB.replyToList('alex@gmail.com', ''), ['alex+deletebot@gmail.com']);
  assert.deepEqual(DB.replyToList('alex@gmail.com', 'replies@review.example'), ['alex+deletebot@gmail.com', 'replies@review.example']);
  const off = DB.buildMime('privacy@kmart.com.au', 's', 'b', { replyTo: DB.replyToList('alex@gmail.com', '') });
  assert.match(off, /^Reply-To: alex\+deletebot@gmail\.com\r$/m);
  assert.doesNotMatch(off, /review/);
  const on = DB.buildMime('privacy@kmart.com.au', 's', 'b', { replyTo: DB.replyToList('alex@gmail.com', 'replies@review.example') });
  assert.match(on, /^Reply-To: alex\+deletebot@gmail\.com, replies@review\.example\r$/m);
});

test('threading headers are added only when they are valid Message-IDs', () => {
  const m = DB.buildMime('privacy@kmart.com.au', 'Re: s', 'b', { inReplyTo: '<abc@mail.kmart.com.au>', references: '<a@x.com> <abc@mail.kmart.com.au>' });
  assert.match(m, /^In-Reply-To: <abc@mail\.kmart\.com\.au>\r$/m);
  assert.match(m, /^References: <a@x\.com> <abc@mail\.kmart\.com\.au>\r$/m);
  const bad = DB.buildMime('privacy@kmart.com.au', 's', 'b', { inReplyTo: '<x@y>\r\nBcc: e@v.com' });
  assert.doesNotMatch(bad, /In-Reply-To|Bcc/);
  assert.equal(DB.reSubject('Privacy request [DB-7K2Q9]'), 'Re: Privacy request [DB-7K2Q9]');
  assert.equal(DB.reSubject('RE: x'), 'RE: x');
});

/* ---------- do these 5 first ---------- */

test('top five favours ID checks, saved cards, orders and old accounts, and skips banks', () => {
  const rows = [
    { id: 'a', choice: 'strip', group: 'active', info: {}, count: 300 },
    { id: 'b', choice: 'delete', group: 'old', info: { savedCard: true, orders: 10 }, count: 20 },
    { id: 'c', choice: 'strip', group: 'active', info: { idChecks: 1 }, count: 5 },
    { id: 'bank', choice: 'skip', group: 'safe', company: { sensitive: true }, info: { idChecks: 3 }, count: 900 },
    { id: 'd', choice: 'delete', group: 'guest', info: { orders: 1 }, count: 2 },
    { id: 'e', choice: 'strip', group: 'active', info: { member: 'X1' }, count: 50 },
    { id: 'f', choice: 'strip', group: 'active', info: {}, count: 1 }
  ];
  const t = DB.topFive(rows);
  assert.equal(t.length, 5);
  assert.deepEqual(t.slice(0, 2).map(x => x.id), ['c', 'b'], 'proof of ID first, then finished ones');
  assert.ok(!t.some(x => x.id === 'bank'));
  assert.ok(t[1].why.includes('saved card'));
});

test('top five: documents sent beat everything, then group, then oldest first', () => {
  const D = Date.parse('2016-01-01');
  const rows = [
    { id: 'new-delete', choice: 'delete', info: {}, first: D + 9e11 },
    { id: 'old-delete', choice: 'delete', info: {}, first: D },
    { id: 'strip-proof', choice: 'strip', info: {}, docs: [{ label: 'Payslips', found: true }], first: D + 5e11 },
    { id: 'notsure', choice: null, info: {}, docs: [{ label: 'ID copies', found: true }] },
    { id: 'maybe', choice: 'delete', info: {}, docs: [{ label: 'ID copies', found: false }], first: D + 1e11 }
  ];
  assert.deepEqual(DB.topFive(rows).map(x => x.id), ['strip-proof', 'old-delete', 'maybe', 'new-delete']);
  assert.ok(DB.topFive(rows)[0].why[0] === 'you sent payslips');
});

test('subjects and follow-ups for businesses not on our list', () => {
  assert.equal(DB.subjectFor('delete', false, 'DB-7K2Q9', true), 'Privacy request: please delete my personal information [DB-7K2Q9]');
  assert.deepEqual(DB.choiceFromSubject('Privacy request: please delete my personal information [DB-7K2Q9]'), { choice: 'delete', guest: false });
  const f = DB.followUp('chase', { name: 'Harbourside Realty' }, { name: 'Alex', email: 'alex@example.com' }, { ref: 'DB-7K2Q9', date: '2026-12-01' }, { noAccount: true });
  assert.ok(f.startsWith('Hi Harbourside Realty,\n') && f.includes('same email address we used before'));
});

/* ---------- summary ---------- */

const ITEMS = [
  { ref: 'DB-7K2Q9', companyId: 'kmart', ask: 'strip', date: '2026-12-14', status: 'sent' },
  { ref: 'DB-ABCDE', companyId: 'coles', ask: 'delete', date: '2026-12-14', status: 'failed' }
];

test('summary round-trips and only uses names from our list', () => {
  const s = DB.formatSummary(ITEMS.concat([{ ref: 'DB-ZZZZZ', companyId: 'not-on-list', ask: 'strip', date: '2026-12-14', status: 'sent' }]), companies);
  assert.equal(s.subject, 'You asked these companies to delete your data');
  assert.equal(s.count, 2);
  assert.match(s.text, /Kmart\n  Asked: Strip it back\n  Date: 2026-12-14\n  Reference: DB-7K2Q9\n  Status: Sent/);
  assert.doesNotMatch(s.text, /not-on-list|@/);
  assert.deepEqual(DB.parseSummary(s.text, companies), ITEMS);
});

test('summary parser ignores unknown companies, odd lines and duplicates', () => {
  const t = '--- DeleteBot list v1 ---\nDB-7K2Q9 kmart strip 2026-12-14 sent\nDB-7K2Q9 kmart strip 2026-12-14 sent\nDB-QQQQQ evil-co strip 2026-12-14 sent\n<a href=x>DB-RRRRR</a>\nDB-SSSSS coles delete 2026-12-14 sent https://evil.example\n--- end ---';
  assert.deepEqual(DB.parseSummary(t, companies).map(x => x.ref), ['DB-7K2Q9']);
  assert.equal(DB.parseSummary('no block here', companies), null);
});

const H = (auth, from) => [
  ...(auth ? [{ name: 'Authentication-Results', value: auth }] : []),
  { name: 'From', value: from || 'DeleteBot <summary@deletebot.example>' }
];

test('summary is trusted only with Gmail DKIM pass for our exact domain', () => {
  const D = 'deletebot.example';
  assert.equal(DB.trustedSummary(H('mx.google.com; dkim=pass header.i=@deletebot.example header.s=s1 header.b=abc; spf=pass'), D), true);
  assert.equal(DB.trustedSummary(H('mx.google.com; dkim=pass header.d=deletebot.example'), D), true);
  assert.equal(DB.trustedSummary(H('mx.google.com; dkim=fail header.i=@deletebot.example'), D), false, 'dkim fail');
  assert.equal(DB.trustedSummary(H('mx.google.com; dkim=pass header.i=@evil.example'), D), false, 'other domain signed');
  assert.equal(DB.trustedSummary(H('mx.google.com; dkim=pass header.i=@deletebot.example.evil.com'), D), false, 'lookalike');
  assert.equal(DB.trustedSummary(H('mx.google.com; dkim=pass header.i=@mail.deletebot.example'), D), false, 'subdomain is not exact');
  assert.equal(DB.trustedSummary(H('evil.example; dkim=pass header.i=@deletebot.example'), D), false, 'not added by Gmail');
  assert.equal(DB.trustedSummary(H('mx.google.com; dkim=pass header.i=@deletebot.example', 'DeleteBot <summary@evil.example>'), D), false, 'from another domain');
  assert.equal(DB.trustedSummary(H(null), D), false, 'no results');
  // A faked header lower down is ignored: only Gmail's own, at the top, counts.
  const faked = [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=fail header.i=@deletebot.example' },
    { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@deletebot.example' },
    { name: 'From', value: 'summary@deletebot.example' }];
  assert.equal(DB.trustedSummary(faked, D), false);
});

/* ---------- sorting replies ---------- */

const R = (text, extra) => DB.classifyReply(Object.assign({ subject: 'Re: Privacy request [DB-7K2Q9]', text, headers: [] }, extra));

test('clear replies are sorted', () => {
  assert.equal(R('Hi Alex, we have deleted your personal information as requested.').status, 'deleted');
  assert.equal(R('Your account has been closed and your data has been erased.').status, 'deleted');
  assert.deepEqual(R('To proceed, please verify your identity by sending a copy of your driver\'s licence.'), { status: 'needs', need: 'id', why: 'asks for something' });
  assert.equal(R('Please submit your request through our privacy portal.').need, 'form');
  assert.equal(R('We were unable to locate an account. Please provide your phone number.').need, 'info');
  assert.equal(R('We are required to retain your transaction records for 7 years.').status, 'refused');
  assert.equal(R('Thank you for contacting us. We have received your request and will respond within 30 days.').status, 'received');
  assert.equal(R('hello', { headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }] }).status, 'received');
});

test('unclear or mixed replies are never sorted as deleted', () => {
  assert.equal(R('Thanks Alex, leave it with us.').status, 'unsure');
  assert.equal(R('We have deleted your marketing profile, but we are required to retain your orders.').status, 'unsure');
  assert.equal(R('Your data has been deleted once you verify your identity.').status, 'unsure');
});

test('our own quoted request does not count', () => {
  const t = 'Leave it with us.\n\nOn 14 Dec 2026, Alex wrote:\n> Please confirm what you deleted, what you kept';
  assert.equal(R(t).status, 'unsure');
  const t2 = 'We have deleted your data.\n\n> please tell me what you need';
  assert.equal(R(t2).status, 'deleted');
});

/* ---------- follow-ups ---------- */

test('follow-ups never include ID and use the request reference', () => {
  const req = { ref: 'DB-7K2Q9', date: '2026-12-01' };
  const id = DB.followUp('id', KMART, USER, req, { member: 'KM1' });
  assert.match(id, /DB-7K2Q9/);
  assert.match(id, /rather not send copies of ID/);
  assert.match(id, /another way to confirm/);
  assert.doesNotMatch(id, /\b\d{13,19}\b|attached/i);
  assert.match(DB.followUp('refused', KMART, USER, req), /how long you’ll keep it/);
  assert.match(DB.followUp('chase', KMART, USER, req), /I emailed you on 1 December 2026/);
  assert.equal(DB.daysSince('2026-12-01', Date.parse('2026-12-08T10:00:00Z')), 7);
});

test('the ask can be recovered from a sent subject', () => {
  assert.deepEqual(DB.choiceFromSubject(DB.subjectFor('strip', false, 'DB-7K2Q9')), { choice: 'strip', guest: false });
  assert.deepEqual(DB.choiceFromSubject(DB.subjectFor('delete', true, 'DB-7K2Q9')), { choice: 'delete', guest: true });
  assert.equal(DB.choiceFromSubject('hello'), null);
});

test('chase-ups show the date in words', () => {
  const f = DB.followUp('chase', { name: 'Kmart' }, { name: 'Alex', email: 'alex@example.com' }, { ref: 'DB-7K2Q9', date: '2026-11-25' });
  assert.ok(f.includes('I emailed you on 25 November 2026 with a privacy request (DB-7K2Q9)'));
});

test('top five keeps ID in capitals', () => {
  const t = DB.topFive([{ id: 'r', choice: 'delete', info: {}, docs: [{ label: 'ID copies', found: true }, { label: 'Payslips', found: true }] }]);
  assert.equal(t[0].why[0], 'you sent ID copies, payslips');
});

test('rules set many businesses at once, and never touch hand choices or sensitive ones', () => {
  const DB = require('../js/lib.js');
  const NOW = Date.UTC(2026, 11, 15), Y = 365 * 24 * 3600 * 1000;
  const mk = (id, o) => Object.assign({ id, group: 'active', pick: 'strip', choice: 'strip', company: { type: 'Supermarket' }, docs: [] }, o);
  const rows = [
    mk('old6', { last: NOW - 6 * Y, pick: 'delete', choice: 'delete', group: 'old' }),
    mk('old3', { last: NOW - 3 * Y, group: 'old', pick: 'delete', choice: 'delete' }),
    mk('fresh', { last: NOW - 0.2 * Y }),
    mk('bank', { last: NOW - 8 * Y, group: 'safe', pick: 'skip', choice: 'skip', company: { type: 'Bank', sensitive: true } }),
    mk('mine', { last: NOW - 9 * Y, manual: true, choice: 'skip' }),
    mk('unsure', { last: NOW - 9 * Y, group: 'notsure', pick: null, choice: null }),
    mk('job', { last: NOW - 0.5 * Y, group: 'forgotten', judged: { type: { id: 'job' } } }),
    mk('docs', { last: NOW - 2.5 * Y, group: 'forgotten', docs: [{ label: 'Payslips', found: true }] }),
    mk('dating', { last: NOW - 2.5 * Y, company: { type: 'Dating app' } })
  ];
  const rules = DB.newRules();
  assert.deepEqual(rules.map(r => r.on), [false, false, false, false, false, false], 'all off to start');
  rules.find(r => r.id === 'unused').on = true;
  let counts = DB.applyRules(rows, rules, NOW);
  const ch = id => rows.find(r => r.id === id).choice;
  assert.equal(counts.unused, 1);
  assert.equal(ch('old6'), 'delete');
  assert.equal(ch('old3'), 'delete', 'no rule fits, keeps our suggestion');
  assert.equal(ch('bank'), 'skip'); assert.equal(ch('mine'), 'skip'); assert.equal(ch('unsure'), null);
  // Fewer years, and a different choice.
  Object.assign(rules.find(r => r.id === 'unused'), { years: 2, choice: 'skip' });
  counts = DB.applyRules(rows, rules, NOW);
  assert.equal(ch('old3'), 'skip'); assert.equal(ch('docs'), 'skip'); assert.equal(counts.unused, 4);
  // Higher rules win: unused (on) beats docs when both fit.
  rules.find(r => r.id === 'docs').on = true; rules.find(r => r.id === 'jobs').on = true; rules.find(r => r.id === 'recent').on = true;
  DB.applyRules(rows, rules, NOW);
  assert.equal(ch('docs'), 'skip', 'first matching rule decides');
  assert.equal(ch('job'), 'delete', 'job rule beats still-using');
  assert.equal(ch('fresh'), 'strip');
  assert.equal(rows.find(r => r.id === 'job').rule, 'jobs');
  // Turning everything off goes back to our suggestions.
  rules.forEach(r => { r.on = false; });
  DB.applyRules(rows, rules, NOW);
  assert.equal(ch('old3'), 'delete'); assert.equal(ch('docs'), 'strip'); assert.equal(rows.find(r => r.id === 'docs').rule, '');
  assert.equal(ch('mine'), 'skip', 'hand choice kept throughout');
  rules.find(r => r.id === 'apps').on = true;
  DB.applyRules(rows, rules, NOW);
  assert.equal(ch('dating'), 'delete');
});

/* ---------- one go: emails shaped by each company's own privacy policy ---------- */

const byId = id => companies.find(c => c.id === id);
const draftFor = (id, choice, info) => { const c = byId(id); return DB.draft(c, DB.factsFor(c, Object.assign({ scanned: true }, info), USER), choice, USER, {}); };

test('linked programs from the policy are named so one email covers them', () => {
  assert.match(draftFor('coles', 'delete'), /\n\nPlease include any details you hold for me through Liquorland, First Choice Liquor, Vintage Cellars and Coles Online\.\n\n/);
  assert.match(draftFor('myer', 'strip'), /through MYER one\./);
  assert.doesNotMatch(draftFor('woolworths', 'delete'), /through Everyday Rewards/, 'already in the company name');
  assert.doesNotMatch(draftFor('kmart', 'delete'), /Please include any details/);
});

test('linked programs never name another company on our list', () => {
  const names = new Set(companies.map(c => c.name.toLowerCase()));
  for (const c of companies) for (const a of c.playbook.alsoCovers) assert.ok(!names.has(a.toLowerCase()), c.id + ': ' + a);
});

test('what the policy says it must keep by law is named, and only that is kept', () => {
  assert.match(draftFor('commbank', 'strip'), /I understand you may need to keep some records under anti-money laundering and tax law\. Please keep only what the law requires\./);
  assert.match(draftFor('telstra', 'delete'), /customer details for 2 years after an account closes/);
  assert.doesNotMatch(draftFor('coles', 'delete'), /I understand you may need to keep/);
});

test('a company with both an email and a form is asked to treat the email as the form request', () => {
  assert.match(draftFor('ticketmaster', 'delete'), /please treat this email as that request/);
  assert.doesNotMatch(draftFor('coles', 'delete'), /treat this email as that request/);
});

test('identity: a code or link to this address by default, never ID documents sent by us', () => {
  assert.match(draftFor('coles', 'delete'), /please send a code or link to this email address rather than asking for ID documents\./);
  assert.match(draftFor('tpg-telecom', 'delete'), /I can sign in to my account/);
  assert.match(draftFor('zip', 'delete'), /please email first so I know the call is really from you\./);
});

test('every company email stays short enough for a mail link, with plain punctuation', () => {
  for (const c of companies) {
    for (const choice of ['strip', 'delete']) {
      const b = DB.withTag(DB.draft(c, DB.factsFor(c, { scanned: true, member: 'AB123456', orders: 2, marketing: true, savedCard: true }, USER), choice, USER, {}), true);
      const link = 'mailto:' + c.privacyEmail + '?subject=' + encodeURIComponent(DB.subjectFor(choice)) + '&body=' + encodeURIComponent(b);
      assert.ok(link.length < 2000, c.id + ' ' + choice + ': mail link is ' + link.length + ' chars');
      assert.doesNotMatch(b, /\u2014/, c.id + ': no em dashes');
      assert.doesNotMatch(b, /passport|licen[cs]e|medicare|birth/i, c.id);
    }
  }
});

test('playbooks: read from the policy or marked as still to check, never customer details', () => {
  for (const c of companies) {
    const p = c.playbook;
    assert.equal(p.templateVersion, 2, c.id);
    assert.ok(['email', 'sign in', 'phone'].includes(p.verify), c.id);
    if (p.policyRead) { assert.match(p.policyRead, /^https:\/\//, c.id); assert.equal(p.lastReviewed, '2026-12-18', c.id); }
    else assert.equal(p.lastReviewed, null, c.id);
    assert.doesNotMatch(JSON.stringify(p), /@|\d{6,}/, c.id + ': no addresses or numbers in the playbook');
  }
});

/* ---------- test recipient ---------- */

test('test recipient: off when empty, a fixed address, or self = the signed-in address', () => {
  assert.equal(DB.testRecipient('', 'alex@example.com'), null);
  assert.equal(DB.testRecipient('  ', 'alex@example.com'), null);
  assert.equal(DB.testRecipient('tester@example.com', 'alex@example.com'), 'tester@example.com');
  assert.equal(DB.testRecipient('self', 'alex@example.com'), 'alex+deletebot@example.com', 'lands in the DeleteBot folder like a reply');
  assert.equal(DB.testRecipient(' SELF ', 'alex+shop@example.com'), 'alex+deletebot@example.com');
});

test('test recipient: self before sign-in is empty and can never be sent, so nothing falls through to a company', () => {
  assert.equal(DB.testRecipient('self', ''), '');
  assert.equal(DB.testRecipient('self', 'not an address\r\nBcc: x@evil.com'), '');
  assert.throws(() => DB.buildMime(DB.testRecipient('self', ''), 'Subject', 'Body'), /Not a valid recipient/);
});

/* ---------- filing replies that ignore Reply-To ---------- */

test('reference filters: one Gmail search per 25 references, well-formed refs only, no duplicates', () => {
  assert.deepEqual(DB.refFilterQueries([]), []);
  assert.deepEqual(DB.refFilterQueries(['DB-7K2Q9', 'DB-7K2Q9', 'DB-AB3CD']), ['subject:("DB-7K2Q9" OR "DB-AB3CD")']);
  assert.deepEqual(DB.refFilterQueries(['DB-7K2Q9") OR from:(*', 'DB-1O0IL', 'nope', 'DB-7K2Q9X']), [], 'injection, look-alike letters and junk are dropped');
  const refs = Array.from({ length: 30 }, () => DB.makeRef(n => crypto.randomBytes(n)));
  const q = DB.refFilterQueries(refs);
  assert.equal(q.length, 2);
  assert.equal((q[0].match(/"DB-/g) || []).length, 25);
  assert.ok(q.every(x => x.length < 500));
});
