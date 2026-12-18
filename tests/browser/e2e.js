// Browser check for DeleteBot. Usage: node e2e.js [shotsDir]
const { chromium } = require('playwright-core');
const fs = require('fs');
const BASE = process.env.BASE || 'http://localhost:8080/';
const SHOTS = process.argv[2] || __dirname + '/shots';
fs.mkdirSync(SHOTS, { recursive: true });
const EXE = process.env.HOME + '/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

let failures = 0, passes = 0;
// One Connect button on the page; where the email lives is chosen in the window it opens.
async function via(page, sel) { await page.click('#connectEmail'); await page.click(sel); }
function check(ok, label) { if (ok) passes++; else { failures++; console.log('FAIL', label); } }

const FAKE_GIS = `
window.__gis = { requested: [], revoked: [], revokedAt: 0 };
window.google = { accounts: { oauth2: {
  initTokenClient(cfg) { return { requestAccessToken() { __gis.requested.push(cfg.scope);
    setTimeout(() => cfg.callback({ access_token: 'tok-' + __gis.requested.length, expires_in: 3600, scope: cfg.scope + (cfg.include_granted_scopes ? ' https://www.googleapis.com/auth/gmail.readonly' : '') }), 10); } }; },
  hasGrantedAllScopes(resp, s) { return String(resp.scope).split(' ').includes(s); },
  revoke(t, cb) { __gis.revoked.push(t); __gis.revokedAt = Date.now(); setTimeout(() => cb({ successful: true }), 10); }
}, id: {
  initialize(cfg) { __gis.idcfg = cfg; },
  renderButton(el) { const b = document.createElement('button'); b.className = 'gsiBtn'; b.textContent = 'Continue with Google'; b.onclick = () => __gis.idcfg.callback({ credential: 'signed.id.token' }); el.appendChild(b); }
} } };`;

const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const FakeBox = require(ROOT + '/js/fakebox.js');
const { buildInbox } = require(ROOT + '/tests/fixtures/inbox.js');
const DAY = 864e5, NOW = Date.now();
const HIBP_URL = 'https://haveibeenpwned.com/api/v3/breaches';
// Invented breach list in HIBP's shape. Seabreeze matches a planted business; the rest test the skips.
const HIBP = [
  { Name: 'Seabreeze', Title: 'Seabreeze Hotel', Domain: 'seabreezehotel.com.au', BreachDate: '2021-04-09', DataClasses: ['Email addresses', 'Names'], IsVerified: true },
  { Name: 'KmartSpam', Title: 'Spam list', Domain: 'kmart.com.au', BreachDate: '2023-01-01', DataClasses: ['Email addresses'], IsVerified: true, IsSpamList: true },
  { Name: 'ColesUnverified', Title: 'Coles?', Domain: 'coles.com.au', BreachDate: '2022-01-01', DataClasses: ['Email addresses'], IsVerified: false }
];

// The test mailbox: planted businesses, friends, newsletters, plus inbox text that tries to become HTML.
function testBox(opts = {}) {
  const inbox = buildInbox(NOW, { newsletters: opts.newsletters == null ? 20 : opts.newsletters, perNewsletter: opts.perNewsletter || 3 });
  const msgs = inbox.messages;
  msgs.push({ id: 'x1', from: 'Evil <x@kmart.com.au>', to: 'alex@example.com', subject: '<img src=x onerror=alert(1)>', date: NOW - 2 * DAY, body: '', attachments: [] });
  msgs.push({ id: 'x2', from: '<script>alert(1)</script> <hi@weird-shop.com.au>', to: 'alex@example.com', subject: 'News', date: NOW - 2 * DAY, unsub: true, body: '', attachments: [] });
  return new FakeBox(msgs, { email: 'alex@example.com', failLabels: !!opts.failLabels });
}
function counted(box) { return box.messages.filter(m => !m.draft && !m.chat).length; }

async function mockGoogle(page, box, log, opts = {}) {
  await page.route('https://accounts.google.com/gsi/client', r => r.fulfill({ contentType: 'text/javascript', body: opts.gis || FAKE_GIS }));
  await page.route('https://oauth2.googleapis.com/tokeninfo', r => { log.push('TOKENINFO'); r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"invalid_token"}', headers: { 'access-control-allow-origin': '*' } }); });
  await page.route(HIBP_URL + '**', r => { log.push('HIBP ' + r.request().url()); r.fulfill({ contentType: 'application/json', body: JSON.stringify(opts.hibp || HIBP), headers: { 'access-control-allow-origin': '*' } }); });
  await page.route('https://gmail.googleapis.com/**', async r => {
    const req = r.request();
    log.push(req.method() + ' ' + req.url());
    const res = box.handle(req.method(), req.url(), req.postData());
    r.fulfill({ status: res.status, contentType: 'application/json', body: JSON.stringify(await res.json()), headers: { 'access-control-allow-origin': '*' } });
  });
}

async function newPage(browser, opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.viewport || { width: 1280, height: 900 }, reducedMotion: opts.reduced ? 'reduce' : 'no-preference' });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  const page = await ctx.newPage();
  const errors = [], requests = [];
  // A 400 from tokeninfo is expected: it's how we confirm the revoked token is dead.
  page.on('console', m => { if (m.type() === 'error' && !String((m.location() || {}).url).includes('oauth2.googleapis.com/tokeninfo')) errors.push(m.text()); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.dismiss(); });
  page.on('request', r => requests.push(r.url()));
  if (opts.config) await page.route('**/js/config.js*', r => r.fulfill({ contentType: 'text/javascript', body: 'window.DELETEBOT_CONFIG=Object.freeze(' + JSON.stringify(opts.config) + ');' }));
  return { ctx, page, errors, requests };
}

async function storageEmpty(page) {
  return page.evaluate(async () => {
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    return localStorage.length === 0 && sessionStorage.length === 0 && document.cookie === '' && dbs.length === 0;
  });
}

