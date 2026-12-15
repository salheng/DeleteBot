const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../js/summary.js');

const base = { kind: 'first', firstName: 'Alex Nguyen', folder: true, accessRemoved: true, checkins: true, checkinFrom: '2026-12-14', siteUrl: 'https://site.example/' };
const items = [
  { name: 'Harbour Lane Real Estate', ref: 'DB-7K2Q9', date: '2026-12-14', ask: 'delete', status: 'sent' },
  { name: 'BrightPath Recruitment', ref: 'DB-3M8XT', date: '2026-12-14', ask: 'delete', status: 'sent' },
  { name: 'Coastline Car Hire', ref: 'DB-9R4WB', date: '2026-12-14', ask: 'delete', status: 'sent' },
  { name: 'Everyday Basket Rewards', ref: 'DB-2H6VN', date: '2026-12-14', ask: 'strip', status: 'sent' },
  { name: 'Marlowe & Finch', ref: 'DB-5T7KC', date: '2026-12-14', ask: 'strip', status: 'sent', tip: { kind: 'form', url: 'https://marlowe.example/delete', signIn: false, tested: false } },
  { name: 'Northside Home Loans', ref: 'DB-8P3QA', date: '2026-12-14', ask: 'delete', status: 'failed' }
];
const finish = [{ name: 'Ticket Central', kind: 'account', url: 'https://ticketcentral.example/account', paste: 'Please close my account and delete all personal information you don’t legally need to keep.' }];

test('matches the template when some sent, one failed, with check-ins', () => {
  const s = S.build({ ...base, items, finish });
  assert.equal(s.subject, 'Your data deletion requests have been sent');
  const t = s.text;
  for (const line of [
    'Hi Alex,', 'Nice work. You just asked 5 businesses to delete your data.',
    'DELETE EVERYTHING\nBusiness | Sent | Reference\nHarbour Lane Real Estate | 14 Dec 2026 | DB-7K2Q9\nBrightPath Recruitment | 14 Dec 2026 | DB-3M8XT\nCoastline Car Hire | 14 Dec 2026 | DB-9R4WB',
    'KEEP MY ACCOUNT, DELETE THE EXTRAS\nBusiness | Sent | Reference\nEveryday Basket Rewards | 14 Dec 2026 | DB-2H6VN\nMarlowe & Finch | 14 Dec 2026 | DB-5T7KC',
    '  Tip: Marlowe & Finch also has a delete form, which may be faster: https://marlowe.example/delete',
    'FINISH THIS ONE YOURSELF\nTicket Central only takes requests through your account: https://ticketcentral.example/account',
    'Paste this: "Please close my account and delete all personal information you don’t legally need to keep."',
    'THIS ONE DIDN’T SEND\nNorthside Home Loans: the email didn’t go through. Try again next time you visit DeleteBot.',
    'WHAT HAPPENS NEXT\n- Replies go to the DeleteBot folder in your Gmail, not your inbox. Check it this week, as some businesses may set a deadline to confirm.',
    '- If someone asks for ID, don’t send it straight away. Ask if they can confirm it’s you another way.',
    '- Some businesses may have to keep certain records by law. We asked them to tell you what they’re keeping and why.',
    '- We’ll check in on 21 December and 13 January.',
    'Check my replies: https://site.example/?check',
    'We’ve removed our access to your Gmail, and we don’t keep this list. Save this email, because DeleteBot uses it to find your requests next time.',
    'Your data. Your call.\nDeleteBot'
  ]) assert.ok(t.includes(line), 'missing: ' + line);
  assert.ok(!/deleted your|we deleted|have been deleted/i.test(t), 'says asked, never deleted');
  assert.ok(!t.includes('Northside Home Loans |'), 'failed not counted as sent');
});

test('one business, all sent, check-ins off, no finish section', () => {
  const t = S.build({ ...base, checkins: false, items: [items[0]] }).text;
  assert.ok(t.includes('You just asked 1 business to delete your data.'));
  assert.ok(!t.includes('KEEP MY ACCOUNT') && !t.includes('FINISH') && !t.includes('DIDN’T SEND') && !t.includes('check in on'));
});

test('none sent: no "Nice work", says what went wrong', () => {
  const s = S.build({ ...base, items: [{ ...items[5] }, { ...items[0], status: 'failed' }] });
  assert.equal(s.subject, 'Your data deletion requests didn’t send');
  assert.ok(!s.text.includes('Nice work'));
  assert.ok(s.text.includes('None of your requests were sent.'));
  assert.ok(s.text.includes('THESE DIDN’T SEND'), 'plural heading');
  assert.ok(!s.text.includes('WHAT HAPPENS NEXT'));
});

test('folder not set up, and access not removed', () => {
  const t = S.build({ ...base, folder: false, accessRemoved: false, items }).text;
  assert.ok(t.includes('Replies will come to your inbox.'));
  assert.ok(t.includes('We couldn’t remove our Gmail access. Remove it here: https://myaccount.google.com/permissions'));
  assert.ok(!t.includes('We’ve removed our access'));
});

test('update summary groups by reply and keeps the original references and dates', () => {
  const s = S.build({ ...base, kind: 'update', items: [
    { ...items[0], status: 'deleted' }, { ...items[1], status: 'needs' }, { ...items[2], status: 'refused' }, { ...items[3], status: 'noreply' }] });
  assert.equal(s.subject, 'Your DeleteBot update');
  assert.ok(s.text.includes('DELETED\nBusiness | Sent | Reference\nHarbour Lane Real Estate | 14 Dec 2026 | DB-7K2Q9'));
  assert.ok(s.text.includes('NEEDS SOMETHING') && s.text.includes('REFUSED') && s.text.includes('NO REPLY YET'));
  const p = S.parse(s.text);
  assert.deepEqual(p.items.map(i => i.section), ['deleted', 'needs', 'refused', 'noreply']);
});

test('reads its own tables back, with no links or addresses', () => {
  const s = S.build({ ...base, items, finish });
  const p = S.parse(s.text);
  assert.deepEqual(p.items.map(i => [i.name, i.date, i.ref, i.section]), [
    ['Harbour Lane Real Estate', '2026-12-14', 'DB-7K2Q9', 'delete'], ['BrightPath Recruitment', '2026-12-14', 'DB-3M8XT', 'delete'],
    ['Coastline Car Hire', '2026-12-14', 'DB-9R4WB', 'delete'], ['Everyday Basket Rewards', '2026-12-14', 'DB-2H6VN', 'strip'],
    ['Marlowe & Finch', '2026-12-14', 'DB-5T7KC', 'strip']]);
  assert.deepEqual(p.failed, ['Northside Home Loans']);
  assert.ok(!JSON.stringify(p).includes('http'));
  assert.equal(S.parse('Hello\nnothing here'), null);
});

test('names are plain text: pipes and line breaks removed, length limited', () => {
  assert.equal(S.cleanName('A | B\nBcc: x'), 'A B Bcc: x');
  assert.equal(S.cleanName('x'.repeat(200)).length, 80);
  assert.equal(S.looksLikeLink('smith-realty.com.au'), true);
  assert.equal(S.looksLikeLink('Smith Realty'), false);
});
