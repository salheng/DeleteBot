// Browser checks for Outlook (Microsoft Graph) and the picker's webmail links.
// Run with the site served at http://localhost:8080:
//   NODE_PATH=<playwright>/node_modules node tests/browser/outlook-e2e.js
const { chromium } = require('playwright-core');
const fs = require('fs');
const BASE = process.env.BASE || 'http://localhost:8080/';
const SHOTS = process.argv[2] || __dirname + '/shots';
fs.mkdirSync(SHOTS, { recursive: true });
const EXE = process.env.HOME + '/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
let passes = 0, failures = 0;
// One Connect button on the page; where the email lives is chosen in the window it opens.
async function via(page, sel) { await page.click('#connectEmail'); await page.click(sel); }
function check(ok, label) { if (ok) passes++; else { failures++; console.log('FAIL', label); } }

const ROOT = require('path').resolve(__dirname, '../..');
const FakeBox = require(ROOT + '/js/fakebox.js');
const { buildInbox } = require(ROOT + '/tests/fixtures/inbox.js');
const DAY = 864e5, NOW = Date.now();
const CORS = { 'access-control-allow-origin': '*' };

function testMessages() {
  const msgs = buildInbox(NOW, { newsletters: 20, perNewsletter: 3 }).messages;
  msgs.push({ id: 'x1', from: 'Evil <x@kmart.com.au>', to: 'alex@example.com', subject: '<img src=x onerror=alert(1)>', date: NOW - 2 * DAY, body: '', attachments: [] });
  msgs.push({ id: 'x2', from: '<script>alert(1)</script> <hi@weird-shop.com.au>', to: 'alex@example.com', subject: 'News', date: NOW - 2 * DAY, unsub: true, body: '', attachments: [] });
  return msgs;
}

// "Name <a@b.com>, c@d.com" -> [{ emailAddress: { name, address } }]
function people(line) {
  return String(line || '').split(/,(?![^<]*>)/).map(s => s.trim()).filter(Boolean).map(s => {
    const m = s.match(/^(.*?)\s*<([^<>]+)>\s*$/);
    return { emailAddress: m ? { name: m[1].replace(/^"|"$/g, ''), address: m[2] } : { name: '', address: s } };
  });
}

// A pretend Microsoft Graph mailbox built from the same planted messages the Gmail tests use.
function fakeGraph(msgs, me) {
  const folders = { sentitems: 'F-SENT', drafts: 'F-DRAFT', deleteditems: 'F-DEL', junkemail: 'F-JUNK' };
  const list = msgs.filter(m => !m.chat).slice().sort((a, b) => b.date - a.date);
  const state = { sent: [], calls: [] };
  state.handle = (method, url, body) => {
    state.calls.push(method + ' ' + url);
    const u = new URL(url), p = u.pathname.replace('/v1.0/me', '');
    let m;
    if (p === '') return [200, { mail: me, userPrincipalName: me }];
    if ((m = p.match(/^\/mailFolders\/(\w+)$/))) return [200, { id: folders[m[1]] }];
    if (p === '/messages') {
      const skip = +(u.searchParams.get('$skip') || 0), size = 100;
      const value = list.slice(skip, skip + size).map(x => ({
        id: 'AAMk-' + x.id, conversationId: 'conv-' + (x.threadId || x.id),
        receivedDateTime: new Date(x.date).toISOString(), sentDateTime: new Date(x.date).toISOString(),
        from: people(x.from)[0] || null, toRecipients: people(x.to), ccRecipients: people(x.cc), replyTo: people(x.replyTo),
        subject: x.subject || '', hasAttachments: !!(x.attachments || []).length,
        parentFolderId: x.sent ? folders.sentitems : x.draft ? folders.drafts : 'F-INBOX', isDraft: !!x.draft
      }));
      const out = { value };
      if (skip + size < list.length) out['@odata.nextLink'] = 'https://graph.microsoft.com/v1.0/me/messages?$skip=' + (skip + size);
      return [200, out];
    }
    const find = id => list.find(x => 'AAMk-' + x.id === decodeURIComponent(id));
    if ((m = p.match(/^\/messages\/([^/]+)\/attachments$/))) return [200, { value: (find(m[1]).attachments || []).map(name => ({ name })) }];
    if ((m = p.match(/^\/messages\/([^/]+)$/))) {
      const x = find(m[1]);
      if (!x) return [404, { error: { code: 'ErrorItemNotFound' } }];
      const sel = u.searchParams.get('$select');
      if (sel === 'internetMessageHeaders') return [200, { internetMessageHeaders: x.unsub ? [{ name: 'List-Unsubscribe', value: '<mailto:u@x.invalid>' }] : [{ name: 'Subject', value: x.subject }] }];
      if (sel === 'body') return [200, { body: { contentType: 'text', content: x.body || '' } }];
    }
    if (p === '/sendMail' && method === 'POST') { state.sent.push(Buffer.from(body, 'base64').toString('utf8')); return [202, null]; }
    return [400, { error: { code: 'BadRequest', message: 'not faked: ' + p } }];
  };
  return state;
}