(async () => {
  const browser = await chromium.launch({ executablePath: EXE });

  /* ---------- Demo mode, desktop ---------- */
  {
    const { page, errors, requests, ctx } = await newPage(browser);
    await page.goto(BASE + '?demo');
    check(await page.isVisible('#demoBar'), 'demo banner visible');
    await page.screenshot({ path: SHOTS + '/1-start-desktop.png', fullPage: true });
    check(await page.$('#shareBox') === null && !(await page.textContent('#start')).includes('Help make DeleteBot better'), 'sign-on screen has no questions');
    await via(page, '#connect');
    await page.waitForSelector('#scan:not([hidden])');
    check(await page.isVisible('#scanShare .sharebox'), 'share card on the scan screen, after sign-in');
    check(await page.$$eval('#scanShare [aria-pressed="true"]', a => a.length) === 0, 'share: nothing pre-selected');
    await page.waitForSelector('#grid li', { timeout: 20000 });
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 30000 });
    check((await page.textContent('#liveDoneText')) === 'That’s everyone we found. Let’s clean it up.', 'scan end message');
    check(await page.isVisible('#toReview'), 'end has one button, no auto-advance');
    await page.screenshot({ path: SHOTS + '/1b-scan-desktop.png' });
    await page.click('#toReview');
    await page.waitForSelector('#review:not([hidden])');
    check(await page.isVisible('.firstfive'), 'Do these 5 first shown');
    check(/^Do these [1-5] first$/.test(await page.textContent('#ffTitle')), 'first-five title');
    const titles = await page.$$eval('#groups h2', a => a.map(x => x.textContent));
    check(titles.includes('You may have forgotten these') && titles.includes('You still use these') && titles.includes('Looks like you checked out as a guest') && titles.includes('We left these alone'), 'demo groups: ' + titles.join(' | '));
    check(await page.$eval('#groups', g => g.textContent.includes('Breached in 2024 (and 1 earlier)')), 'demo breach label');
    const perk = await page.$eval('.row[data-id="perkpile"] .hold', d => d.textContent);
    check(perk.includes('PP 0000 1234'), 'demo member number found');
    check(await page.$eval('.row[data-id="banksia"] input[value="skip"]', i => i.checked), 'bank defaults to skip');
    check(await page.$eval('.row[data-id="voltcave"] input[value="delete"]', i => i.checked), 'guest defaults to delete');
    check(await page.$eval('#rName', i => i.value) === 'Alex Nguyen', 'name found from To header');
    await page.screenshot({ path: SHOTS + '/2-review-desktop.png', fullPage: true });
    // change a choice: bar classes update
    await page.click('.row[data-id="perkpile"] label:has-text("Delete everything")');
    check(await page.$eval('.row[data-id="perkpile"] .hold', d => [...d.querySelectorAll('.line.gone .chip')].some(c => c.textContent === 'Name')), 'choice change moves Name to "Ask them to delete"');
    check(await page.$eval('.row[data-id="perkpile"] .hold', d => !d.querySelector('.line.keep')), 'nothing left under "They keep" after Delete everything');
    // read and edit the email
    await page.click('.row[data-id="perkpile"] .link');
    const body = await page.inputValue('#mailText');
    check(body.startsWith('Hi PerkPile Rewards privacy team,') && body.includes('Please close my account'), 'email draft matches choice');
    check((await page.textContent('#mailTag')).includes('Sent by me, from my own email, using DeleteBot.'), 'tag line shown in preview');
    await page.fill('#mailText', body + '\nEDITED');
    await page.click('#mailSave');
    // Use our picks puts every company back to our suggestion
    await page.click('.row[data-id="boltshed"] label:has-text("Skip")');
    await page.click('#usePicks');
    check(await page.$eval('.row[data-id="boltshed"] input[value="skip"]', i => !i.checked) && await page.$eval('.row[data-id="perkpile"] input[value="strip"]', i => i.checked), 'Use our picks resets choices');
    await page.click('.row[data-id="perkpile"] label:has-text("Delete everything")');
    check(await page.$eval('#mailTo', () => true), 'n/a');
    await page.click('#toConfirm');
    check((await page.textContent('#confTitle')).startsWith('Send '), 'confirm title');
    check(await page.$$eval('input[name=checkin]:checked', a => a.length) === 0, 'check-in: nothing pre-selected');
    check(await page.isChecked('#sumOn'), 'summary on by default');
    await page.uncheck('#tag');
    await page.check('input[name=checkin][value=no]');
    await page.click('#confSend');
    check(await page.isVisible('#confirm') && (await page.textContent('#confErr')).includes('Help make DeleteBot better'), 'share answer required before sending');
    await page.click('#confShare .shareYes');
    await page.uncheck('input[name=checkin][value=no]').catch(() => {});
    await page.evaluate(() => { document.querySelectorAll('input[name=checkin]').forEach(i => { i.checked = false; }); DBApp.state().checkin = null; });
    await page.click('#confSend');
    check(await page.isVisible('#confirm') && (await page.textContent('#confErr')).includes('check-ins'), 'check-in answer required');
    await page.check('input[name=checkin][value=no]');
    await page.click('#confSend');
    await page.waitForSelector('#send:not([hidden])');
    await page.waitForFunction(() => !document.querySelector('#toDone').disabled, null, { timeout: 20000 });
    const pre = await page.$eval('#slist [data-company="perkpile"] pre', p => p.textContent);
    check(!pre.includes('using DeleteBot'), 'tag off respected');
    check(/Subject: Privacy request: .* \[DB-[2-9A-HJKMNP-Z]{5}\]/.test(pre), 'subject has a DB reference');
    check(pre.includes('Reply-To: alex.nguyen+deletebot@example.com, replies@deletebot.example'), 'share yes: both Reply-To addresses');
    check(pre.includes("I’m writing from the email address on my account, alex.nguyen@example.com.") && pre.includes('please ask them all in one reply'), 'stronger first email');
    const statuses = await page.$$eval('#slist .status', a => a.map(x => x.textContent));
    check(statuses.length > 5 && statuses.every(s => s === 'Sent'), 'all demo statuses sent: ' + statuses.join(','));
    check(await page.$eval('#slist', s => s.textContent.includes('Formfold Tickets') && s.textContent.includes('Open their web form')), 'web form company listed separately');
    const hv = await page.$eval('#slist [data-company="x:harbourview-realty.example"] pre', p => p.textContent).catch(() => '');
    check(hv.includes('To: rentals@harbourview-realty.example') && hv.includes('Privacy request: please delete my personal information [DB-'), 'forgotten business emailed at the address from their emails');
    await page.click('#toDone');
    await page.waitForSelector('#done:not([hidden])');
    check(await page.isVisible('#finishBox') && (await page.textContent('#finishBox')).includes('Formfold Tickets'), 'form-only company under Finish this yourself');
    check((await page.textContent('#summaryBox')).includes('Your data deletion requests have been sent') || (await page.textContent('#summaryBox')).includes('In the real thing'), 'demo summary preview');
    check((await page.textContent('#watchText')).includes('Replies skip your inbox. Check your DeleteBot folder, because some companies set a deadline to confirm.'), 'last screen folder line');
    check((await page.textContent('#summaryBox')).includes('summary'), 'summary box shown');
    const share = await page.textContent('#shareText');
    check(/I just asked \d+ companies to delete my data\./.test(share) && !share.includes('PerkPile'), 'share has number only: ' + share);
    await page.click('#copy');
    await page.waitForFunction(() => document.querySelector('#copied').textContent !== '');
    check((await page.textContent('#copied')) === 'Copied', 'copy share works');
    check((await page.evaluate(() => navigator.clipboard.readText())).startsWith('I just asked'), 'clipboard has share text');
    check((await page.$$('#replies details')).length === 4, 'four reply templates');
    await page.screenshot({ path: SHOTS + '/3-done-desktop.png', fullPage: true });
    check(await storageEmpty(page), 'demo: nothing stored');
    check(errors.length === 0, 'demo console errors: ' + errors.join(' / '));
    const outside = requests.filter(u => !u.startsWith(BASE));
    check(outside.length === 0, 'demo contacts only our files: ' + outside.join(', '));
    await ctx.close();
  }

  /* ---------- Mode B on a phone ---------- */
  {
    const { page, errors, requests, ctx } = await newPage(browser, { viewport: { width: 390, height: 844 }, reduced: true });
    await page.goto(BASE);
    await page.screenshot({ path: SHOTS + '/4-start-phone.png', fullPage: true });
    await via(page, '#manual');
    await page.waitForSelector('#pick:not([hidden])');
    const total = await page.$$eval('#plist .row', a => a.length);
    check(total >= 40, 'picker lists companies: ' + total);
    await page.waitForFunction(() => document.querySelectorAll('#plist .mark.logo img').length > 0);
    const marks = await page.$$eval('#plist .row', rows => rows.map(r => ({ id: r.dataset.id, logo: !!r.querySelector('.mark.logo img'), ok: !!r.querySelector('.mark.logo img') && r.querySelector('.mark.logo img').naturalWidth > 0 })));
    check(marks.filter(m => m.logo).length >= 130 && marks.every(m => !m.logo || m.ok), 'picker shows company logos: ' + marks.filter(m => m.logo).length);
    check(marks.some(m => !m.logo) && (await page.$$eval('#plist .mark:not(.logo)', a => a.every(x => /^[A-Z0-9&]{1,2}$/.test(x.textContent)))), 'companies with no logo show initials');
    await page.click('#pickNext');
    check((await page.textContent('#pickSub')).includes('name'), 'asks for name first');
    await page.fill('#pName', 'Alex Nguyen');
    await page.fill('#pEmail', 'alex@example.com');
    await page.fill('#pSearch', 'kmart');
    await page.check('#p-kmart');
    await page.fill('#m-kmart', '4111 1111 1111 1111');
    check((await page.textContent('#m-kmart-e')).includes('card number'), 'card number refused');
    await page.fill('#m-kmart', 'KM 9988');
    await page.fill('#pSearch', 'uber');
    await page.check('#p-uber');
    await page.fill('#pSearch', 'officeworks');
    check(await page.$eval('#p-officeworks', i => i.disabled), 'no-contact company cannot be picked');
    await page.screenshot({ path: SHOTS + '/5-pick-phone.png', fullPage: true });
    await page.click('#pickNext');
    await page.waitForSelector('#review:not([hidden])');
    await page.screenshot({ path: SHOTS + '/6-review-phone.png', fullPage: true });
    await page.click('.row[data-id="kmart"] .link');
    const body = await page.inputValue('#mailText');
    check(body.includes('I’m writing from the email address on my account, alex@example.com. My member number is KM 9988.') && !/\[DB-/.test(body), 'manual email uses typed member number, no reference');
    await page.click('#mailCancel');
    await page.click('#toConfirm');
    await page.click('#confSend');
    await page.waitForSelector('#send:not([hidden])');
    const href = await page.getAttribute('#slist a.btn[href^="mailto:"]', 'href');
    check(href.startsWith('mailto:kmartprivacyofficer@kmart.com.au?subject=') && decodeURIComponent(href).includes(' using DeleteBot.'), 'mailto has address, subject and tag line');
    const formHref = await page.getAttribute('#slist a:has-text("Open their web form")', 'href');
    check(formHref.startsWith('https://help.uber.com/'), 'uber goes to its web form');
    await page.click('#slist button:has-text("Copy text")');
    check((await page.evaluate(() => navigator.clipboard.readText())).startsWith('Hi Kmart privacy team,'), 'copy text button copies email');
    await page.screenshot({ path: SHOTS + '/7-send-phone.png', fullPage: true });
    await page.check('#done-kmart');
    await page.click('#toDone');
    await page.waitForSelector('#done:not([hidden])');
    check((await page.textContent('#doneTitle')) === '1 company asked', 'manual done counts ticked');
    check(await page.isHidden('#revokeBox'), 'no Gmail box in manual mode');
    await page.screenshot({ path: SHOTS + '/8-done-phone.png', fullPage: true });
    const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
    check(scrollW <= 390, 'no sideways scroll on phone: ' + scrollW);
    check(await storageEmpty(page), 'manual: nothing stored');
    check(errors.length === 0, 'manual console errors: ' + errors.join(' / '));
    check(requests.every(u => u.startsWith(BASE) || u.startsWith('https://accounts.google.com/gsi/')), 'manual contacts only our files and Google sign-in');
    await ctx.close();
  }

  /* ---------- No client ID: clear message ---------- */
  {
    const { page, errors, ctx } = await newPage(browser, { config: { GOOGLE_CLIENT_ID: '', SENDING_ENABLED: false } });
    await page.goto(BASE);
    await via(page, '#connect');
    check((await page.textContent('#connectErr')).includes('client ID'), 'missing client ID explained');
    check(errors.length === 0, 'no-client console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- Mode A, pretend Google, sending OFF: full scan of the test inbox ---------- */
  const cfgBase = { GOOGLE_CLIENT_ID: 'test.apps.googleusercontent.com', SENDING_ENABLED: false, TEST_RECIPIENT: '', MAX_MESSAGES: 10000, BODIES_PER_COMPANY: 3, CONCURRENCY: 4, REQUESTS_PER_SECOND: 200 };
  const row = id => `.row[data-id="${id}"]`;
  const picked = (page, id) => page.$eval(row(id), r => { const c = r.querySelector('input[type=radio]:checked'); return c ? c.value : null; });
  {
    const log = [], box = testBox();
    const { page, errors, requests, ctx } = await newPage(browser, { config: cfgBase });
    await mockGoogle(page, box, log);
    await page.goto(BASE);
    await page.waitForFunction(() => window.google && window.google.accounts);
    await via(page, '#connect');
    await page.waitForSelector('#scan:not([hidden])');
    check(await page.$('#scanShare .sharebox') === null, 'share question hidden without a review address');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 60000 });
    const total = counted(box);
    check((await page.textContent('#liveSub')) === 'All ' + total.toLocaleString('en-AU') + ' emails checked', 'every email accounted for: ' + await page.textContent('#liveSub') + ' vs ' + total);
    check((await page.textContent('#liveWord')).endsWith('found'), 'counter no longer says "so far"');
    const stats = await page.$eval('#scanStats pre', p => p.textContent);
    check(stats.includes('Emails accounted for: ' + total + ' (complete)') && /Step 1, our 150 companies: \d+ s/.test(stats) && stats.includes('Searches that missed the email that led to them: 0'), 'scan details panel: ' + stats.split('\n').slice(0, 3).join(' | '));
    check(!/harbourside|kmart|coles|alex@/i.test(stats), 'scan details name no one');
    const tiles = await page.$$eval('#grid .nm', a => a.map(x => x.textContent));
    check(!tiles.some(t => /Sam|Priya|Joe/.test(t)), 'no tiles for people or not-sure senders: ' + tiles.join(','));
    check(tiles.includes('Harbourside Realty') && tiles.length === new Set(tiles).size, 'tiles once each, businesses included: ' + tiles.join(','));
    check((await page.textContent('#liveAnnounce')).length > 0, 'screen reader hears the count');
    const lists = log.filter(l => /messages\?/.test(l));
    check(lists.some(l => /q=.*from%3A.*OR.*to%3A/.test(l)), 'searches by sender (from OR to)');
    const reads = log.filter(l => /messages\/[^?]+\?/.test(l)).length;
    check(reads < total, 'does not read every email: ' + reads + ' reads for ' + total + ' emails (large-inbox ratio is checked in finder.test.js)');
    await page.click('#toReview');
    await page.waitForSelector('#review:not([hidden])');
    check(await page.isVisible('#disconnect'), 'disconnect visible while connected');
    const ids = await page.$$eval('#groups .row', a => a.map(r => r.dataset.id));
    check(['kmart', 'coles', 'telstra'].every(i => ids.includes(i)), 'list companies found: ' + ids.join(','));
    check(await page.$eval(row('kmart') + ' .hold', d => d.textContent.includes('KM 1234 5678')), 'member number from body');
    check(await page.$eval(row('telstra') + ' .hold', d => !/4111/.test(d.textContent)), 'card number not shown as member number');
    // Done item 9 and 10: the planted businesses and their defaults.
    check(await picked(page, 'x:harbourside-realty.com.au') === 'delete', '2016 rental application: delete');
    check(await picked(page, 'x:clearpath-mortgages.com.au') === 'delete', 'broker that didn\'t go ahead: delete');
    check(await picked(page, 'x:brightworks.com.au') === 'strip', 'old employer: strip it back');
    check(await picked(page, 'x:talentbridge.com.au') === 'delete', 'old recruiter: delete');
    check(await picked(page, 'x:seabreezehotel.com.au') === 'delete', 'past hotel stay: delete');
    check(await picked(page, 'x:oakfieldrealty.com.au') === 'delete', 'rejected rental: delete');
    check(await picked(page, 'x:northgateproperty.com.au') === 'skip', 'current landlord: skip');
    check(await picked(page, 'x:parkviewmedical.com.au') === 'skip', 'doctor: skip');
    check(!ids.some(i => /sam\.nguyen|priya/.test(i)), 'never suggests emailing a friend');
    check(ids.includes('x:joesplumbing.services@gmail.com') && await picked(page, 'x:joesplumbing.services@gmail.com') === null, 'small business on Gmail: not sure, nothing selected');
    check((await page.$$eval('#groups section.group h2', a => a.map(x => x.textContent))).includes('Not sure'), 'Not sure group shown');
    check(await page.$eval(row('x:harbourside-realty.com.au') + ' .evidence', m => m.textContent.includes('You sent 3 attachments in March 2016, including ‘drivers licence.pdf’.')), 'evidence line');
    check(await page.$eval(row('x:clearpath-mortgages.com.au') + ' .foot .addr', p => p.textContent.includes('admin@clearpath-mortgages.com.au') && p.textContent.includes('may be out of date')), 'shared office address, marked may be out of date');
    const groupsOrder = await page.$$eval('#groups section.group', a => a.map(s => s.querySelector('h2').textContent));
    check(groupsOrder[0] === 'You may have forgotten these', 'forgotten businesses come first');
    const firstForgotten = await page.$$eval('#groups section.group:first-of-type .row', a => a.slice(0, 3).map(r => r.dataset.id));
    check(firstForgotten.every(i => /harbourside|clearpath|oakfield/.test(i)), 'businesses sent ID or financial documents first: ' + firstForgotten);
    check(await page.$eval(row('x:seabreezehotel.com.au'), r => r.textContent.includes('Breached in 2021')), 'breach label year on a match');
    check(await page.$eval(row('kmart'), r => !r.querySelector('.breach')) && await page.$eval(row('coles'), r => !r.querySelector('.breach')), 'no label for spam-list or unverified breaches');
    await page.click(row('x:seabreezehotel.com.au') + ' .breach summary');
    check(await page.$eval(row('x:seabreezehotel.com.au') + ' .breach', d => d.textContent.includes('We don’t know if your details were in it.')), 'breach details are careful');
    check(await page.$('img[src="x"]') === null && await page.$('#groups script, #grid script') === null, 'inbox text not turned into HTML');
    const bodyReads = log.filter(l => /format=full&fields=payload$/.test(l)).length;
    check(bodyReads > 0 && bodyReads <= 9, 'few full emails read, only list companies: ' + bodyReads);
    // edit the address of a forgotten business
    await page.click(row('x:harbourside-realty.com.au') + ' .link');
    check(await page.isVisible('#mailAddrField') && (await page.inputValue('#mailAddr')) === 'rentals@harbourside-realty.com.au', 'address shown and editable');
    await page.fill('#mailAddr', 'no-reply@harbourside-realty.com.au');
    await page.click('#mailSave');
    check(await page.isVisible('#mail') && (await page.textContent('#mailAddrHint')).includes('no-reply'), 'no-reply address refused');
    await page.fill('#mailAddr', 'info@harbourside-realty.com.au');
    await page.click('#mailSave');
    check(await page.$eval(row('x:harbourside-realty.com.au') + ' .foot .addr', p => p.textContent.includes('info@harbourside-realty.com.au')), 'changed address used');
    await page.click('#toConfirm');
    check((await page.textContent('#confSend')) === 'Show what would be sent', 'dry run button label');
    await page.check('input[name=checkin][value=yes]');
    await page.click('#confSend');
    await page.waitForSelector('#send:not([hidden])');
    await page.waitForFunction(() => !document.querySelector('#toDone').disabled);
    await page.waitForFunction(() => window.__gis.revoked.length > 0);
    check(!log.some(l => l.includes('/send')), 'sending off: nothing sent');
    check(!(await page.evaluate(() => __gis.requested)).some(s => s.includes('gmail.send')), 'sending off: send permission never asked');
    check(!log.some(l => l.includes('/labels') || l.includes('/filters')), 'sending off: no label or filter made');
    check((await page.textContent('#folderNote')).includes('didn’t touch your Gmail'), 'dry run explains the folder');
    await page.click('#toDone');
    await page.waitForSelector('#done:not([hidden])');
    check((await page.textContent('#doneTitle')).includes('none sent'), 'dry run done title');
    check((await page.textContent('#revokeBox')).includes('Gmail access is gone'), 'revoke reported');
    check(await page.isHidden('#conn'), 'disconnect bar hidden after revoke');
    check(await page.$eval('#sentList', s => s.textContent.includes('To: kmartprivacyofficer@kmart.com.au') && s.textContent.includes('To: info@harbourside-realty.com.au')), 'shows what would be sent');
    check((await page.textContent('#summaryBox')).includes('Sending was off'), 'dry run: no summary sent');
    check(log.includes('TOKENINFO') && (await page.textContent('#revokeBox')).includes('old access no longer works'), 'old token checked dead');
    await page.screenshot({ path: SHOTS + '/9-dryrun-done.png', fullPage: true });
    check(await storageEmpty(page), 'gmail: nothing stored');
    check(errors.length === 0, 'gmail dry run console errors: ' + errors.join(' / '));
    const hosts = [...new Set(requests.map(u => new URL(u).origin))];
    check(hosts.every(h => [new URL(BASE).origin, 'https://accounts.google.com', 'https://gmail.googleapis.com', 'https://oauth2.googleapis.com', 'https://haveibeenpwned.com'].includes(h)), 'only our files, Google and the breach list: ' + hosts.join(', '));
    const hibpReqs = requests.filter(u => u.startsWith('https://haveibeenpwned.com'));
    check(hibpReqs.length === 1 && hibpReqs[0] === HIBP_URL, 'breach list fetched once, fixed URL, nothing personal: ' + hibpReqs.join(','));
    check(requests.filter(u => !u.startsWith('https://gmail.googleapis.com')).every(u => !/harbourside|kmart|coles|seabreeze|clearpath/i.test(u)), 'no request outside Gmail names a company');
    await ctx.close();
  }

  /* ---------- Stop scan: says how far it got, never complete ---------- */
  {
    const log = [], box = testBox({ newsletters: 120 });
    const { page, errors, ctx } = await newPage(browser, { config: Object.assign({}, cfgBase, { REQUESTS_PER_SECOND: 20 }) });
    await mockGoogle(page, box, log);
    await page.goto(BASE);
    await page.waitForFunction(() => window.google && window.google.accounts);
    await via(page, '#connect');
    await page.waitForSelector('#grid li', { timeout: 20000 });
    check(await page.isHidden('#scanStats'), 'scan details hidden while scanning');
    await page.click('#seeList');
    await page.waitForSelector('#review:not([hidden])');
    check((await page.textContent('#scanBanner')).startsWith('Still looking'), 'list open while the scan continues');
    await page.click('[data-id] input[value="skip"]').catch(() => {});
    await page.evaluate(() => DBApp.state().gmail.stop());
    await page.waitForFunction(() => document.querySelector('#scanBanner').textContent.startsWith('Scan stopped'), null, { timeout: 10000 });
    check(/^Scan stopped after [\d,]+ of [\d,]+ emails\. This list isn’t complete\./.test(await page.textContent('#scanBanner')), 'list banner says the scan stopped and is incomplete');
    await page.evaluate(() => DBApp.show('scan'));
    const t = await page.textContent('#liveDoneText');
    check(/^You stopped the scan after checking [\d,]+ of [\d,]+ emails\. This list isn’t complete\.$/.test(t), 'stopped scan says how far: ' + t);
    check(!t.includes('everyone'), 'partial scan never called complete');
    check(errors.length === 0, 'stop scan console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- Gmail speed test (?bench=fast) ---------- */
  {
    const log = [], box = testBox();
    const { page, errors, ctx } = await newPage(browser, { config: cfgBase });
    await mockGoogle(page, box, log);
    const limits = { scan: 60, from: 120, minimal: 200, thread: 30 }, seen = { scan: 0, from: 0, minimal: 0, thread: 0 };
    await page.route('https://gmail.googleapis.com/**', async r => {
      const u = r.request().url();
      const kind = /\/threads\//.test(u) ? 'thread' : /format=minimal/.test(u) ? 'minimal' : /metadataHeaders=Cc/.test(u) ? 'scan' : /\/messages\/[^/?]+\?format=metadata&metadataHeaders=From&fields/.test(u) ? 'from' : '';
      if (kind && ++seen[kind] > limits[kind]) return r.fulfill({ status: 403, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ error: { message: "Quota exceeded for quota metric 'Total Query Cost' and limit 'Units per minute per user'", errors: [{ reason: 'rateLimitExceeded' }] } }) });
      if (kind === 'thread') return r.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"messages":[]}' });
      return r.fallback();
    });
    await page.goto(BASE + '?bench=fast');
    await page.waitForFunction(() => window.google && window.google.accounts);
    await via(page, '#connect');
    await page.waitForSelector('#scanStats:not([hidden]) pre', { timeout: 60000 });
    const res = await page.textContent('#scanStats pre');
    check(/7 headers\): 60 accepted.*about 100 units each/.test(res), 'speed test: scan reads ' + res.split('\n')[1]);
    check(/only the From header: 120 accepted.*about 50 units each/.test(res), 'speed test: From-only reads');
    check(/Minimal reads.*: 200 accepted.*about 30 units each/.test(res), 'speed test: minimal reads');
    check(/Thread reads.*: 30 accepted.*about 200 units each/.test(res), 'speed test: thread reads');
    check(!/alex|kmart|@/i.test(res), 'speed test results name no one');
    const other = errors.filter(e => !/status of 403/.test(e));
    check(other.length === 0, 'speed test console errors (refusals aside): ' + other.join(' / '));
    await ctx.close();
  }

  /* ---------- Clean up the big Australian companies while the rest is scanned ---------- */
  {
    const log = [], box = testBox({ newsletters: 150 });
    const { page, errors, ctx } = await newPage(browser, { config: Object.assign({}, cfgBase, { REQUESTS_PER_SECOND: 25 }) });
    await mockGoogle(page, box, log);
    await page.goto(BASE);
    await page.waitForFunction(() => window.google && window.google.accounts);
    await via(page, '#connect');
    await page.waitForSelector('#seeList:not([hidden])', { timeout: 30000 });
    check(await page.isHidden('#liveDone'), 'known companies ready before the full scan ends');
    check((await page.textContent('#readyText')).includes('of the big companies on our list have your details'), 'ready message: ' + await page.textContent('#readyText'));
    const firstSweep = log.findIndex(l => l.includes('q=-in%3Achats%20-in%3Adrafts'));
    const firstKnown = log.findIndex(l => /q=(\(|%28)from%3A/.test(l));
    check(firstKnown !== -1 && (firstSweep === -1 || firstKnown < firstSweep), 'our companies are searched before the full sweep');
    await page.click('#seeList');
    await page.waitForSelector('#review:not([hidden])');
    check((await page.textContent('#scanBanner')).startsWith('Still looking'), 'banner shows the scan is still running');
    check(await page.isVisible('#scanBanner .spin') && await page.isVisible('#scanBanner .minibar'), 'loading circle and progress bar in the banner');
    await page.evaluate(() => window.scrollTo(0, 1500));
    const bannerTop = await page.$eval('#scanBanner', b => [b.getBoundingClientRect().top, document.getElementById('conn').getBoundingClientRect().bottom]);
    check(bannerTop[0] >= bannerTop[1] && bannerTop[0] < bannerTop[1] + 20, 'scan banner stays on screen when scrolling: ' + bannerTop.join(','));
    await page.evaluate(() => window.scrollTo(0, 0));
    // Rules: change many at once, and keep applying to businesses found later.
    check(await page.isVisible('.rules') && (await page.$$('.rulelist li')).length === 6, 'six quick rules shown');
    await page.selectOption('.rule[data-rule="unused"] .then select', 'strip');
    await page.check('#rule-unused');
    check((await page.textContent('#rulesDone')).startsWith('1 rule on.'), 'rule status: ' + await page.textContent('#rulesDone'));
    const before = await page.$$eval('#groups .row', a => a.map(r => r.dataset.id));
    check(['kmart', 'coles', 'telstra'].every(i => before.includes(i)), 'known companies listed first: ' + before.join(','));
    await page.click('.row[data-id="kmart"] label:has-text("Skip")');
    await page.waitForSelector('#lateGroup .row', { timeout: 60000 });
    check((await page.textContent('#lateGroup h2')) === 'Found while you were cleaning up', 'new finds have their own section');
    const after = await page.$$eval('#groups .row', a => a.map(r => r.dataset.id));
    check(JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before), 'rows already shown don\'t move');
    await page.waitForFunction(() => document.querySelector('#scanBanner').textContent.startsWith('Scan finished'), null, { timeout: 120000 });
    check(await page.$eval('.row[data-id="kmart"] input[value="skip"]', i => i.checked), 'choice kept while the list grew');
    const late = await page.$$eval('#lateGroup .row', a => a.map(r => r.dataset.id));
    check(late.includes('x:harbourside-realty.com.au') && late.includes('x:clearpath-mortgages.com.au'), 'forgotten businesses arrive at the bottom: ' + late.length);
    check(await picked(page, 'x:harbourside-realty.com.au') === 'strip', 'rule applied to a business found later');
    check((await page.textContent(row('x:harbourside-realty.com.au') + ' .rulenote')) === 'Set by your rule: Not used in 5 years or more.', 'row says which rule set it');
    check(await page.$eval('.row[data-id="kmart"] input[value="skip"]', i => i.checked), 'hand choice beats the rule');
    check(/^Fits \d+ business/.test(await page.textContent('#ruleN-guest')), 'rules that are off show how many they fit');
    await page.uncheck('#rule-unused');
    check(await picked(page, 'x:harbourside-realty.com.au') === 'delete', 'rule off: back to our suggestion');
    check(!late.some(i => /sam\.nguyen|priya/.test(i)), 'no friends added later either');
    check(new Set(after.concat(late)).size === (await page.$$('#groups .row')).length, 'no business listed twice');
    check(errors.length === 0, 'clean-while-scanning console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- 500 companies on a slowed-down CPU, and on a phone with reduced motion ---------- */
  {
    const log = [], box = testBox({ newsletters: 500, perNewsletter: 1 });
    const { page, errors, ctx } = await newPage(browser, { config: Object.assign({}, cfgBase, { REQUESTS_PER_SECOND: 400, CONCURRENCY: 8 }), viewport: { width: 390, height: 844 } });
    await mockGoogle(page, box, log);
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.goto(BASE);
    await page.waitForFunction(() => window.google && window.google.accounts);
    await page.evaluate(() => { window.__long = []; new PerformanceObserver(l => l.getEntries().forEach(e => __long.push(e.duration))).observe({ type: 'longtask', buffered: false }); });
    await via(page, '#connect');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 180000 });
    const n = await page.$$eval('#grid li', a => a.length);
    const long = await page.evaluate(() => __long);
    const worst = Math.max(0, ...long);
    check(n >= 500, '500+ tiles: ' + n);
    check(worst < 200 && long.filter(d => d > 100).length < 5, 'smooth with 500 tiles at 4x slower CPU: worst ' + Math.round(worst) + 'ms, ' + long.length + ' long tasks');
    const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
    check(scrollW <= 390, 'scan screen: no sideways scroll on phone: ' + scrollW);
    await page.screenshot({ path: SHOTS + '/11-scan-500-phone.png' });
    check(errors.length === 0, '500 console errors: ' + errors.join(' / '));
    await ctx.close();
  }
  {
    const log = [], box = testBox({ newsletters: 5 });
    const { page, ctx } = await newPage(browser, { config: cfgBase, reduced: true });
    await mockGoogle(page, box, log);
    await page.goto(BASE);
    await page.waitForFunction(() => window.google && window.google.accounts);
    await via(page, '#connect');
    await page.waitForSelector('#grid li');
    check(await page.$eval('#grid li', t => getComputedStyle(t).animationName === 'none'), 'reduced motion: tiles simply appear');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 30000 });
    await ctx.close();
  }

  /* ---------- Mode A, sending ON to a test address, sharing Yes ---------- */
  {
    const log = [], box = testBox();
    const { page, errors, ctx } = await newPage(browser, { config: Object.assign({}, cfgBase, { SENDING_ENABLED: true, TEST_RECIPIENT: 'me@example.net', REVIEW_ADDRESS: 'review@ours.example' }) });
    await mockGoogle(page, box, log);
    await page.goto(BASE);
    check(await page.isVisible('#testBar'), 'test recipient banner');
    await page.waitForFunction(() => window.google && window.google.accounts);
    await via(page, '#connect');
    await page.click('#scanShare .shareYes');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 60000 });
    await page.click('#toReview');
    const n = await page.evaluate(() => DBApp.state().rows.filter(r => r.choice && r.choice !== 'skip' && r.company.privacyEmail).length);
    await page.click('#toConfirm');
    check(await page.$('#confShare .sharebox') === null, 'share not asked twice once answered');
    await page.check('input[name=checkin][value=no]');
    await page.click('#confSend');
    await page.waitForSelector('#send:not([hidden])');
    await page.waitForFunction(() => !document.querySelector('#toDone').disabled && window.__gis.revoked.length > 0, null, { timeout: 30000 });
    const asked = await page.evaluate(() => __gis.requested);
    check(asked.some(s => s.includes('gmail.send') && s.includes('gmail.labels') && s.includes('gmail.settings.basic')), 'send, labels and settings asked at send time');
    check(box.labels.some(l => l.name === 'DeleteBot'), 'DeleteBot label created');
    const f = box.filters[0];
    check(f && f.criteria.to === 'alex+deletebot@example.com' && f.action.addLabelIds[0] === box.labels.find(l => l.name === 'DeleteBot').id && f.action.removeLabelIds[0] === 'INBOX', 'filter moves +deletebot mail out of the inbox');
    const sent = box.sent.map(x => x.raw);
    check(sent.length === n, 'one send per company: ' + sent.length + ' vs ' + n);
    check(sent.every(r => /^Reply-To: alex\+deletebot@example\.com, review@ours\.example\r?$/m.test(r)), 'share yes: Reply-To has both addresses');
    const refs = sent.map(r => (r.match(/\[(DB-[A-Z0-9]{5})\]/) || [])[1]);
    check(refs.every(Boolean) && new Set(refs).size === refs.length, 'each request has its own reference');
    const refFilters = box.filters.filter(x => x.criteria.query);
    const filed = refFilters.map(x => x.criteria.query).join(' ');
    check(refFilters.length >= 1 && refs.every(r => filed.includes('"' + r + '"')), 'every reference is in a filter, for replies that ignore Reply-To');
    check(refFilters.every(x => x.action.addLabelIds[0] === box.labels.find(l => l.name === 'DeleteBot').id && x.action.removeLabelIds[0] === 'INBOX'), 'reference filters file into DeleteBot and skip the inbox');
    check(sent.some(r => /Subject: Privacy request: please delete my personal information \[DB-/.test(r)), 'forgotten businesses get their own subject');
    check(!sent.some(r => /licence|payslip|passport/i.test(r.split('\n').filter(l => /^(Subject|To):/.test(l)).join(''))), 'no document names in headers');
    check(await page.isHidden('#retry'), 'no retry offered when all sent');
    check(await page.$$eval('#slist .meta', a => a.filter(x => x.textContent.startsWith('To ')).every(x => x.textContent.startsWith('To me@example.net'))), 'every email goes to the test address');
    await page.click('#toDone');
    await page.waitForSelector('#done:not([hidden])');
    const title = await page.textContent('#doneTitle');
    check(title === n + ' companies asked' || title === n + ' company asked', 'done count: ' + title);
    check((await page.textContent('#revokeBox')).includes('Gmail access is gone'), 'revoked after sending');
    check((await page.textContent('#folderBox')).includes('Filters and blocked addresses'), 'how to remove the filter');
    check(errors.length === 0, 'send console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- Share No: our address appears nowhere; folder failure asks first ---------- */
  {
    const log = [], box = testBox({ failLabels: true });
    const { page, errors, ctx } = await newPage(browser, { config: Object.assign({}, cfgBase, { SENDING_ENABLED: true, TEST_RECIPIENT: 'me@example.net', REVIEW_ADDRESS: 'review@ours.example' }) });
    await mockGoogle(page, box, log);
    await page.goto(BASE);
    await page.waitForFunction(() => window.google && window.google.accounts);
    await via(page, '#connect');
    await page.click('#scanShare .shareNo');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 60000 });
    await page.click('#toReview');
    await page.click('#toConfirm');
    await page.check('input[name=checkin][value=no]');
    await page.click('#confSend');
    await page.waitForSelector('#folderAsk[open]', { timeout: 10000 });
    check(box.sent.length === 0, 'folder failed: nothing sent before asking');
    await page.click('#folderGo');
    await page.waitForFunction(() => !document.querySelector('#toDone').disabled && window.__gis.revoked.length > 0, null, { timeout: 30000 });
    const sent = box.sent.map(x => x.raw);
    check(sent.length > 0 && sent.every(r => !r.includes('ours.example')), 'share no: review address appears nowhere');
    check(sent.every(r => /^Reply-To: alex\+deletebot@example\.com\r?$/m.test(r)), 'share no: Reply-To is only the +deletebot address');
    await page.click('#toDone');
    check((await page.textContent('#folderBox')).includes('replies will come to your inbox'), 'folder failure explained');
    check(!(await page.textContent('#watchText')).includes('skip your inbox'), 'no folder claim when it failed');
    check(errors.filter(e => !e.includes('403')).length === 0, 'share-no console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- Summary and check-ins: address confirmed early, summary only after access is removed ---------- */
  {
    const log = [], posts = [], box = testBox();
    const SVC = 'https://service.deletebot-placeholder.invalid';
    const { page, errors, ctx } = await newPage(browser, { config: Object.assign({}, cfgBase, { SENDING_ENABLED: true, TEST_RECIPIENT: 'me@example.net', SERVICE_URL: SVC }) });
    await mockGoogle(page, box, log);
    await page.route(SVC + '/**', r => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'Content-Type', 'access-control-allow-methods': 'POST' } });
      const url = r.request().url();
      posts.push({ url, at: Date.now(), headers: r.request().headers(), body: r.request().postData() });
      const reply = url.endsWith('/v1/ticket') ? { ticket: 'tkt.signed', email: 'alex@example.com', expires: Date.now() + 6 * 3600e3 } : { ok: true };
      r.fulfill({ contentType: 'application/json', body: JSON.stringify(reply), headers: { 'access-control-allow-origin': '*' } });
    });
    await page.goto(BASE);
    await page.waitForFunction(() => window.google && window.google.accounts);
    await via(page, '#connect');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 60000 });
    await page.click('#toReview');
    await page.click('#toConfirm');
    await page.check('input[name=checkin][value=yes]');
    check(await page.isVisible('#confWho') && (await page.textContent('#confWhoText')).includes('confirm your address with Google'), 'asks to confirm the address before sending');
    await page.click('#confSend');
    check((await page.textContent('#confErr')).includes('Confirm your address'), 'cannot send before confirming (or switching both off)');
    check(posts.length === 0, 'nothing goes to our service before the person confirms with Google');
    await page.click('#confGsi .gsiBtn');
    await page.waitForFunction(() => document.querySelector('#confWhoText').textContent.startsWith('Confirmed with Google'));
    check(posts.length === 1 && posts[0].url === SVC + '/v1/ticket' && JSON.parse(posts[0].body).idToken === 'signed.id.token', 'sign-in token swapped for a ticket early');
    await page.click('#confSend');
    await page.waitForFunction(() => !document.querySelector('#toDone').disabled && window.__gis.revoked.length > 0, null, { timeout: 30000 });
    await page.waitForFunction(() => document.querySelector('#summaryBox') && /emailed your summary/.test(document.querySelector('#summaryBox').textContent), null, { timeout: 10000 }).catch(() => {});
    await page.click('#toDone');
    await page.waitForFunction(() => /emailed your summary/.test(document.querySelector('#summaryBox').textContent), null, { timeout: 10000 });
    const sum = posts.filter(p => p.url === SVC + '/v1/summary');
    check(sum.length === 1, 'one summary call: ' + sum.length);
    const revokedAt = await page.evaluate(() => __gis.revokedAt);
    check(sum[0].at >= revokedAt && revokedAt > 0, 'summary sent after Gmail access was removed');
    const body = JSON.parse(sum[0].body);
    check(body.ticket === 'tkt.signed' && !('idToken' in body) && body.summary === true && body.checkins === true && body.accessRemoved === true, 'summary uses the ticket and the right flags');
    check(body.items.length > 0 && body.items.every(i => Object.keys(i).every(k => ['ref', 'companyId', 'name', 'ask', 'date', 'status'].includes(k)) && (('companyId' in i) !== ('name' in i))), 'each item has an ID from our list or a plain name, nothing else');
    check(body.items.some(i => i.name === 'Harbourside Realty'), 'forgotten business goes as a name only');
    check(!sum[0].body.includes('@') && !/KM 1234|licence|payslip|privacy team/i.test(sum[0].body), 'no addresses, numbers, documents or email text sent');
    check(!posts.some(p => p.body.includes('tok-') || JSON.stringify(p.headers).includes('tok-')), 'Gmail token never sent to our service');
    check((await page.textContent('#summaryBox')).includes('check in after 7 and 30 days'), 'check-ins confirmed');
    check(errors.length === 0, 'service console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- Second visit (demo): summary, sorting, follow-ups ---------- */
  {
    const { page, errors, requests, ctx } = await newPage(browser);
    await page.goto(BASE + '?demo');
    check((await page.textContent('#checkNote')).includes('We only look for your DeleteBot requests and their replies, then remove our access.'), 'home page notice');
    await page.click('#checkReplies');
    await page.waitForSelector('#checkActs:not([hidden])', { timeout: 20000 });
    check(await page.isVisible('#checkShare .sharebox'), 'share question asked again on the second visit, after sign-in');
    const src = await page.textContent('#checkSource');
    check(src.includes('found your DeleteBot summary') && src.includes('ignored 1 email'), 'trusted summary used, fake ignored: ' + src);
    const groups = await page.$$eval('#checkGroups h2', a => a.map(x => x.textContent));
    check(['They need something', 'They said no', 'Not sure: you tell us', 'No reply yet', 'Didn’t arrive', 'They say it’s deleted', 'Not sent last time'].every(g => groups.includes(g)), 'reply groups: ' + groups.join(' | '));
    check(!(await page.textContent('#checkGroups')).includes('Banksia'), 'fake summary company not used');
    const txt = id => page.$eval('#checkGroups [data-ref] h3', () => '');
    const sec = name => page.$eval('#checkGroups', (g, n) => [...g.querySelectorAll('section')].find(s => s.querySelector('h2').textContent === n).textContent, name);
    check((await sec('They say it’s deleted')).includes('PerkPile'), 'deleted reply sorted');
    check((await sec('They need something')).includes('Harvest Lane'), 'needs-ID reply sorted');
    check((await sec('They said no')).includes('Threadhouse'), 'refused reply sorted');
    check((await sec('Not sure: you tell us')).includes('Slice Parade'), 'unclear reply asks the person');
    check((await sec('No reply yet')).includes('Skyhop') && (await sec('No reply yet')).includes('confirmed they got it'), 'auto-reply counts as received, still waiting');
    check((await sec('They said no')).includes('OAIC'), 'OAIC explained after 30 days');
    check((await sec('No reply yet')).includes('only been 3 days'), 'no chase before 7 days');
    check((await sec('Not sent last time')).includes('Ironyard Gym') && !(await sec('Not sent last time')).includes('failed-'), 'failed request from the summary shown, no made-up reference');
    check((await sec('Didn’t arrive')).includes('Harbourview Realty') && (await sec('Didn’t arrive')).includes('came back undelivered'), 'bounce found by reference');
    const stepFollow = await page.$eval('#checkGroups [data-ref] textarea[id^="fu-"]', () => '').catch(() => '');
    const stepText = await page.$$eval('#checkGroups article', a => { const r = a.find(x => x.querySelector('h3').textContent === 'Stepstone Recruitment'); return r ? r.querySelector('textarea').value : ''; });
    check(stepText.startsWith('Hi Stepstone Recruitment,\n') && stepText.includes('same email address we used before'), 'forgotten business gets its own follow-up wording');
    // bounce: change the address and send the request again
    const hvRow = await page.$('xpath=//article[.//h3[text()="Harbourview Realty"]]');
    const addr = await hvRow.$('input[type=email]');
    await addr.fill('info@harbourview-realty.example');
    await addr.dispatchEvent('change');
    check((await sec('Didn’t arrive')).includes('Send the request again to info@harbourview-realty.example'), 'bounced request can go to a new address');
    const needsText = await page.$eval('#checkGroups section textarea', t => t.value);
    check(!/licence|passport/i.test(needsText.split('\n').filter(l => /attach|here is|enclosed/i.test(l)).join('')), 'no ID sent');
    // unclear: person decides
    const slice = await page.$('#checkGroups [data-ref] >> xpath=//h3[text()="Slice Parade Pizza"]/../..');
    await slice.$eval('input[value="refused"]', i => i.click());
    check((await sec('They said no')).includes('Slice Parade'), 'person can sort an unclear reply');
    // check inbox for one company
    const loop = await page.$('xpath=//article[.//h3[text()="Loopline Mobile"]]');
    await (await loop.$('button.link')).click();
    await page.waitForFunction(() => document.querySelector('#checkGroups').textContent.includes('Found 1 email'));
    check((await sec('They say it’s deleted')).includes('Loopline'), 'check my inbox finds a reply outside the folder');
    check(await page.$('#checkGroups a[href*="example"]') === null, 'no links from replies made clickable');
    await page.fill('#v2Name', 'Alex Nguyen');
    await page.click('#sendAll');
    check((await page.textContent('#checkErr')).includes('Help make DeleteBot better'), 'follow-ups wait for the share answer');
    await page.click('#checkShare .shareNo');
    const before = await page.textContent('#sendAll');
    await page.click('#sendAll');
    await page.waitForSelector('#checkDone:not([hidden])', { timeout: 20000 });
    const out = await page.evaluate(() => DBApp.state().gmail.box.sent.map(m => {
      const raw = m.raw;
      return { threadId: m.threadId, to: (raw.match(/^To: (.*)$/m) || [])[1], subject: (raw.match(/^Subject: (.*)$/m) || [])[1], inReplyTo: (raw.match(/^In-Reply-To: (.*)$/m) || [])[1], refs: (raw.match(/^References: (.*)$/m) || [])[1], replyTo: (raw.match(/^Reply-To: (.*)$/m) || [])[1] };
    }));
    const hv = out.find(o => o.threadId === 'thread-harvestlane');
    check(hv && hv.inReplyTo === '<reply-harvestlane@harvestlane.example>' && hv.refs.includes('@mail.gmail.example>') && /^Re: /.test(hv.subject), 'follow-up in the same thread with threading headers');
    check(out.find(o => o.threadId === 'thread-sliceparade'), 'unclear reply answered in the original request thread');
    check(new Set(out.map(o => o.threadId)).size === out.length, 'one follow-up per company: ' + out.map(o => o.threadId).join(','));
    check(out.every(o => o.replyTo === 'alex.nguyen+deletebot@example.com'), 'follow-ups: Reply-To is +deletebot only (share no)');
    check(!out.some(o => o.threadId === 'thread-voltcave'), 'no chase-up before 7 days');
    const resent = out.find(o => o.to === 'info@harbourview-realty.example');
    check(resent && !resent.threadId && !resent.inReplyTo && /^Privacy request: please delete my personal information \[DB-/.test(resent.subject), 'bounced request sent again, new address, original subject');
    check((await page.textContent('#summaryBox2')).includes('Your DeleteBot update'), 'update summary built after access ends');
    check(/Send all \(\d\)/.test(before), 'send all count: ' + before);
    check((await page.textContent('#revokeBox2')).includes('access would end here'), 'second visit ends access (demo)');
    check(await page.isHidden('#checkActs'), 'send all cannot be pressed twice');
    check(await storageEmpty(page), 'second visit: nothing stored');
    check(errors.length === 0, 'second visit console errors: ' + errors.join(' / '));
    check(requests.filter(u => !u.startsWith(BASE)).length === 0, 'second visit demo contacts only our files');
    await page.screenshot({ path: SHOTS + '/10-check-done.png', fullPage: true });
    await ctx.close();
  }

  /* ---------- Second visit, sharing Yes: replies that missed us, sent only on request ---------- */
  {
    const { page, errors, ctx } = await newPage(browser);
    await page.goto(BASE + '?demo');
    await page.click('#checkReplies');
    await page.waitForSelector('#checkActs:not([hidden])', { timeout: 20000 });
    await page.click('#checkShare .shareYes');
    await page.click('#checkFinish');
    await page.waitForSelector('#shareFwd:not([hidden])');
    const t = await page.textContent('#shareFwd');
    check(t.includes('1 reply didn’t reach us') && t.includes('PerkPile') && !t.includes('Harvest'), 'shows exactly which replies missed us');
    check(await page.evaluate(() => DBApp.state().gmail.box.sent.length) === 0, 'nothing forwarded before pressing');
    await page.click('#shareFwd .btn:not(.alt)');
    await page.waitForFunction(() => document.querySelector('#shareFwd').textContent.includes('sent to our team'));
    const fw = await page.evaluate(() => DBApp.state().gmail.box.sent.map(m => m.raw));
    check(fw.length === 1 && /^To: replies@deletebot\.example/m.test(fw[0]), 'forwarded to the review address only');
    check((await page.textContent('#revokeBox2')).includes('access would end here'), 'access removed after forwarding');
    check(errors.length === 0, 'share-yes second visit errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- Second visit with the summary deleted: Sent mail fallback ---------- */
  {
    const { page, errors, ctx } = await newPage(browser);
    await page.goto(BASE + '?demo=nosummary');
    await page.click('#checkReplies');
    await page.waitForSelector('#checkActs:not([hidden])', { timeout: 20000 });
    check((await page.textContent('#checkSource')).includes('used your Sent mail'), 'falls back to Sent mail');
    const names = await page.$$eval('#checkGroups h3', a => a.map(x => x.textContent));
    check(names.includes('PerkPile Rewards') && names.includes('Harvest Lane Grocers') && !names.includes('Ironyard Gym'), 'sent fallback finds requests: ' + names.join(','));
    check(names.includes('Harbourview Realty') && names.includes('Stepstone Recruit'), 'businesses not on our list found from Sent mail (named from the address): ' + names.join(','));
    check(errors.length === 0, 'fallback console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- Revoke failure is reported honestly ---------- */
  {
    const log = [], box = testBox();
    const { page, ctx } = await newPage(browser, { config: cfgBase });
    await mockGoogle(page, box, log, { gis: FAKE_GIS.replace('cb({ successful: true })', 'cb({ successful: false, error: "x" })') });
    await page.goto(BASE);
    await page.waitForFunction(() => window.google && window.google.accounts);
    await via(page, '#connect');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 60000 });
    await page.click('#disconnect');
    await page.waitForSelector('#flash');
    check((await page.textContent('#flash')).includes("couldn't confirm"), 'disconnect failure reported');
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