// Microsoft sign-in: the pop-up's authorise page sends it straight back with a code (or an error).
async function mockMicrosoft(ctx, graph, opts = {}) {
  const auth = { asked: [], tokens: 0 };
  await ctx.route('https://login.microsoftonline.com/**', async r => {
    const req = r.request(), u = new URL(req.url());
    if (u.pathname.endsWith('/authorize')) {
      auth.asked.push(u.searchParams.get('scope'));
      check(u.searchParams.get('code_challenge_method') === 'S256' && (u.searchParams.get('code_challenge') || '').length >= 43, 'PKCE challenge sent');
      check(u.searchParams.get('redirect_uri') === BASE + 'ms-done.html', 'returns to our blank page');
      check(u.searchParams.get('response_mode') === 'fragment', 'answer comes back in the # part, never sent to a server');
      // opts.bare: the host drops '.html' (Cloudflare's auto-trailing-slash sends /ms-done.html to /ms-done).
      const back = new URL(BASE + (opts.bare ? 'ms-done' : 'ms-done.html'));
      const ans = new URLSearchParams();
      ans.set('state', opts.badState ? 'nope' : u.searchParams.get('state'));
      if (opts.error) { ans.set('error', opts.error[0]); ans.set('error_description', opts.error[1]); }
      else ans.set('code', 'CODE-' + auth.asked.length);
      back.hash = ans.toString();
      if (opts.hold) await opts.hold;
      return r.fulfill({ status: 302, headers: { location: back.href } });
    }
    if (u.pathname.endsWith('/token')) {
      const form = new URLSearchParams(req.postData());
      check(form.get('grant_type') === 'authorization_code' && form.get('code_verifier') && !form.get('client_secret'), 'token: code + verifier, no secret');
      auth.tokens++;
      const scope = form.get('scope').split(' ').map(s => 'https://graph.microsoft.com/' + s).join(' ');
      return r.fulfill({ contentType: 'application/json', headers: CORS, body: JSON.stringify({ token_type: 'Bearer', access_token: 'MS-TOKEN-' + auth.tokens, expires_in: 3600, scope, refresh_token: 'NEVER-KEEP', id_token: 'x.y.z' }) });
    }
    r.fulfill({ status: 404, body: '' });
  });
  await ctx.route('https://graph.microsoft.com/**', async r => {
    const req = r.request();
    check(/^Bearer MS-TOKEN-\d$/.test(req.headers().authorization || ''), 'Graph call carries the token');
    if (req.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: Object.assign({ 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }, CORS) });
    const [status, body] = graph.handle(req.method(), req.url(), req.postData());
    r.fulfill({ status, contentType: 'application/json', headers: CORS, body: body == null ? '' : JSON.stringify(body) });
  });
  return auth;
}

async function newPage(browser, opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.viewport || { width: 1280, height: 900 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  const page = await ctx.newPage();
  const errors = [], requests = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.dismiss(); });
  ctx.on('request', r => requests.push(r.url()));
  if (opts.config) await ctx.route('**/js/config.js*', r => r.fulfill({ contentType: 'text/javascript', body: 'window.DELETEBOT_CONFIG=Object.freeze(' + JSON.stringify(opts.config) + ');' }));
  await ctx.route('https://accounts.google.com/gsi/client', r => r.fulfill({ contentType: 'text/javascript', body: 'window.google={accounts:{oauth2:{}}};' }));
  await ctx.route('https://haveibeenpwned.com/**', r => r.fulfill({ contentType: 'application/json', headers: CORS, body: '[]' }));
  return { ctx, page, errors, requests };
}
const cfg = { GOOGLE_CLIENT_ID: '', MICROSOFT_CLIENT_ID: '00000000-test', SENDING_ENABLED: false, TEST_RECIPIENT: '', MAX_MESSAGES: 10000, BODIES_PER_COMPANY: 3, CONCURRENCY: 4, REQUESTS_PER_SECOND: 200 };

(async () => {
  const browser = await chromium.launch({ executablePath: EXE });

  /* ---------- What the Gmail scan finds in the planted mailbox, to compare against ---------- */
  let gmailRows = [];
  {
    const box = new FakeBox(testMessages(), { email: 'alex@example.com' });
    const { page, ctx } = await newPage(browser, { config: Object.assign({}, cfg, { GOOGLE_CLIENT_ID: 'test.apps.googleusercontent.com' }) });
    await ctx.route('https://gmail.googleapis.com/**', async r => {
      const req = r.request(), res = box.handle(req.method(), req.url(), req.postData());
      r.fulfill({ status: res.status, contentType: 'application/json', body: JSON.stringify(await res.json()), headers: CORS });
    });
    // Skip Google's pop-up: a fake sign-in that hands over a token straight away.
    await ctx.route('https://accounts.google.com/gsi/client', r => r.fulfill({ contentType: 'text/javascript', body:
      'window.google={accounts:{oauth2:{initTokenClient:function(o){return{requestAccessToken:function(){o.callback({access_token:"G",expires_in:3600})}}},hasGrantedAllScopes:function(){return true},revoke:function(t,cb){cb({successful:true})}}}};' }));
    await ctx.route('https://oauth2.googleapis.com/**', r => r.fulfill({ status: 400, headers: CORS, body: '{}' }));
    await page.goto(BASE);
    await page.waitForFunction(() => window.google && google.accounts.oauth2.initTokenClient);
    await via(page, '#connect');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 60000 });
    // The review rows are built when the person opens the list.
    await page.click('#toReview');
    await page.waitForSelector('#review:not([hidden])');
    gmailRows = await page.evaluate(() => DBApp.state().rows.map(r => r.id).sort());
    await ctx.close();
  }

  /* ---------- Outlook: sign in, scan, review, send to a test address, then the honest disconnect ---------- */
  {
    const graph = fakeGraph(testMessages(), 'alex@example.com');
    const { page, errors, requests, ctx } = await newPage(browser, { config: Object.assign({}, cfg, { SENDING_ENABLED: true, TEST_RECIPIENT: 'me@example.net' }) });
    const auth = await mockMicrosoft(ctx, graph);
    await page.goto(BASE);
    check(await page.isVisible('#connectEmail') && !(await page.isVisible('#connect')) && !(await page.isVisible('#connectMs')), 'one connect button on the page');
    await page.screenshot({ path: SHOTS + '/o1-start-desktop.png' });
    await page.click('#connectEmail');
    check(await page.isVisible('#connect') && await page.isVisible('#connectMs'), 'Gmail and Outlook offered in the connect window');
    check(await page.isVisible('#viaYahoo') && await page.isVisible('#viaIcloud') && await page.isVisible('#manual'), 'picker offered for other providers');
    await page.waitForTimeout(250);
    await page.screenshot({ path: SHOTS + '/o1b-connect-window.png' });
    await page.click('#connectMs');
    check(!(await page.isVisible('#connectDlg')), 'connect window closes once a provider is picked');
    await page.waitForSelector('#scan:not([hidden])', { timeout: 15000 });
    check(auth.asked[0] === 'User.Read Mail.Read', 'read access only at sign-in: ' + auth.asked[0]);
    check(ctx.pages().length === 1, 'pop-up closed after sign-in');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 60000 });
    check((await page.textContent('#connText')).startsWith('Outlook connected: alex@example.com'), 'bar says Outlook');
    check((await page.textContent('#disconnect')) === 'Disconnect Outlook', 'disconnect button says Outlook');
    check((await page.textContent('#liveDoneText')) === 'That’s everyone we found. Let’s clean it up.', 'Outlook scan completes: ' + await page.textContent('#liveDoneText'));
    const listCalls = graph.calls.filter(c => /\/me\/messages\?/.test(c)).length;
    console.log('  Graph requests for the scan: ' + graph.calls.length + ' (' + listCalls + ' list pages)');
    check(!(await page.evaluate(() => !!document.querySelector('img[src="x"]'))) && !(await page.content()).includes('<script>alert(1)'), 'inbox text is escaped');
    await page.screenshot({ path: SHOTS + '/o2-scan-desktop.png' });
    await page.click('#toReview');
    await page.waitForSelector('#review:not([hidden])');
    const rows = await page.evaluate(() => DBApp.state().rows.map(r => r.id).sort());
    const missing = gmailRows.filter(x => !rows.includes(x)), extra = rows.filter(x => !gmailRows.includes(x));
    check(rows.length > 5 && !missing.length && !extra.length, 'Outlook finds the same companies as Gmail. Missing: ' + missing.join(',') + ' Extra: ' + extra.join(',') + ' (outlook ' + rows.length + ', gmail ' + gmailRows.length + ')');
    check(!(await page.evaluate(() => !!document.querySelector('img[src="x"]'))) && !(await page.content()).includes('<script>alert(1)'), 'inbox text is escaped on the review list');
    const n = await page.evaluate(() => DBApp.state().rows.filter(r => r.choice && r.choice !== 'skip' && r.company.privacyEmail).length);
    await page.click('#toConfirm');
    check((await page.textContent('#confTitle')).endsWith('from your Outlook?'), 'confirm says Outlook');
    check(await page.isHidden('#sumOnRow') && await page.isHidden('#checkinQ'), 'no summary or check-ins for Outlook yet');
    check((await page.textContent('#confNote')).startsWith('Microsoft will ask you to allow sending'), 'confirm note names Microsoft');
    await page.screenshot({ path: SHOTS + '/o3-confirm.png' });
    await page.click('#confSend');
    await page.waitForSelector('#send:not([hidden])');
    await page.waitForFunction(() => !document.querySelector('#toDone').disabled && DBApp.state().queue && !DBApp.state().queue.running && DBApp.state().queue.counts().sent > 0, null, { timeout: 30000 });
    check(auth.asked[1] === 'User.Read Mail.Read Mail.Send', 'send access asked only at send time');
    check((await page.textContent('#sendTitle')) === 'Sending from your Outlook', 'send title');
    check(await page.$('#folderNote') === null, 'no folder promise on Outlook');
    check(graph.sent.length === n && n > 0, 'one send per company: ' + graph.sent.length + ' vs ' + n);
    check(graph.sent.every(r => /^To: me@example\.net\r$/m.test(r)), 'every email goes to the test address');
    check(graph.sent.every(r => !/^Reply-To:/m.test(r)), 'no Reply-To (no +deletebot address on Outlook)');
    check(graph.sent.every(r => /\[DB-[A-Z0-9]{5}\]/.test(r)), 'each request has a reference');
    check((await page.evaluate(() => DBApp.state().token)) === null, 'token dropped after sending');
    await page.click('#toDone');
    await page.waitForSelector('#done:not([hidden])');
    const rv = await page.textContent('#revokeBox');
    check(rv.includes('We deleted our Outlook access key') && rv.includes('doesn’t let apps cancel access early') && !rv.includes('access is gone'), 'done screen is honest about Microsoft tokens: ' + rv);
    check(await page.$eval('#revokeBox a', a => a.href.startsWith('https://account.microsoft.com/privacy/app-access')), 'links to Microsoft account permissions');
    check((await page.textContent('#doneLede')).includes('Sent Items'), 'done lede names Sent Items');
    check(!(await page.textContent('#watchText')).includes('Check my replies'), 'no Check my replies promise on Outlook');
    check((await page.textContent('#watchHead')) === 'Watch your inbox', 'no DeleteBot folder promised on Outlook');
    await page.screenshot({ path: SHOTS + '/o4-done.png', fullPage: true });
    const outside = requests.filter(u => !u.startsWith(BASE) && !u.startsWith('https://graph.microsoft.com/') && !u.startsWith('https://login.microsoftonline.com/') && !u.startsWith('https://haveibeenpwned.com/') && u !== 'about:blank' && !u.startsWith('data:'));
    check(outside.length === 0, 'only our files, Microsoft and the breach list: ' + outside.slice(0, 5).join(' '));
    check(!requests.some(u => u.includes('googleapis.com')), 'no Google API calls in an Outlook session');
    const stored = await page.evaluate(async () => localStorage.length + sessionStorage.length + document.cookie.length + (indexedDB.databases ? (await indexedDB.databases()).length : 0));
    check(stored === 0, 'nothing stored');
    check(!(await page.evaluate(() => JSON.stringify(DBApp.state()).includes('NEVER-KEEP'))), 'refresh token never kept');
    check(errors.length === 0, 'console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- Sending off: nothing sent, send permission never asked ---------- */
  {
    const graph = fakeGraph(testMessages(), 'alex@example.com');
    const { page, errors, ctx } = await newPage(browser, { config: cfg });
    const auth = await mockMicrosoft(ctx, graph);
    await page.goto(BASE);
    await via(page, '#connectMs');
    await page.waitForSelector('#liveDone:not([hidden])', { timeout: 60000 });
    await page.click('#toReview');
    await page.click('#toConfirm');
    check((await page.textContent('#confSend')) === 'Show what would be sent', 'dry run button');
    await page.click('#confSend');
    await page.waitForSelector('#send:not([hidden])');
    await page.waitForFunction(() => DBApp.state().queue && !DBApp.state().queue.running, null, { timeout: 30000 });
    check(graph.sent.length === 0 && auth.asked.length === 1, 'dry run: nothing sent, send never asked');
    await page.click('#disconnect').catch(() => {});
    check(errors.length === 0, 'dry run console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  /* ---------- Disconnect mid-scan, work account blocked, pop-up closed, bad state ---------- */
  {
    const graph = fakeGraph(testMessages(), 'alex@example.com');
    const { page, ctx } = await newPage(browser, { config: cfg });
    await mockMicrosoft(ctx, graph);
    await page.goto(BASE);
    await via(page, '#connectMs');
    await page.waitForSelector('#conn:not([hidden])', { timeout: 15000 });
    await page.click('#disconnect');
    await page.waitForSelector('#flash');
    const f = await page.textContent('#flash');
    check(f.includes('Outlook disconnected') && f.includes('runs out on its own'), 'disconnect explains Microsoft tokens: ' + f);
    check((await page.evaluate(() => DBApp.state().token)) === null, 'token gone from memory');
    await ctx.close();
  }
  for (const [label, opts, expect] of [
    ['work account needs admin approval', { error: ['access_denied', 'AADSTS90094: Admin approval required'] }, 'administrator'],
    ['person said no', { error: ['access_denied', 'AADSTS65004: User declined to consent'] }, "didn't allow access"],
    ['sign-in reply with the wrong state is refused', { badState: true }, 'sign-in didn']
  ]) {
    const { page, errors, ctx } = await newPage(browser, { config: cfg });
    await mockMicrosoft(ctx, fakeGraph([], 'a@b.com'), opts);
    await page.goto(BASE);
    await via(page, '#connectMs');
    await page.waitForFunction(() => document.querySelector('#connectErr').textContent, null, { timeout: 15000 });
    const msg = await page.textContent('#connectErr');
    check(msg.includes(expect) && await page.isVisible('#start'), label + ': ' + msg);
    check(!(await page.isDisabled('#connect')) && !(await page.isDisabled('#connectMs')), label + ': connect buttons work again');
    await via(page, '#manual');
    check((await page.evaluate(() => DBApp.state().provider)) === 'google' && (await page.evaluate(() => DBApp.state().token)) === null, label + ': picking yourself afterwards is not treated as Outlook');
    check(errors.length === 0, label + ' console errors: ' + errors.join(' / '));
    await ctx.close();
  }
  {
    const { page, ctx } = await newPage(browser, { config: cfg });
    await ctx.route('https://login.microsoftonline.com/**', async r => { await new Promise(x => setTimeout(x, 300)); r.fulfill({ contentType: 'text/html', body: '<p>Microsoft</p>' }); });
    await page.goto(BASE);
    const [popup] = await Promise.all([ctx.waitForEvent('page'), via(page, '#connectMs')]);
    await popup.waitForLoadState().catch(() => {});
    await popup.close();
    await page.waitForFunction(() => document.querySelector('#connectErr').textContent, null, { timeout: 15000 });
    check((await page.textContent('#connectErr')).includes('closed before you finished'), 'pop-up closed is explained');
    await ctx.close();
  }
  /* ---------- The host drops '.html' from the return page; one sign-in at a time ---------- */
  {
    const graph = fakeGraph(testMessages(), 'alex@example.com');
    const { page, errors, ctx } = await newPage(browser, { config: cfg });
    let release;
    const hold = new Promise(r => { release = r; });
    const auth = await mockMicrosoft(ctx, graph, { bare: true, hold });
    await page.goto(BASE);
    await via(page, '#connectMs');
    await page.waitForFunction(() => document.querySelector('#connectMs').disabled, null, { timeout: 5000 });
    check(await page.isDisabled('#connect') && await page.isDisabled('#connectMs'), 'both connect buttons off while a sign-in is open');
    const second = await page.evaluate(() => MsLogin.signIn({ clientId: 'x', scopes: 'User.Read' }).then(() => 'resolved', e => e.type + '|' + e.message));
    check(second === 'busy|', 'a second sign-in while one is open is refused quietly: ' + second);
    release();
    await page.waitForSelector('#scan:not([hidden])', { timeout: 15000 });
    check(auth.asked.length === 1 && auth.tokens === 1, 'one sign-in, one token');
    check(ctx.pages().length === 1, 'pop-up closed after a /ms-done return');
    check((await page.evaluate(() => DBApp.state().provider)) === 'microsoft', 'provider set once the sign-in succeeds');
    await page.waitForSelector('#conn:not([hidden])', { timeout: 15000 });
    check((await page.textContent('#connText')).startsWith('Outlook connected'), 'sign-in completes when the return page loses .html');
    await page.click('#disconnect');
    check(errors.filter(e => !/404|Failed to load resource/.test(e)).length === 0, 'bare return console errors: ' + errors.join(' / '));
    await ctx.close();
  }
  {
    const { page, ctx } = await newPage(browser, { config: Object.assign({}, cfg, { MICROSOFT_CLIENT_ID: '' }) });
    await page.goto(BASE);
    await via(page, '#connectMs');
    check((await page.textContent('#connectErr')).includes('no Microsoft client ID'), 'missing client ID explained');
    check(ctx.pages().length === 1, 'no pop-up without a client ID');
    await ctx.close();
  }

  /* ---------- Picker: webmail chosen from the address, and the person can change it ---------- */
  {
    const { page, errors, ctx } = await newPage(browser, { config: cfg, viewport: { width: 390, height: 844 } });
    await page.goto(BASE);
    await page.screenshot({ path: SHOTS + '/o5-start-phone.png', fullPage: true });
    await via(page, '#manual');
    await page.waitForSelector('#pick:not([hidden])');
    await page.fill('#pName', 'Alex Nguyen');
    await page.fill('#pEmail', 'alex@yahoo.com.au');
    check((await page.inputValue('#pVia')) === 'yahoo', 'Yahoo guessed from the address');
    await page.waitForSelector('#plist .row, #plist label', { timeout: 10000 });
    // Ticking a box redraws the list (to add the member-number field).
    // Use each box's id, so the locator finds the same company again after the redraw.
    const ids = await page.$$eval('#plist input[type=checkbox]:not(:disabled)', a => a.slice(0, 3).map(x => x.id));
    for (const id of ids) await page.locator('[id="' + id + '"]').check();
    check((await page.textContent('#pickMain')) === '3 companies picked', 'three companies picked');
    await page.screenshot({ path: SHOTS + '/o6-pick-phone.png' });
    await page.click('#pickNext');
    await page.waitForSelector('#review:not([hidden])');
    await page.click('#toConfirm');
    await page.click('#confSend');
    await page.waitForSelector('#send:not([hidden])');
    const links = await page.$$eval('#slist a.btn', a => a.map(x => ({ href: x.href, text: x.textContent, target: x.target })));
    const mail = links.filter(l => !l.text.includes('form'));
    check(mail.length > 0 && mail.every(l => l.href.startsWith('https://compose.mail.yahoo.com/?to=') && l.text === 'Open in Yahoo Mail' && l.target === '_blank'), 'Yahoo compose links: ' + JSON.stringify(mail[0]));
    const u = new URL(mail[0].href);
    check(u.searchParams.get('body').includes('privacy team') && u.searchParams.get('subject'), 'compose link carries subject and body');
    const appLinks = await page.$$eval('#slist a.applink', a => a.map(x => ({ href: x.href, text: x.textContent, target: x.target })));
    check(appLinks.length === mail.length && appLinks.every(l => l.href.startsWith('mailto:') && l.text === 'Or open in email app' && !l.target), 'email app link beside each webmail button: ' + appLinks.length + ' vs ' + mail.length);
    check(new URL(mail[0].href).searchParams.get('to') === decodeURIComponent(appLinks[0].href.slice(7).split('?')[0]), 'email app link goes to the same address');
    await page.screenshot({ path: SHOTS + '/o7-send-phone.png', fullPage: true });
    // Back to the picker and choose the email app instead: plain mailto, same tab.
    await page.evaluate(() => { DBApp.show('pick'); });
    await page.selectOption('#pVia', 'app');
    await page.fill('#pEmail', 'alex@gmail.com');
    check((await page.inputValue('#pVia')) === 'app', 'a choice the person made is kept when the address changes');
    await page.click('#pickNext');
    await page.click('#toConfirm');
    await page.click('#confSend');
    await page.waitForSelector('#send:not([hidden])');
    const app = await page.$$eval('#slist a.btn', a => a.filter(x => !x.textContent.includes('form')).map(x => ({ href: x.href, target: x.target })));
    check(app.length > 0 && app.every(l => l.href.startsWith('mailto:') && !l.target), 'email app: mailto links');
    check(await page.$('#slist a.applink') === null, 'no second email app link when the email app is chosen');
    check(errors.length === 0, 'picker console errors: ' + errors.join(' / '));
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
