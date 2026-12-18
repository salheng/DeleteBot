/*
 * Stickybeak page logic.
 * Rules this file keeps:
 *  - Nothing is written to localStorage, sessionStorage, IndexedDB or cookies.
 *  - The Gmail token lives in memory only, and is revoked when we're done.
 *  - Inbox text is only ever put on the page with textContent.
 *  - Nothing is sent until the person sees the list and presses Send.
 */
(function () {
  'use strict';

  var CFG = window.DELETEBOT_CONFIG || {};
  var DB = window.DB;
  var DEMO = /[?&]demo(=|&|$)/.test(location.search) && window.DEMO;
  var LIMITED = !!(CFG.LIMITED_MODE || CFG.HEADERS_ONLY);
  var READ_SCOPE = LIMITED ? 'https://www.googleapis.com/auth/gmail.metadata' : 'https://www.googleapis.com/auth/gmail.readonly';
  var SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
  var LABELS_SCOPE = 'https://www.googleapis.com/auth/gmail.labels';
  var SETTINGS_SCOPE = 'https://www.googleapis.com/auth/gmail.settings.basic';
  var FOLDER = 'DeleteBot';
  var MAX_RUN = CFG.MAX_EMAILS_PER_RUN || 25;
  var CHOICES = [['strip', 'Strip it back'], ['delete', 'Delete everything'], ['skip', 'Skip']];
  var STATE_TEXT = { keep: 'they keep it', gone: 'you ask them to delete it', maybe: 'they may have to keep it by law' };
  var GROUPS = [
    ['forgotten', 'You may have forgotten these', 'Agents, employers, recruiters and others you dealt with, some from years ago. They may hold ID, payslips or bank statements. Ones you sent documents to are first.'],
    ['active', 'You still use these', 'Keep the account, lose the extras.'],
    ['old', "You haven't used these in over a year", 'Close the account and delete what they can.'],
    ['guest', 'Looks like you checked out as a guest', "We saw orders but no sign of an account, so this is a guess. There's no account to log in to, but they may still have your details."],
    ['picked', 'Companies you picked', 'Strip it back keeps your account. Choose Delete everything to close it.'],
    ['safe', 'We left these alone', 'Banks, insurers, health and government are skipped unless you change them.'],
    ['notsure', 'Not sure', 'We couldn\u2019t tell what these are. Nothing is selected. Only choose something if you know them.']
  ];
  var reduced = window.matchMedia && matchMedia('(prefers-reduced-motion:reduce)').matches;

  var $ = function (id) { return document.getElementById(id); };

  // Builds elements with text only. Never parses HTML.
  function el(tag, attrs) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'text') n.textContent = v;
      else if (k === 'class') n.className = v;
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), v);
      else if (k in n && k !== 'list') { try { n[k] = v; } catch (e) { n.setAttribute(k, v); } }
      else n.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      (Array.isArray(c) ? c : [c]).forEach(function (x) { if (x != null && x !== false) n.appendChild(typeof x === 'string' ? document.createTextNode(x) : x); });
    }
    return n;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); return n; }
  var plural = DB.plural;

  /* ---------- Session state (memory only) ---------- */

  var S;
  function fresh() {
    S = {
      mode: null, companies: S ? S.companies : [], user: { name: '', email: '' },
      rows: [], noContact: [], others: [], scanned: 0, picked: {},
      edits: {}, tagOn: true, queue: null, sentKeys: {}, manualDone: {}, refs: {}, estimates: {},
      folder: null, sumOn: true, checkin: null, summaryResult: null,
      token: null, tokenExpires: 0, gmail: null, scanning: false, revoked: null, dryRun: false,
      provider: S && S.provider || 'google',
      rules: DB.newRules()
    };
  }
  fresh();

  // Which mailbox is connected. Gmail and Outlook share every screen; these words change.
  function MS() { return S.provider === 'microsoft'; }
  function MAIL() { return MS() ? 'Outlook' : 'Gmail'; }
  function CO() { return MS() ? 'Microsoft' : 'Google'; }
  function SENT_BOX() { return MS() ? 'Sent Items' : 'Sent'; }

  /* ---------- Screens ---------- */

  function show(id) {
    ['start', 'pick', 'scan', 'review', 'send', 'done', 'check', 'problem'].forEach(function (s) { $(s).hidden = s !== id; });
    document.body.setAttribute('data-screen', id);
    closeTip();
    window.scrollTo(0, 0);
    var h = $(id).querySelector('h1');
    if (h) h.focus({ preventScroll: true });
  }

  function problem(title, text, more, retryLabel) {
    $('probTitle').textContent = title;
    $('probText').textContent = text;
    $('probMore').textContent = more || '';
    $('probRetry').textContent = retryLabel || 'Try again';
    show('problem');
  }
  $('probRetry').onclick = function () { show('start'); };
  $('probManual').onclick = startManual;

  /* ---------- Info buttons: a short heading on the page, the detail drops down under it ---------- */

  // Each .info button names its note with aria-controls. The note sits right after it in the page and opens in place.
  function setTip(btn, open) {
    var tip = document.getElementById(btn.getAttribute('aria-controls'));
    if (!tip) return;
    tip.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  // A heading with an info button, and the note that drops down under it. Returns both, for el().
  var moreSeq = 0;
  function headMore(tag, attrs, title, note) {
    var id = 'more' + (++moreSeq);
    return [
      el(tag, attrs, title, el('button', { class: 'info', type: 'button', 'aria-label': 'More about: ' + title, 'aria-expanded': 'false', 'aria-controls': id })),
      el('p', { class: 'tip', id: id, role: 'note', hidden: true }, note)
    ];
  }
  function closeTip() {
    Array.prototype.forEach.call(document.querySelectorAll('button.info[aria-expanded="true"]'), function (b) { setTip(b, false); });
  }
  document.addEventListener('click', function (e) {
    if (!e.target.closest) return;
    var btn = e.target.closest('button.info');
    // In the lists, pressing anywhere on the line opens it, not just the small button.
    if (!btn && !e.target.closest('.tip, a, button, input, label')) {
      var line = e.target.closest('.how li, .next > div, .trust li, .keeplist li');
      btn = line && line.querySelector('button.info');
    }
    if (!btn) return;
    e.preventDefault();
    setTip(btn, btn.getAttribute('aria-expanded') !== 'true');
  });

  var flashTimer;
  function flash(text) {
    var f = $('flash');
    if (!f) { f = el('p', { id: 'flash', class: 'warnbar', role: 'status' }); document.body.insertBefore(f, document.body.firstChild); }
    f.textContent = text; f.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(function () { f.hidden = true; }, 12000);
  }

  /* ---------- Facts and the three-way choice ---------- */

  function factNode(f, choice) {
    var s = DB.factState(f.rule, choice);
    return el('div', { class: s + (f.found ? '' : ' guess'), 'data-label': f.label },
      el('dt', { text: f.label }),
      el('dd', null, el('span', { class: 'v', text: f.value }), el('span', { class: 'vh', text: ', ' + STATE_TEXT[s] + (f.found ? '' : ', not seen in your inbox') })));
  }
  // On list rows: one line per outcome, each with short tags. Easier to scan than a grid of bars.
  var HOLD_LINES = [['keep', 'They keep'], ['gone', 'Ask them to delete'], ['maybe', 'They may keep by law']];
  function chipDetail(f) {
    if (!f.found || f.label === 'Name' || f.label === 'Email') return '';
    if (/^(You get their emails|Signs of one)$/.test(f.value)) return '';
    return String(f.value).replace(/^You sent it in /, 'sent ').replace(/^You sent it$/, 'sent');
  }
  function holdNode(facts, choice) {
    var by = { keep: [], gone: [], maybe: [] };
    facts.forEach(function (f) { by[DB.factState(f.rule, choice)].push(f); });
    var dl = el('dl', { class: 'hold' });
    HOLD_LINES.forEach(function (l) {
      if (!by[l[0]].length) return;
      dl.appendChild(el('div', { class: 'line ' + l[0] }, el('dt', { text: l[1] }),
        el('dd', null, by[l[0]].map(function (f) {
          var d = chipDetail(f);
          return el('span', { class: 'chip' + (f.found ? '' : ' guess') }, f.label, d ? el('small', { text: ' \u00b7 ' + d }) : null,
            f.found ? null : el('span', { class: 'vh', text: ' (not seen in your emails, but they may have it)' }));
        }))));
    });
    return dl;
  }
  function factsNode(facts, choice, cls) {
    return el('dl', { class: cls || 'facts' }, facts.map(function (f) { return factNode(f, choice); }));
  }
  // Update classes in place so the black bars slide.
  function paint(dl, facts, choice) {
    Array.prototype.forEach.call(dl.children, function (d, i) {
      var f = facts[i], s = DB.factState(f.rule, choice);
      d.className = s + (f.found ? '' : ' guess');
      d.querySelector('.v').textContent = f.value;
      d.querySelector('.vh').textContent = ', ' + STATE_TEXT[s] + (f.found ? '' : ', not seen in your inbox');
    });
  }
  function segNode(name, choice, legend) {
    return el('fieldset', { class: 'seg' }, el('legend', { class: 'vh', text: legend }),
      CHOICES.map(function (c) {
        return el('label', null, el('input', { type: 'radio', name: name, value: c[0], checked: c[0] === choice }), el('span', { text: c[1] }));
      }));
  }

  /* ---------- Start ---------- */

  var HERO = [
    { label: 'Name', value: 'Alex Nguyen', rule: 'need', found: true },
    { label: 'Email', value: 'alex@example.com', rule: 'need', found: true },
    { label: 'Birthday', value: '14 March 1994', rule: '', found: true },
    { label: 'Phone', value: '0491 570 006', rule: '', found: true },
    { label: 'Saved card', value: 'ending 4242', rule: '', found: true },
    { label: 'Order records', value: '12 orders', rule: 'law', found: true }
  ];
  var heroDl = factsNode(HERO, 'strip', 'facts col');
  heroDl.id = 'heroFacts';
  $('heroFacts').replaceWith(heroDl);
  Array.prototype.slice.call(segNode('hero', 'strip', '').querySelectorAll('label')).forEach(function (l) { $('heroSeg').appendChild(l); });
  $('heroSeg').addEventListener('change', function (e) { paint($('heroFacts'), HERO, e.target.value); });

  /* ---------- Start page motion. All of it is off when the person asks for reduced motion. ---------- */

  // The sample file plays through the three choices by itself until the person touches it.
  var heroAuto = null;
  function stopHeroAuto() { clearInterval(heroAuto); heroAuto = null; }
  if (!reduced) {
    heroAuto = setInterval(function () {
      if (document.hidden || $('start').hidden || $('connectDlg').open) return;
      var inputs = $('heroSeg').querySelectorAll('input'), at = 0;
      for (var i = 0; i < inputs.length; i++) if (inputs[i].checked) at = i;
      var next = inputs[(at + 1) % inputs.length];
      next.checked = true;
      paint($('heroFacts'), HERO, next.value);
    }, 2600);
    ['pointerdown', 'keydown', 'focusin'].forEach(function (ev) { $('heroSeg').addEventListener(ev, stopHeroAuto); });

    // Blocks further down the page rise in as they come into view.
    if (window.IntersectionObserver) {
      var seen = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add('in'); seen.unobserve(en.target); } });
      }, { rootMargin: '0px 0px -8% 0px' });
      ['.band h2.sec', '.steps>div', '.how li', '.fcols>div'].forEach(function (sel) {
        Array.prototype.forEach.call(document.querySelectorAll(sel), function (n, i) {
          n.classList.add('rv');
          n.style.setProperty('--i', i);
          seen.observe(n);
        });
      });
    }
  }

  if (LIMITED) {
    var hb = $('howBodies');
    hb.querySelector('h3').textContent = "We don't open your emails";
    hb.querySelector('p').textContent = "We only read the envelope details above, never what's inside. So we can't find member numbers. You can add one when you read each email.";
    $('howSearch').querySelector('h3').textContent = 'We read the envelope';
    $('howSearch').querySelector('p').textContent = 'For your newest 10,000 emails we look at who sent it, who it was to, the subject, the date and whether there\u2019s an unsubscribe link.';
    $('checkWrap').hidden = true;
  }

  /* ---------- Share replies? Asked after sign-in on every visit, nothing pre-selected ---------- */

  // The demo uses a made-up address so the question can be tried.
  var REVIEW = DEMO ? 'replies@deletebot.example' : String(CFG.REVIEW_ADDRESS || '').toLowerCase();
  var SHARE = null;
  if (!REVIEW || !DB.isEmail(REVIEW)) { SHARE = false; REVIEW = ''; }
  var shareBoxes = [];
  function resetShare() { SHARE = REVIEW ? null : false; shareBoxes.forEach(paintShare); }
  // Renders the question into a container. Once answered, it closes to one line.
  function renderShare(container) {
    clear(container);
    if (!REVIEW) return;
    if (shareBoxes.indexOf(container) === -1) shareBoxes.push(container);
    paintShare(container);
  }
  function paintShare(box) {
    clear(box);
    if (!REVIEW) return;
    if (SHARE !== null) {
      box.appendChild(el('p', { class: 'note sharedone', role: 'status' }, SHARE ? 'Thanks. Replies will also come to our team, and we delete them within 7 days. ' : 'OK. Our address won\u2019t appear anywhere. ',
        el('button', { class: 'link', text: 'Change', onclick: function () { SHARE = null; shareBoxes.forEach(paintShare); } })));
      return;
    }
    var id = 'shareQ' + shareBoxes.indexOf(box);
    box.appendChild(el('div', { class: 'sharebox', role: 'group', 'aria-labelledby': id },
      el('h2', { id: id, text: 'Help make Stickybeak better?' }),
      el('p', { text: 'Companies\u2019 replies will also come to our team. We read them to write stronger requests. We never sell them or use them to train AI, and we permanently delete them within 7 days.' }),
      el('div', { class: 'sharebtns' },
        el('button', { class: 'btn shareYes', type: 'button', text: 'Yes, share replies', onclick: function () { setShare(true); } }),
        el('button', { class: 'btn alt shareNo', type: 'button', text: 'No thanks', onclick: function () { setShare(false); } })),
      el('p', { class: 'note shareHint', text: 'Please choose one before you send.' })));
  }
  function setShare(v) { SHARE = v; shareBoxes.forEach(paintShare); }
  function needShareChoice(box) {
    if (SHARE !== null) return false;
    if (box) { renderShare(box); var b = box.querySelector('.shareYes'); if (b) b.focus(); }
    return true;
  }
  function shareAddress() { return SHARE && REVIEW ? REVIEW : ''; }
  if (DEMO) {
    $('demoBar').hidden = false;
    $('demoLink').hidden = true;
  }
  if (CFG.TEST_RECIPIENT && !DEMO) {
    $('testBar').hidden = false;
    $('testBar').textContent = 'Test setting on: every email goes to ' +
      (String(CFG.TEST_RECIPIENT).trim().toLowerCase() === 'self' ? 'the address you sign in with' : CFG.TEST_RECIPIENT) + ', not to the companies.';
  }

  /* ---------- Company list ---------- */

  // The scan counter sticks just under the "Gmail connected" bar, whatever its height.
  if (window.ResizeObserver) {
    var connRo = new ResizeObserver(function () { document.documentElement.style.setProperty('--connH', ($('conn').hidden ? 0 : $('conn').offsetHeight) + 'px'); });
    connRo.observe($('conn'));
  }

  var dataReady = DEMO ? Promise.resolve(DEMO.COMPANIES) :
    fetch('data/companies.json', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('list');
      return r.json();
    }).then(function (j) { return j.companies; });
  // Privacy contacts for businesses outside the main list, each taken from the business's own page. Fine to go without.
  S.contactDir = {};
  if (!DEMO) fetch('data/contacts.json', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : { contacts: [] }; }).then(function (j) {
    (j.contacts || []).forEach(function (c) { (c.domains || []).forEach(function (d) { S.contactDir[DB.baseDomain(d)] = c; }); });
  }).catch(function () {});
  dataReady.then(function (list) { S.companies = list; }, function () {
    problem("We couldn't load the company list", 'Check your connection and reload the page.', '', 'Back');
  });
  function contactable(c) { return !!(c.privacyEmail || c.requestFormUrl); }

  // Every logo in one file, fetched whole at the start, so no request ever names a company someone deals with.
  // Not needed: if it fails, every company shows initials.
  var LOGOS = {};
  if (!DEMO) fetch('data/logos.json').then(function (r) { return r.ok ? r.json() : {}; }).then(function (j) { LOGOS = j || {}; if (!$('pick').hidden) renderPick(); dataReady.then(buildTicker, function () {}); }, function () {});

  // A moving strip of the companies we know, under the start page's pitch. Logos come from the one file above.
  function buildTicker() {
    var list = S.companies.filter(function (c) { return c.logo && LOGOS.hasOwnProperty(c.id); }).slice(0, 40);
    if (list.length < 12) return;
    var track = clear($('tickerTrack'));
    // Twice over, so the loop has no seam.
    list.concat(list).forEach(function (c) { track.appendChild(el('li', null, markNode(c), el('span', { text: c.name }))); });
    $('tickerCount').textContent = S.companies.length;
    $('ticker').hidden = false;
  }

  /* ---------- Google sign-in (token in memory only) ---------- */

  var gisLoaded = null;
  function loadGis() {
    if (gisLoaded) return gisLoaded;
    gisLoaded = new Promise(function (resolve, reject) {
      if (window.google && google.accounts && google.accounts.oauth2) return resolve();
      var s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { gisLoaded = null; reject(new Error('gis')); };
      document.head.appendChild(s);
    });
    return gisLoaded;
  }
  if (!DEMO && CFG.GOOGLE_CLIENT_ID) loadGis().catch(function () {});

  // From a check-in email: the link carries no details, it just points at Check my replies.
  if (/[?&]check\b/.test(location.search) && !LIMITED) {
    $('connectErr').textContent = 'Welcome back. Press Check my replies to see who has written back.';
    setTimeout(function () { $('checkReplies').scrollIntoView({ block: 'center' }); }, 0);
  }

  var readClient = null, sendClient = null, onSendGranted = null;

  // One sign-in at a time. Each gets a number; an answer from one that is no longer current is ignored
  // and its key thrown away. The buttons that start a sign-in are off while one is open.
  var signSeq = 0, signing = 0, signSafety = null, gReadId = 0, gSendId = 0;
  function beginSignIn(safetyMs) {
    var id = ++signSeq;
    signing = id;
    clearTimeout(signSafety);
    // In case a sign-in window never answers, the buttons come back after a while.
    signSafety = setTimeout(function () { if (signing === id) { signing = 0; paintSigning(); } }, safetyMs);
    paintSigning();
    return id;
  }
  // true if this sign-in is still the current one.
  function finishSignIn(id) {
    if (signing === id) { signing = 0; clearTimeout(signSafety); paintSigning(); }
    return id === signSeq;
  }
  function paintSigning() {
    var on = !!signing;
    $('connect').disabled = on; $('connectMs').disabled = on; $('connectEmail').disabled = on; $('confSend').disabled = on;
    $('retry').disabled = on || !!(S.queue && S.queue.running);
  }
  // Gets rid of a key we won't use: Google's is cancelled; Microsoft can't cancel one, so we just forget it.
  function dropToken(provider, t) {
    if (!t || provider === 'microsoft' || DEMO) return;
    try { google.accounts.oauth2.revoke(t, function () {}); } catch (e) { /* it runs out on its own */ }
  }
  // Takes a new key. A key held for the other provider is dropped first, so it can never be sent to the wrong one.
  function takeToken(provider, t, expiresIn) {
    if (S.token && S.provider !== provider) dropToken(S.provider, S.token);
    S.provider = provider;
    S.token = t;
    S.tokenExpires = Date.now() + (expiresIn || 3600) * 1000;
  }

  function tokenError(where) {
    return function (err) {
      if (!finishSignIn(where === 'read' ? gReadId : gSendId)) return;
      var t = err && err.type;
      var msg = t === 'popup_failed_to_open' ? 'Your browser blocked the Google window. Allow pop-ups for this page and try again.' :
        t === 'popup_closed' ? 'The Google window closed before you finished. Nothing was shared.' :
          "Google sign-in didn't work. Try again.";
      if (where === 'read') $('connectErr').textContent = msg;
      else { $('sendErr').textContent = msg; setSendButtons(); }
    };
  }

  function connectGmail() {
    $('connectErr').textContent = '';
    resetShare();
    if (DEMO) { S.provider = 'google'; startScan(); return; }
    if (!CFG.GOOGLE_CLIENT_ID) {
      $('connectErr').textContent = "This copy of Stickybeak isn't set up for Gmail yet (there's no Google client ID in js/config.js). You can still pick companies yourself.";
      return;
    }
    if (!(window.google && google.accounts && google.accounts.oauth2)) {
      loadGis().then(function () { $('connectErr').textContent = 'Ready. Press Connect your email again.'; },
        function () { problem("We couldn't reach Google", "Google's sign-in didn't load. Check your connection, or turn off any blocker for accounts.google.com, then try again.", 'You can also pick companies yourself without Gmail.'); });
      return;
    }
    if (!readClient) {
      readClient = google.accounts.oauth2.initTokenClient({
        client_id: CFG.GOOGLE_CLIENT_ID,
        scope: READ_SCOPE,
        callback: function (resp) {
          if (!finishSignIn(gReadId)) { dropToken('google', resp.access_token); return; }
          if (resp.error) { $('connectErr').textContent = "Google didn't give access, so nothing was read."; return; }
          if (!google.accounts.oauth2.hasGrantedAllScopes(resp, READ_SCOPE)) {
            dropToken('google', resp.access_token);
            problem('Stickybeak needs to read your email', "You didn't tick the box that lets Stickybeak read your email, so it can't look for companies. Nothing was read.", 'If you try again, tick the box that lets Stickybeak view your email. Or pick companies yourself.');
            return;
          }
          takeToken('google', resp.access_token, resp.expires_in);
          if (BENCH) runBench(); else startScan();
        },
        error_callback: tokenError('read')
      });
    }
    gReadId = beginSignIn(3 * 60000);
    readClient.requestAccessToken();
  }
  // One button on the page; where the email lives is chosen in a small window. The sign-in starts from that
  // same press, so browsers don't block the Google or Microsoft window.
  $('connectEmail').onclick = function () { if (!signing) { $('connectErr').textContent = ''; $('connectDlg').showModal(); } };
  $('connectClose').onclick = function () { $('connectDlg').close(); };
  $('connectDlg').addEventListener('click', function (e) { if (e.target === $('connectDlg')) $('connectDlg').close(); });
  $('connectDlg').addEventListener('close', function () { closeTip(); });
  function closeConnect() { if ($('connectDlg').open) $('connectDlg').close(); }
  $('connect').onclick = function () { closeConnect(); if (!signing) connectGmail(); };

  /* ---------- Microsoft sign-in (Outlook.com, Hotmail, Live, Microsoft 365). Token in memory only. ---------- */

  var MS_READ = 'User.Read Mail.Read';
  var MS_SEND = 'User.Read Mail.Read Mail.Send';
  function msError(err, where) {
    var t = err && err.type;
    var msg = t === 'popup_blocked' ? 'Your browser blocked the Microsoft window. Allow pop-ups for this page and try again.' :
      t === 'popup_closed' ? 'The Microsoft window closed before you finished. Nothing was shared.' :
      t === 'denied' ? (where === 'read' ? "You didn't allow access, so nothing was read." : "You didn't allow sending, so nothing was sent.") :
      t === 'admin' ? 'Your work or school account needs an administrator to approve Stickybeak first. You can pick companies yourself instead.' :
      t === 'timeout' ? 'The Microsoft window was open too long. Try again.' :
      "Microsoft sign-in didn't work. Try again.";
    return msg;
  }
  function connectOutlook() {
    $('connectErr').textContent = '';
    resetShare();
    if (DEMO) { S.provider = 'google'; startScan(); return; }
    if (!CFG.MICROSOFT_CLIENT_ID) {
      $('connectErr').textContent = "This copy of Stickybeak isn't set up for Outlook yet (there's no Microsoft client ID in js/config.js). You can still pick companies yourself.";
      return;
    }
    var id = beginSignIn(11 * 60000);
    window.MsLogin.signIn({ clientId: CFG.MICROSOFT_CLIENT_ID, scopes: MS_READ, selectAccount: true }).then(function (t) {
      if (!finishSignIn(id)) return; // an older sign-in: its key is simply forgotten
      if (!window.MsLogin.hasScope(t.scope, 'Mail.Read')) {
        problem('Stickybeak needs to read your email', "Microsoft didn't give permission to read your email, so we couldn't look for companies. Nothing was read.", 'If you try again, allow Stickybeak to read your email. Or pick companies yourself.');
        return;
      }
      takeToken('microsoft', t.accessToken, t.expiresIn);
      startScan();
    }, function (err) {
      if (!finishSignIn(id) || (err && err.type === 'busy')) return;
      $('connectErr').textContent = msError(err, 'read');
    });
  }
  $('connectMs').onclick = function () { closeConnect(); if (!signing) connectOutlook(); };

  function setConn() {
    var on = !!S.token || (DEMO && S.mode === 'gmail' && S.revoked == null);
    $('conn').hidden = !on;
    $('connText').textContent = on ? (DEMO ? 'Demo inbox connected' : MAIL() + ' connected') + (S.user.email ? ': ' + S.user.email : '') : '';
    $('disconnect').textContent = 'Disconnect ' + (DEMO ? 'Gmail' : MAIL());
  }

  // Revokes the token. cb(true) only when Google confirms it.
  function revoke(cb) {
    cb = cb || function () {};
    if (DEMO && S.mode !== 'manual') { S.revoked = true; S.revokeChecked = true; setConn(); return cb(true); }
    var t = S.token;
    S.token = null; setConn();
    if (!t) return cb(null);
    var expired = Date.now() > S.tokenExpires;
    // Microsoft gives apps no way to cancel an access token. We drop our copy; it runs out on its own.
    if (MS()) { S.revoked = false; S.msDropped = true; return cb(false, expired); }
    var done = false;
    var timer = setTimeout(function () { if (!done) { done = true; S.revoked = false; cb(false, expired); } }, 10000);
    try {
      google.accounts.oauth2.revoke(t, function (r) {
        if (done) return; done = true; clearTimeout(timer);
        S.revoked = !!(r && r.successful);
        if (!S.revoked) return cb(false, expired);
        // Confirm the old token is really dead: Google's tokeninfo must refuse it.
        tokenIsDead(t).then(function (dead) { S.revokeChecked = dead; cb(true, expired); });
      });
    } catch (e) { done = true; clearTimeout(timer); S.revoked = false; cb(false, expired); }
  }

  function tokenIsDead(t) {
    return fetch('https://oauth2.googleapis.com/tokeninfo', { method: 'POST', credentials: 'omit', cache: 'no-store',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'access_token=' + encodeURIComponent(t) })
      .then(function (r) { return r.status === 400 || r.status === 401; }, function () { return false; });
  }

  // Last try if the page is closed while connected.
  window.addEventListener('pagehide', function () {
    if (!S.token) return;
    if (MS()) { S.token = null; return; }
    try {
      fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', mode: 'no-cors', keepalive: true,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'token=' + encodeURIComponent(S.token) });
    } catch (e) { /* page is closing */ }
    S.token = null;
  });

  $('disconnect').onclick = function () {
    if (S.gmail && S.scanning) S.gmail.stop();
    revoke(function (ok) {
      flash(ok ? 'Gmail disconnected. Stickybeak can no longer read or send your email.' :
        MS() ? 'Outlook disconnected. We deleted our access key from this page. Microsoft doesn\u2019t let apps cancel it early, so it runs out on its own within 90 minutes. To remove Stickybeak now, see your Microsoft account\u2019s app permissions.' :
        "We couldn't confirm Gmail was disconnected. Remove Stickybeak at myaccount.google.com/permissions to be sure.");
      if (!$('scan').hidden) show('start');
      if (!$('send').hidden) setSendButtons();
    });
  };

  /* ---------- Mode A: scan ---------- */

  function newClient(which) {
    if (DEMO) return DEMO.gmail(which);
    if (MS()) return new window.OutlookClient({ getToken: function () { return S.token; }, concurrency: 4, max: CFG.MAX_OUTLOOK_MESSAGES || 1e6 });
    return new window.GmailClient({ getToken: function () { return S.token; }, concurrency: CFG.CONCURRENCY || 8, rate: CFG.REQUESTS_PER_SECOND || 35, headersOnly: LIMITED });
  }

  /* ---------- Live scan: every sender in the mailbox, shown as it's found ---------- */

  var live = null;
  /* ---------- Gmail speed test (?bench): how many quota units each kind of request costs ---------- */
  // For us, not for users. Uses one kind of request at a time until Gmail says stop, with a rest in
  // between so the per-minute quota refills. Counts only; nothing is kept.
  var BENCH = !DEMO && /[?&]bench(=|&|$)/.test(location.search);
  function runBench() {
    var keepToken = S.token, keepExp = S.tokenExpires;
    fresh();
    S.mode = 'gmail'; S.token = keepToken; S.tokenExpires = keepExp; S.scanning = true;
    var g = S.gmail = newClient('first');
    g.retries = 0; g.rate = g.maxRate = 40;
    show('scan');
    $('liveCount').textContent = ''; $('liveWord').textContent = 'Gmail speed test';
    $('seeList').hidden = true; $('readyText').hidden = true; $('liveDone').hidden = true; $('scanStats').hidden = true;
    $('liveSpin').hidden = false; $('stop').hidden = false;
    var QUOTA = 6000, ids = [], results = [];
    var FAST = /[?&]bench=fast/.test(location.search); // short rests, only for checking the test itself
    g.controller = new AbortController();
    var sig = g.controller.signal;
    var msg = function (i) { return 'messages/' + encodeURIComponent(ids[i % ids.length].id) + '?'; };
    var SCAN_HEADERS = ['From', 'To', 'Cc', 'Reply-To', 'Subject', 'Date', 'List-Unsubscribe'].map(function (h) { return 'metadataHeaders=' + encodeURIComponent(h); }).join('&');
    // Searches were measured last time (about 6 units, never refused). This time: kinds of read.
    var TESTS = [
      ['Reads as the scan does them (7 headers)', function (i) { return msg(i) + 'format=metadata&' + SCAN_HEADERS + '&fields=id,threadId,internalDate,labelIds,payload/headers'; }],
      ['Reads with only the From header', function (i) { return msg(i) + 'format=metadata&metadataHeaders=From&fields=id,payload/headers'; }],
      ['Minimal reads (no headers)', function (i) { return msg(i) + 'format=minimal&fields=id,internalDate,labelIds'; }],
      ['Thread reads (whole conversation, From only)', function (i) { return 'threads/' + encodeURIComponent(ids[i % ids.length].threadId) + '?format=metadata&metadataHeaders=From&fields=messages(id,payload/headers)'; }]
    ];
    function rest(secs, then) {
      return new Promise(function (done) {
        var left = secs;
        (function tick() {
          $('liveSub').textContent = 'Letting the quota refill: ' + left + ' s';
          if (left-- <= 0 || sig.aborted) return done(then);
          setTimeout(tick, 1000);
        })();
      });
    }
    async function run(test) {
      var ok = 0, i = 0, stopped = false, t0 = Date.now(), hitAt = 0, failed = '';
      async function lane() {
        while (!stopped && Date.now() - t0 < (FAST ? 5000 : 65000)) {
          var n = i++;
          try { await g.call(test[1](n), { method: 'GET' }, sig); ok++; } catch (e) {
            if (e.code === 'stopped') throw e;
            if (e.code !== 'rate') { failed = failed || String(e.message || 'error'); stopped = true; continue; }
            if (!stopped) { stopped = true; hitAt = Date.now() - t0; }
          }
          $('liveSub').textContent = test[0] + ': ' + ok + ' accepted';
        }
      }
      var lanes = [];
      for (var w = 0; w < 8; w++) lanes.push(lane());
      await Promise.all(lanes);
      var r = { name: test[0], ok: ok, hit: stopped && !failed, secs: Math.round((hitAt || Date.now() - t0) / 1000) };
      r.units = failed ? 'could not test (' + failed.slice(0, 80) + ')' : stopped ? 'about ' + Math.round(QUOTA / ok) + ' units each' : 'at most ' + Math.round(QUOTA / ok) + ' units each (never refused)';
      results.push(r);
    }
    (async function () {
      $('liveSub').textContent = 'Getting some email ids to read';
      var page = await g.call('messages?maxResults=500&fields=messages(id,threadId)', { method: 'GET' }, sig);
      ids = page.messages || [];
      if (!ids.length) throw new Error('No emails to test with');
      await rest(FAST ? 1 : 65);
      for (var t = 0; t < TESTS.length; t++) {
        if (t) await rest(FAST ? 1 : 75);
        if (sig.aborted) throw new Error('Stopped');
        await run(TESTS[t]);
      }
    })().then(function () { benchDone(results, ''); }, function (err) { benchDone(results, (err && err.message) || 'unknown error'); });
  }
  function benchDone(results, error) {
    S.scanning = false;
    $('liveSpin').hidden = true; $('stop').hidden = true;
    $('liveSub').textContent = error ? 'Speed test stopped: ' + error : 'Speed test finished';
    var text = ['Quota assumed: 6,000 units per minute per user. 8 requests at once, up to 40 a second.']
      .concat(results.map(function (r) { return r.name + ': ' + r.ok + ' accepted in ' + r.secs + ' s' + (r.hit ? ' before Gmail said stop' : '') + ', ' + r.units; }))
      .concat(error ? ['Stopped early: ' + error] : []).join('\n');
    var box = clear($('scanStats'));
    box.hidden = false; box.open = true;
    box.append(el('summary', { text: 'Speed test results' }), el('p', { class: 'note', text: 'Counts only. Nothing here names anyone, and it isn\u2019t sent anywhere.' }),
      el('pre', { text: text }), copyBtn('Copy results', text));
    revoke();
  }

  function startScan() {
    var keepToken = S.token, keepExp = S.tokenExpires;
    fresh();
    S.mode = 'gmail'; S.token = keepToken; S.tokenExpires = keepExp;
    S.gmail = newClient('first');
    S.senders = {}; S.records = []; S.counts = {}; S.recordIds = {};
    S.scan = { total: 0, accounted: 0, complete: false, stopped: false, error: null, done: false, started: Date.now(), ready: 0, ended: 0, result: null };
    live = { shown: {}, queue: [], pumping: false, count: 0, follow: true, lastFollow: 0, finds: [], lastFind: 0, lastAnnounce: 0, idx: null };
    clear($('grid'));
    $('liveCount').textContent = '0'; $('liveWord').textContent = 'companies found so far';
    $('liveSub').textContent = 'Starting'; $('findLine').textContent = '';
    $('liveDone').hidden = true; $('scanStats').hidden = true; $('liveSpin').hidden = false; $('stop').hidden = false; $('seeList').hidden = true; $('readyText').hidden = true;
    setBar(0);
    renderShare($('scanShare'));
    show('scan');
    S.scanning = true;
    setConn();
    loadBreaches();
    dataReady.then(function () {
      live.idx = DB.domainIndex(S.companies);
      return S.gmail.profile();
    }).then(function (p) {
      S.user.email = String(p.emailAddress || '').toLowerCase();
      setConn();
      if (LIMITED && !MS()) {
        return S.gmail.scanHeaders(CFG.MAX_MESSAGES || 10000, function (pr) {
          S.scan.total = pr.listed; S.scan.accounted = pr.read;
          liveProgress();
        }, function (rec) { onRecord(rec, null); }).then(function (msgs) {
          S.scan.complete = msgs.length < (CFG.MAX_MESSAGES || 10000);
        });
      }
      // 1. The big companies on our list first (100 Australian, 50 global): one search each, quick.
      //    The person can start cleaning these up while step 2 looks through everything else.
      var known = S.companies.filter(function (c) { return (c.domains || []).length; });
      var global = known.filter(function (c) { return c.region === 'global'; }).length;
      var firstStep = 'Checking ' + known.length + ' big companies first' + (global ? ' (' + (known.length - global) + ' Australian, ' + global + ' global)' : '');
      $('liveSub').textContent = firstStep;
      S.scan.known = known.length;
      S.doneCo = {};
      if (MS()) S.gmail.onListed = function (n) { $('liveSub').textContent = 'Listing your emails: ' + n.toLocaleString('en-AU'); };
      return S.gmail.scanCompanies(known, CFG.PER_COMPANY || 6, function (pr) {
        $('liveSub').textContent = firstStep + ': ' + pr.done + ' of ' + pr.total;
        setBar(pr.done / pr.total * 0.1);
        // A company is shown only once all its emails are in, so its group and count are right.
        S.doneCo[pr.company.id] = true;
        if (pr.estimate) S.estimates[pr.company.id] = pr.estimate;
        // Don't make them wait for all 150: open the list after the first 40, or 20 seconds.
        if (!S.earlyReady && (pr.done >= Math.min(40, pr.total) || Date.now() - S.scan.started > 20000)) { S.earlyReady = true; showReady(); }
        else if (S.earlyReady && !$('readyText').hidden) showReady();
        var now = Date.now();
        if (S.listOpened && now - (live.lastLate || 0) > 3000) { live.lastLate = now; addLateRows(); }
      }, function (rec) { onRecord(rec, null); }).then(function (r) {
        S.estimates = r.estimates || {};
        S.grouped = DB.groupInbox(S.records, S.companies, S.user.email);
        return readBodies(S.grouped);
      }).then(function () {
        S.phase1 = true;
        S.scan.ready = Date.now();
        // Member numbers and saved cards came in after some rows were already shown.
        (S.rows || []).forEach(function (r) {
          if (r.forgotten) return;
          var g = S.grouped.matched.filter(function (x) { return x.company.id === r.id; })[0];
          if (!g) return;
          r.info.member = g.member || ''; r.info.savedCard = !!g.savedCard;
          var row = rowEl(r.id);
          if (row) updateRow(row);
        });
        if (S.listOpened) addLateRows();
        S.scan.phase1Stats = Object.assign({}, S.gmail.stats);
        showReady();
        // 2. Every other sender, in the background.
        return S.gmail.scanBySender({
        keysOf: function (rec) { return DBFind.partyKeys(rec, S.user).map(function (k) { return k.key; }); },
        queryFor: function (key) { return DBFind.queryFor(key, DBFind.hostsOf(S.senders[key])); },
        needsHistory: function (key) { return !DBFind.isBulk(S.senders[key]); },
        onDates: function (key, first, last) {
          var s = S.senders[key];
          if (!s) return;
          s.first = s.first ? Math.min(s.first, first) : first;
          s.last = Math.max(s.last || 0, last);
        },
        signals: DBFind.SIGNALS,
        workers: CFG.CONCURRENCY || 8,
        onRecord: onRecord,
        onProgress: function (p) { S.scan.total = p.total; S.scan.accounted = p.accounted; liveProgress(); }
      }).then(function (r) { S.counts = r.counts; S.scan.complete = r.complete; S.scan.result = r; });
      });
    }).then(function () {
      finishScan();
    }).catch(function (err) {
      if (err && err.scanState) S.scan.result = err.scanState;
      if (err && err.code === 'stopped') { S.scan.stopped = true; finishScan(); return; }
      S.scan.error = err;
      if (!liveBusinessCount()) { S.scanning = false; revoke(); scanProblem(err); return; }
      finishScan();
    });

    function onRecord(rec, keys) {
      if (!rec) return;
      if (S.recordIds[rec.id]) return;
      S.recordIds[rec.id] = true;
      if (!rec.sent) S.records.push({ id: rec.id, from: rec.from, to: rec.to, subject: rec.subject, date: rec.date, listUnsubscribe: rec.listUnsubscribe });
      var touched = DBFind.addRecord(S.senders, rec, S.user);
      touched.forEach(function (k) { considerTile(k, rec); });
    }
  }

  function liveBusinessCount() { return live ? Object.keys(live.shown).length : 0; }

  // After the first step: the known companies are ready to clean up while we keep looking.
  function showReady() {
    var grouped = S.grouped || DB.groupInbox(S.records, S.companies, S.user.email);
    var n = grouped.matched.filter(function (g) { return S.phase1 || (S.doneCo || {})[g.company.id]; }).length;
    $('readyText').hidden = false;
    $('readyText').textContent = n ?
      plural(n, 'of the big companies on our list has', 'of the big companies on our list have') + ' your details' + (S.phase1 ? '' : ' so far') +
        '. Start cleaning ' + (n === 1 ? 'it' : 'them') + ' up while we keep looking through the rest.' :
      S.phase1 ? 'None of the big companies on our list emailed you. We\u2019re still looking through the rest.' : 'Checking the big companies on our list.';
    $('seeList').hidden = !n;
    $('seeList').textContent = 'Start cleaning up';
  }

  // A business gets a tile once, when we're confident it's a business. Never people or "not sure".
  function considerTile(key, rec) {
    var s = S.senders[key];
    if (!s || !live) return;
    var c = live.idx && !s.shared ? DB.matchCompany(s.domain, live.idx) : null;
    var j = c ? null : DBFind.judge(s, Date.now());
    if (rec && (rec.tags || []).length && j && j.type) {
      var line = DBFind.findLine(s, j.type);
      if (line && live.finds.indexOf(line) === -1) live.finds.push(line);
    }
    var id = c ? c.id : 'x:' + key;
    if (live.shown[id]) return;
    if (!c && (s.shared || j.kind === 'person' || j.kind === 'notsure')) return;
    live.shown[id] = true;
    live.queue.push(c || { name: DBFind.displayName(s) });
    if (!live.pumping) pumpTiles();
  }

  // Tiles arrive one by one; if many arrive at once, a few go in together so we never fall behind.
  function pumpTiles() {
    if (!live) return;
    live.pumping = true;
    var n = reduced ? live.queue.length : live.queue.length > 30 ? Math.ceil(live.queue.length / 6) : 1;
    var frag = document.createDocumentFragment();
    for (var i = 0; i < n && live.queue.length; i++) frag.appendChild(tileNode(live.queue.shift()));
    $('grid').appendChild(frag);
    live.count = $('grid').children.length;
    $('liveCount').textContent = live.count.toLocaleString('en-AU');
    $('liveWord').textContent = (live.count === 1 ? 'company' : 'companies') + (S.scan.done ? ' found' : ' found so far');
    followGrid();
    announce();
    if (live.queue.length) setTimeout(pumpTiles, reduced ? 0 : 70);
    else live.pumping = false;
  }

  function tileNode(c) {
    return el('li', { class: 'tile' }, markNode(c), el('span', { class: 'nm', text: c.name }));
  }

  // The company's logo from logos/, or initials on a colour when there's none or it fails to load. Decorative: the name is always next to it.
  function initialsNode(name) {
    var t = DBFind.tile(name);
    return el('span', { class: 'mark c' + t.index, 'aria-hidden': 'true', text: t.initials });
  }
  function markNode(c) {
    var src = c && c.logo && c.id && LOGOS.hasOwnProperty(c.id) ? LOGOS[c.id] : '';
    if (!/^data:image\/webp;base64,[A-Za-z0-9+\/=]+$/.test(src)) return initialsNode(c.name);
    var box = el('span', { class: 'mark logo' + (c.logo.darkTile ? ' dark' : ''), 'aria-hidden': 'true' });
    box.appendChild(el('img', { src: src, alt: '', decoding: 'async', draggable: false,
      onerror: function () { box.replaceWith(initialsNode(c.name)); } }));
    return box;
  }

  // Follow the newest tiles gently, unless the person scrolls themselves.
  function followGrid() {
    if (!live || !live.follow || reduced || $('scan').hidden) return;
    var now = Date.now();
    if (now - live.lastFollow < 400) return;
    live.lastFollow = now;
    var last = $('grid').lastElementChild;
    if (last) last.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  ['wheel', 'touchmove', 'keydown'].forEach(function (ev) {
    window.addEventListener(ev, function (e) {
      if (!live || $('scan').hidden) return;
      if (ev === 'keydown' && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].indexOf(e.key) === -1) return;
      live.follow = false;
    }, { passive: true });
  });

  // For screen readers: the count every few seconds, not every tile.
  function announce(force) {
    if (!live) return;
    var now = Date.now();
    if (!force && now - live.lastAnnounce < 5000) return;
    live.lastAnnounce = now;
    $('liveAnnounce').textContent = plural(live.count, 'company', 'companies') + ' found' + (S.scan.done ? '.' : ' so far.');
  }

  function liveProgress() {
    if (!live || S.scan.done) return;
    var sc = S.scan;
    $('liveSub').textContent = sc.total ? sc.accounted.toLocaleString('en-AU') + ' of ' + sc.total.toLocaleString('en-AU') + ' emails checked' : 'Listing your emails';
    setBar(sc.total ? sc.accounted / sc.total : 0);
    var now = Date.now();
    if (live.finds.length && now - live.lastFind > 3000) {
      live.lastFind = now;
      $('findLine').textContent = live.finds.shift() + '.';
    }
    if (!$('review').hidden && S.scanning && now - (live.lastLate || 0) > 3000) { live.lastLate = now; addLateRows(); }
  }

  function finishScan() {
    S.scanning = false;
    S.scan.done = true;
    if (!S.grouped) S.grouped = DB.groupInbox(S.records, S.companies, S.user.email);
    if (live) { live.queue.forEach(function () {}); }
    var sc = S.scan, n = liveBusinessCount();
    $('stop').hidden = true; $('seeList').hidden = true;
    $('liveWord').textContent = n === 1 ? 'company found' : 'companies found';
    setBar(sc.total ? sc.accounted / sc.total : 1);
    var checked = sc.accounted.toLocaleString('en-AU') + ' of ' + sc.total.toLocaleString('en-AU') + ' emails';
    var text;
    if (sc.complete && !sc.stopped && !sc.error) {
      $('liveSub').textContent = 'All ' + sc.total.toLocaleString('en-AU') + ' emails checked';
      text = n ? 'That’s everyone we found. Let’s clean it up.' : 'We checked every email and didn’t find any businesses.';
    } else {
      $('liveSub').textContent = checked + ' checked';
      var why = sc.stopped ? 'You stopped the scan' : sc.error && sc.error.code === 'rate' ? MAIL() + ' asked us to stop' : sc.error && sc.error.code === 'auth' ? CO() + ' ended our access' :
        sc.error && sc.error.code === 'network' ? 'We lost touch with ' + MAIL() : sc.error ? 'Something went wrong' : 'We reached our limit';
      text = why + ' after checking ' + checked + '. This list isn’t complete.' +
        (sc.error && !sc.stopped ? ' (' + MAIL() + ' said: ' + String(sc.error.message || 'unknown error').slice(0, 120) + ')' : '');
    }
    $('findLine').textContent = '';
    $('liveDoneText').textContent = text;
    $('liveSpin').hidden = true;
    sc.ended = Date.now();
    paintScanStats();
    $('toReview').textContent = sc.complete && !sc.stopped && !sc.error ? 'See my list' : 'See what we found';
    $('toReview').hidden = !n && !Object.keys(S.senders).length;
    $('liveDone').hidden = false;
    announce(true);
    $('liveAnnounce').textContent = text;
    if (S.rows && S.mode === 'gmail') {
      addLateRows();
      var ff = document.querySelector('#groups .firstfive');
      if (ff) ff.replaceWith(firstFiveNode());
    }
  }

  // Counts and times only, so we can see where a scan spends its time. Nothing about who was found.
  function scanStatsText() {
    var sc = S.scan, st = (S.gmail && S.gmail.stats) || {}, p1 = sc.phase1Stats || {}, r = sc.result || {};
    var secs = function (a, b) { return a && b ? Math.round((b - a) / 1000) + ' s' : 'n/a'; };
    return [
      'Emails in mailbox: ' + sc.total,
      'Emails accounted for: ' + sc.accounted + (sc.complete && !sc.stopped && !sc.error ? ' (complete)' : ' (not complete)'),
      'Step 1, our ' + (sc.known || 0) + ' companies: ' + secs(sc.started, sc.ready) + ', ' + (p1.searches || 0) + ' searches, ' + (p1.reads || 0) + ' emails read',
      'Step 2, everyone else: ' + secs(sc.ready || sc.started, sc.ended) + ', ' + ((st.searches || 0) - (p1.searches || 0)) + ' searches, ' + ((st.reads || 0) - (p1.reads || 0)) + ' emails read',
      'Total time: ' + secs(sc.started, sc.ended),
      'Senders: ' + (r.senders || 0) + ', bulk senders not read further: ' + (r.bulk || 0) + ', dated from message ids: ' + (r.datedByIds || 0),
      'Step 2 reads by purpose: ' + ['discover', 'history', 'signal'].map(function (k) { return k + ' ' + (((r.readsBy || {})[k]) || 0); }).join(', '),
      'Estimated quota used: ' + Math.round(((st.reads || 0) * 19 + (st.searches || 0) * 6) / 1000) + ',000 units (reads about 19 each, searches about 6)',
      'Message id times matched real dates: ' + ((r.idCheck || {}).ok || 0) + ' of ' + ((r.idCheck || {}).n || 0) + ' checked',
      'Searches that missed the email that led to them: ' + (r.notCovered || 0),
      'Emails skipped as unreadable: ' + (r.skipped || 0),
      'Times ' + MAIL() + ' asked us to slow down: ' + (st.slowdowns || 0) + (st.slowdowns ? ' (' + Object.keys(st.reasons || {}).map(function (k) { return k + ' x' + st.reasons[k]; }).join(', ') + ')' : ''),
      'Slowest speed: ' + Math.round(st.slowestRate || 0) + ' requests a second, speed at the end: ' + Math.round((S.gmail && S.gmail.rate) || 0),
      'Time spent paused for ' + MAIL() + ': ' + Math.round((st.pausedMs || 0) / 1000) + ' s, timed waits Gmail asked for: ' + (st.penalties || 0),
      MAIL() + '\u2019s message: ' + (st.message || 'none'),
      'Requests per second allowed: ' + (CFG.REQUESTS_PER_SECOND || 35) + ', readers at once: ' + (CFG.CONCURRENCY || 8)
    ].join('\n');
  }
  function paintScanStats() {
    var box = clear($('scanStats'));
    box.hidden = S.mode !== 'gmail' || LIMITED;
    if (box.hidden) return;
    var text = scanStatsText();
    box.append(el('summary', { text: 'Scan details' }), el('p', { class: 'note', text: 'Counts and times only. Nothing here names anyone, and it isn\u2019t sent anywhere.' }),
      el('pre', { text: text }), copyBtn('Copy details', text));
  }

  $('stop').onclick = function () {
    if (S.gmail) S.gmail.stop();
  };
  // The list opens once and then only grows: new finds go at the bottom, so nothing moves under the person.
  function openList() {
    if (S.rows && S.listOpened) addLateRows(); else { buildRows(); renderReview(); S.listOpened = true; }
    show('review');
  }
  $('seeList').onclick = openList;
  $('toReview').onclick = openList;

  function addLateRows() {
    if (!S.listOpened) return;
    var added = buildRows(true);
    if (added.length) {
      var sec = $('lateGroup');
      if (!sec) {
        sec = el('section', { class: 'group', id: 'lateGroup' }, headMore('h2', null, 'Found while you were cleaning up', 'We found these after you started. We\u2019ve picked a starting point for each, like the ones above.'), el('div', { class: 'rows' }));
        $('groups').appendChild(sec);
      }
      var box = sec.querySelector('.rows');
      added.forEach(function (r) { box.appendChild(rowNode(r)); });
      runRules();
      S.lateNote = plural(added.length, 'business', 'businesses') + ' just added at the bottom.';
      $('revTitle').textContent = plural(S.rows.length + S.noContact.length + S.others.length, 'business', 'businesses') + ' found in your email';
      updateDock();
    } else S.lateNote = '';
    paintScanBanner();
  }

  function paintScanBanner() {
    var b = $('scanBanner'), sc = S.scan;
    if (!sc || S.mode !== 'gmail') { b.hidden = true; return; }
    clear(b);
    b.hidden = false;
    var checked = sc.accounted.toLocaleString('en-AU') + ' of ' + sc.total.toLocaleString('en-AU') + ' emails';
    b.classList.toggle('busy', !!S.scanning);
    if (S.scanning) {
      var bar = el('div', { class: 'minibar', 'aria-hidden': 'true' }, el('div'));
      bar.firstChild.style.transform = 'scaleX(' + (sc.total ? Math.min(1, sc.accounted / sc.total) : 0) + ')';
      b.append(el('span', { class: 'txt' }, el('strong', { text: sc.total ? 'Still looking: ' + checked + ' checked.' : 'Still looking.' }), ' ',
          el('span', { text: S.lateNote || 'New finds are added at the bottom.' })),
        el('button', { class: 'link', text: 'Stop looking', onclick: function () { if (S.gmail) S.gmail.stop(); } }), bar);
      b.prepend(el('span', { class: 'spin', 'aria-hidden': 'true' }));
    } else if (sc.complete && !sc.stopped && !sc.error) {
      b.append(el('span', { class: 'txt', text: 'Scan finished. That\u2019s everyone we found. ' + (S.lateNote || '') }));
    } else {
      b.append(el('span', { class: 'txt', text: 'Scan stopped after ' + checked + '. This list isn\u2019t complete. ' + (S.lateNote || '') }));
    }
  }

  function setBar(p) {
    $('prog').firstElementChild.style.transform = 'scaleX(' + p + ')';
    $('prog').setAttribute('aria-valuenow', Math.round(p * 100));
  }

  // Opens a few full emails, only from matched companies we can contact, never banks or health.
  function readBodies(grouped) {
    if (LIMITED && !DEMO) return Promise.resolve(grouped);
    var todo = grouped.matched.filter(function (g) { return contactable(g.company) && !g.company.sensitive && !g.member; });
    // Several companies at once; the client's rate limit keeps the pace.
    var i = 0, done = 0;
    if (todo.length) $('liveSub').textContent = 'Looking for member numbers';
    function next() {
      if (i >= todo.length) return Promise.resolve();
      var g = todo[i++];
      var ids = DB.bodiesToFetch(g, CFG.BODIES_PER_COMPANY || 3);
      if (!ids.length) { done++; return next(); }
      return S.gmail.bodies(ids).then(function (texts) {
        g.member = DB.findMemberNumber(texts);
        g.savedCard = DB.hasSavedCardHint(texts);
        texts.length = 0;
        done++;
        $('liveSub').textContent = 'Looking for member numbers: ' + done + ' of ' + todo.length;
        return next();
      });
    }
    var lanes = [];
    for (var w = 0; w < Math.min(CFG.CONCURRENCY || 8, todo.length); w++) lanes.push(next());
    return Promise.all(lanes).then(function () { return grouped; });
  }

  function scanProblem(err) {
    var code = err && err.code;
    if (code === 'auth') problem(MAIL() + ' access ended', CO() + ' stopped our access before the scan finished. This happens if access expires or you removed it.', 'Nothing was saved. Try again, or pick companies yourself.');
    else if (code === 'scope') problem('Stickybeak needs to read your email', CO() + " didn't give permission to read your email, so we couldn't look for companies.", 'If you try again, tick the box that lets Stickybeak view your email.');
    else if (code === 'rate') problem(MAIL() + ' is busy', MAIL() + ' asked us to slow down and kept saying no, even after we slowed right down. Wait a few minutes and try again.', "We've disconnected " + MAIL() + ". Nothing was saved. (" + MAIL() + " said: " + err.message.replace(/^(Gmail|Outlook) is busy \(|\)$/g, '') + ')');
    else if (code === 'network') problem('Connection problem', "We lost touch with " + MAIL() + " part way through. Check your connection and try again.", "We've disconnected " + MAIL() + ". Nothing was saved.");
    else problem('Something went wrong', "The scan stopped because of an error. We've disconnected " + MAIL() + " and nothing was saved.", 'Try again, or pick companies yourself. (' + ((err && err.message) || 'unknown error') + ')');
  }

  function when(ts) {
    if (!ts) return 'unknown';
    var d = (Date.now() - ts) / 864e5;
    if (d < 1) return 'today';
    if (d < 2) return 'yesterday';
    if (d < 14) return Math.floor(d) + ' days ago';
    if (d < 60) return Math.floor(d / 7) + ' weeks ago';
    if (d < 365) return Math.floor(d / 30) + ' months ago';
    return String(new Date(ts).getFullYear());
  }

  /* ---------- Breach notes: the whole public list is loaded, and matched here in the browser ---------- */

  var breachIdx = null, breachLoading = null;
  function loadBreaches() {
    if (breachLoading) return breachLoading;
    var opts = { credentials: 'omit', cache: 'default', referrerPolicy: 'no-referrer' };
    var hibp = DEMO ? Promise.resolve(DEMO.BREACHES) : fetch('https://haveibeenpwned.com/api/v3/breaches', opts).then(function (r) { if (!r.ok) throw new Error('hibp'); return r.json(); });
    var au = fetch('data/au-breaches.json', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : { breaches: [] }; }).catch(function () { return { breaches: [] }; });
    breachLoading = Promise.all([hibp, au]).then(function (x) {
      breachIdx = DBFind.breachIndex(x[0], x[1].breaches);
      if (!$('review').hidden) document.querySelectorAll('#groups .row').forEach(paintBreach);
    }, function () { breachIdx = null; /* carry on without labels */ });
    return breachLoading;
  }
  function breachOf(r) { return breachIdx ? DBFind.breachFor(r.company.domains || [], breachIdx) : null; }
  function breachNode(r) {
    var b = breachOf(r);
    if (!b) return null;
    var d = b.latest;
    return el('details', { class: 'breach' }, el('summary', { text: b.label }),
      el('div', null,
        el('p', { text: 'Breach date: ' + formatDate(d.date) + '.' }),
        d.classes.length ? el('p', { text: 'Data involved: ' + d.classes.join(', ') + '.' }) : null,
        el('p', { text: 'This company had a breach. We don’t know if your details were in it.' }),
        el('p', null, el('a', { href: d.source === 'Have I Been Pwned' ? 'https://haveibeenpwned.com/' : d.url, target: '_blank', rel: 'noreferrer',
          text: d.source === 'Have I Been Pwned' ? 'Check for yourself on Have I Been Pwned' : 'Read the official notice' }))));
  }
  function paintBreach(row) {
    var r = rowById(row.dataset.id);
    if (!r || row.querySelector('.breach')) return;
    var n = breachNode(r);
    if (n) row.querySelector('.who').appendChild(n);
  }

  /* ---------- Rows for review ---------- */

  var PROOF = ['ID copies', 'Payslips', 'Bank statements', 'Tax returns', 'Passport details', 'Visa details'];
  // appendOnly: keep the rows already shown as they are and return only the new ones (added to the end).
  function buildRows(appendOnly) {
    var now = Date.now(), names = {}, rows = [], prev = {};
    (S.rows || []).forEach(function (r) { prev[r.id] = r; });
    S.noContact = []; S.others = []; S.people = 0;
    var grouped = S.grouped || DB.groupInbox(S.records, S.companies, S.user.email);
    var listKeys = {};
    grouped.matched.forEach(function (g) {
      var c = g.company;
      if (!S.phase1 && !(S.doneCo || {})[c.id]) return; // still being checked
      (c.domains || []).forEach(function (d) { listKeys[DB.baseDomain(d)] = c; });
      if (g.recipientName) names[g.recipientName] = (names[g.recipientName] || 0) + g.count;
      if (!contactable(c)) { S.noContact.push(c.name); return; }
      var group = DB.classify(g, now);
      var s = senderFor(c);
      var count = Math.max(s ? (S.counts[s.key] || 0) : 0, (S.estimates || {})[c.id] || 0, g.count);
      var info = { scanned: true, name: '', member: g.member || '', marketing: g.marketing > 0, savedCard: !!g.savedCard, orders: g.orders, idChecks: g.idChecks };
      rows.push({ id: c.id, company: c, group: group, info: info, choice: DB.DEFAULT_CHOICE[group], pick: DB.DEFAULT_CHOICE[group], count: count,
        docs: s ? DBFind.judge(s, now).docs.filter(function (d) { return d.found; }) : [], first: s ? s.first : 0, last: g.last || 0,
        meta: [c.type, plural(count, 'email', 'emails'), 'latest ' + when(g.last)].join(' \u00b7 ') });
    });
    Object.keys(S.senders).forEach(function (k) {
      var s = S.senders[k];
      if (!s.shared && (listKeys[k] || (live && live.idx && DB.matchCompany(s.domain, live.idx)))) return;
      var j = DBFind.judge(s, now);
      if (j.kind === 'person') { S.people++; return; }
      if (j.kind === 'newsletter') { S.others.push(DBFind.displayName(s)); return; }
      // Where to write, and whether it's worth writing there at all. Only 'ready' addresses are selected for the person.
      var ct = DBFind.contactFor(s, now, S.contactDir);
      var name = ct.known || DBFind.displayName(s);
      var pick = ct.status === 'ready' ? j.choice : null;
      var company = { id: 'x:' + k, name: name, type: j.type ? j.type.label : 'Not sure what this is', domains: s.shared ? [] : [s.domain],
        privacyEmail: ct.email, requestFormUrl: null, sensitive: j.group === 'C', synthetic: true, warning: '' };
      rows.push({ id: company.id, company: company, forgotten: true, sender: s, judged: j, contact: ct, group: j.kind === 'notsure' ? 'notsure' : 'forgotten',
        choice: pick, pick: pick, docs: j.docs, first: s.first, last: s.last || 0, count: S.counts[k] || s.reads, reason: j.reason,
        info: { scanned: true }, evidence: DBFind.evidence(s),
        meta: [company.type, plural(S.counts[k] || s.reads, 'email', 'emails'), 'latest ' + when(s.last)].join(' \u00b7 ') });
    });
    // The same business under two web addresses gets one request, not two.
    var dup = DBFind.duplicates(rows.filter(function (r) { return r.forgotten && !r.sender.shared; }).map(function (r) {
      return { key: r.id, domain: r.sender.domain, contact: r.contact, last: r.last };
    }));
    rows.forEach(function (r) {
      if (!dup[r.id]) return;
      var keep = rows.filter(function (x) { return x.id === dup[r.id]; })[0];
      r.contact = { status: 'check', email: r.contact.email, grade: r.contact.grade, duplicate: true,
        reason: 'Looks like the same business as another one on your list (' + keep.company.name + '). One request is enough.' };
      r.choice = r.pick = null;
    });
    // Keep what the person already changed.
    rows.forEach(function (r) {
      var p = prev[r.id];
      if (p && !p.manual && !p.addressEdited && r.contact && r.contact.status !== 'ready') p = null; // no longer safe to select for them
      if (p) { r.choice = p.choice; r.manual = p.manual; r.rule = p.rule; if (p.addressEdited) { r.company.privacyEmail = p.company.privacyEmail; r.addressEdited = true; } }
    });
    rows.sort(function (a, b) {
      if (a.group !== 'forgotten' || b.group !== 'forgotten') return 0;
      var pa = a.docs.some(function (d) { return d.found && PROOF.indexOf(d.label) !== -1; }) ? 0 : 1;
      var pb = b.docs.some(function (d) { return d.found && PROOF.indexOf(d.label) !== -1; }) ? 0 : 1;
      var ga = 'ABC'.indexOf(a.judged.group || 'C'), gb = 'ABC'.indexOf(b.judged.group || 'C');
      return (pa - pb) || (ga - gb) || ((a.first || 0) - (b.first || 0));
    });
    if (appendOnly) {
      var fresh = rows.filter(function (r) { return !prev[r.id]; });
      fresh.forEach(function (r) { r.late = true; });
      S.rows = (S.rows || []).concat(fresh);
      S.others.sort();
      return fresh;
    }
    S.rows = rows;
    S.others.sort();
    if (!S.user.name) {
      var best = '', n = 0;
      Object.keys(names).forEach(function (k) { if (names[k] > n) { best = k; n = names[k]; } });
      S.user.name = best;
    }
  }
  function senderFor(c) {
    for (var i = 0; i < (c.domains || []).length; i++) {
      var s = S.senders[DB.baseDomain(c.domains[i])];
      if (s) return s;
    }
    return null;
  }

  /* ---------- Mode B: pick companies yourself ---------- */

  // via: which email the person said they use (from the connect window), so "Send them with" starts right.
  function startManual(via) {
    via = typeof via === 'string' && DB.PROVIDERS[via] ? via : '';
    closeConnect();
    fresh();
    S.mode = 'manual';
    S.provider = 'google'; // the picker's words and summary are the Gmail ones; a failed Outlook try mustn't change them
    $('pName').value = ''; $('pEmail').value = ''; $('pSearch').value = '';
    S.sendVia = via || 'app'; S.viaChosen = !!via; paintVia();
    dataReady.then(renderPick);
    show('pick');
  }
  $('manual').onclick = startManual;
  ['viaYahoo', 'viaIcloud'].forEach(function (id) { $(id).onclick = function () { startManual($(id).getAttribute('data-via')); }; });

  // Which webmail opens each email. Guessed from the address until the person picks one.
  function paintVia() {
    var sel = clear($('pVia'));
    Object.keys(DB.PROVIDERS).forEach(function (k) {
      sel.appendChild(el('option', { value: k, text: DB.PROVIDERS[k].name, selected: k === S.sendVia }));
    });
    sel.value = S.sendVia;
  }
  $('pEmail').addEventListener('input', function () {
    if (S.viaChosen) return;
    S.sendVia = DB.providerFor(DB.cleanHeader($('pEmail').value));
    $('pVia').value = S.sendVia;
  });
  $('pVia').addEventListener('change', function () { S.sendVia = $('pVia').value; S.viaChosen = true; });
  $('pickBack').onclick = function () { show('start'); };

  function renderPick() {
    var q = $('pSearch').value.trim().toLowerCase();
    var list = S.companies.filter(function (c) {
      return !q || c.name.toLowerCase().indexOf(q) !== -1 || c.type.toLowerCase().indexOf(q) !== -1 ||
        (c.domains || []).some(function (d) { return d.indexOf(q) !== -1; });
    }).sort(function (a, b) { return (contactable(b) - contactable(a)) || a.name.localeCompare(b.name); });
    var box = clear($('plist'));
    list.forEach(function (c) {
      var ok = contactable(c), picked = !!S.picked[c.id], idn = 'p-' + c.id;
      var pill = !ok ? ['No contact yet', 'tagpill off'] : c.sensitive ? ['Usually skipped', 'tagpill off'] : c.privacyEmail ? ['Email', 'tagpill'] : ['Web form', 'tagpill'];
      var row = el('div', { class: 'row', 'data-id': c.id },
        el('input', { type: 'checkbox', id: idn, checked: picked, disabled: !ok, 'aria-describedby': idn + '-m' }),
        el('div', { class: 'co' }, markNode(c), el('div', null, el('label', { for: idn }, el('strong', { text: c.name })), el('p', { class: 'meta', id: idn + '-m', text: c.type + (ok ? '' : '. Found, but no privacy contact yet.') }))),
        el('span', { class: pill[1], text: pill[0] }));
      if (picked) {
        var mid = 'm-' + c.id;
        row.appendChild(el('div', { class: 'member field' },
          el('label', { for: mid, text: 'Member or account number (optional)' }),
          el('input', { id: mid, value: S.picked[c.id].member || '', maxlength: 30, autocomplete: 'off', 'data-member': c.id }),
          el('small', { class: 'err', id: mid + '-e', role: 'alert' })));
      }
      box.appendChild(row);
    });
    $('pCount').textContent = q ? plural(list.length, 'match', 'matches') : plural(list.length, 'company', 'companies') + ' on our list';
    updatePickDock();
  }
  $('pSearch').addEventListener('input', renderPick);
  $('plist').addEventListener('change', function (e) {
    if (e.target.type !== 'checkbox') return;
    var id = e.target.closest('.row').dataset.id;
    if (e.target.checked) S.picked[id] = { member: '' }; else delete S.picked[id];
    renderPick();
    var again = $('p-' + id); if (again) again.focus();
  });
  $('plist').addEventListener('input', function (e) {
    var id = e.target.getAttribute('data-member');
    if (!id) return;
    var v = DB.cleanHeader(e.target.value);
    var digits = v.replace(/\D/g, '');
    var bad = digits.length >= 13 && digits.length <= 19 && DB.luhn(digits);
    $('m-' + id + '-e').textContent = bad ? "That looks like a card number. Don't include card numbers." : '';
    S.picked[id].member = bad ? '' : v;
  });
  function updatePickDock() {
    var n = Object.keys(S.picked).length;
    $('pickMain').textContent = n ? plural(n, 'company', 'companies') + ' picked' : 'None picked yet';
    $('pickSub').textContent = n ? '' : 'Tick the companies you want to ask';
  }
  $('pickNext').onclick = function () {
    var name = DB.cleanHeader($('pName').value), email = DB.cleanHeader($('pEmail').value);
    var ids = Object.keys(S.picked);
    var msg = !name ? 'Add your full name first.' : !DB.isEmail(email) ? 'Add the email address they know you by.' : !ids.length ? 'Pick at least one company.' : '';
    $('pickSub').textContent = msg;
    if (msg) { (!name ? $('pName') : !DB.isEmail(email) ? $('pEmail') : $('pSearch')).focus(); return; }
    S.user = { name: name, email: email.toLowerCase() };
    S.rows = ids.map(function (id) {
      var c = S.companies.filter(function (x) { return x.id === id; })[0];
      var group = c.sensitive ? 'safe' : 'picked';
      return { id: id, company: c, group: group, choice: DB.DEFAULT_CHOICE[group], pick: DB.DEFAULT_CHOICE[group], meta: c.type,
        info: { scanned: true, name: name, member: S.picked[id].member || '' } };
    });
    S.edits = {};
    renderReview();
    show('review');
  };

  /* ---------- Review ---------- */

  function factsFor(r) {
    if (!r.forgotten) return DB.factsFor(r.company, r.info, S.user);
    var law = r.judged && (r.judged.group === 'C' || (r.judged.type && r.judged.type.id === 'employer'));
    var f = [{ label: 'Name', value: S.user.name || 'Your name', rule: 'need', found: !!S.user.name },
      { label: 'Email', value: S.user.email || 'Your email', rule: 'need', found: true }];
    (r.docs || []).forEach(function (d) {
      f.push({ label: d.label, value: d.found ? 'You sent it' + (d.date ? ' in ' + new Date(d.date).getFullYear() : '') : 'May hold', rule: law ? 'law' : '', found: !!d.found });
    });
    return f;
  }
  function rowById(id) { return S.rows.filter(function (r) { return r.id === id; })[0]; }

  function renderReview() {
    var total = S.rows.length + S.noContact.length;
    $('revTitle').textContent = S.mode === 'manual' ? 'Choose what each company keeps' : plural(total + S.others.length, 'business', 'businesses') + ' found in your email';
    $('hibpCredit').hidden = S.mode !== 'gmail';
    if (S.mode === 'gmail' && S.scan) paintScanBanner(); else $('scanBanner').hidden = true;
    $('rName').value = S.user.name;
    $('rNameHint').textContent = S.mode === 'manual' ? '' : S.user.name ? 'We found this name in your emails. Change it if it is wrong.' : "We couldn't find your name. Add it so the emails make sense.";
    var g = clear($('groups'));
    if (S.mode === 'manual') g.appendChild(el('p', null, el('button', { class: 'link', text: 'Back to the list', onclick: function () { show('pick'); } })));
    if (S.mode === 'gmail') g.appendChild(rulesNode());
    g.appendChild(firstFiveNode());
    GROUPS.forEach(function (gr) {
      var rows = S.rows.filter(function (r) { return r.group === gr[0] && !r.late; });
      if (!rows.length) return;
      g.appendChild(el('section', { class: 'group' }, headMore('h2', null, gr[1], gr[2]),
        el('div', { class: 'rows' }, rows.map(rowNode))));
    });
    if (S.mode !== 'manual' && (S.noContact.length || S.others.length)) {
      var box = el('div', { class: 'rows' });
      if (S.noContact.length) box.appendChild(el('p', { class: 'none' }, el('strong', { text: 'Found, but no contact yet: ' }), S.noContact.join(', ') + '. We only use privacy emails we have checked on the company’s own website.'));
      if (S.others.length) box.appendChild(el('div', { class: 'none' },
        el('p', null, el('strong', { text: plural(S.others.length, 'other sender', 'other senders') + ' not on our list yet.' }), ' Their newsletters usually have an unsubscribe link at the bottom.'),
        el('details', { class: 'others' }, el('summary', { text: 'Show them' }), el('ul', null, S.others.slice(0, 200).map(function (n) { return el('li', { text: n }); })))));
      g.appendChild(el('section', { class: 'group' }, headMore('h2', null, 'No contact yet', "We found these in your inbox, but don't have a privacy contact for them."), box));
    }
    if (S.mode === 'gmail' && S.people) g.appendChild(el('p', { class: 'note', text: 'We left out ' + plural(S.people, 'person', 'people') + ', like friends and family. We never suggest emailing them.' }));
    if (S.mode === 'gmail') runRules();
    else S.rows.forEach(function (r) { updateRow(rowEl(r.id)); });
    updateDock();
  }

  function rowEl(id) { return document.querySelector('#groups .row[data-id="' + CSS.escape(id) + '"]'); }

  /* ---------- Rules ---------- */

  function ruleDef(id) { return DB.RULES.filter(function (d) { return d.id === id; })[0]; }
  function ruleName(st) {
    var d = ruleDef(st.id);
    return d.after ? d.label + ' ' + st.years + ' ' + d.after : d.label;
  }
  function select(label, options, value, onchange) {
    var sel = el('select', { 'aria-label': label, onchange: onchange });
    options.forEach(function (o) { sel.appendChild(el('option', { value: String(o[0]), text: o[1], selected: String(o[0]) === String(value) })); });
    return sel;
  }
  function rulesNode() {
    var list = el('ul', { class: 'rulelist' });
    S.rules.forEach(function (st) {
      var d = ruleDef(st.id), idn = 'rule-' + st.id;
      var li = el('li', { class: 'rule', 'data-rule': st.id });
      var cb = el('input', { type: 'checkbox', id: idn, checked: st.on, onchange: function () { st.on = cb.checked; runRules(); } });
      var what = el('span', { class: 'what' }, el('label', { for: idn, text: d.label }));
      if (d.after) {
        what.append(' ', select('Years for: ' + d.label, DB.RULE_YEARS.map(function (y) { return [y, String(y)]; }), st.years,
          function (e) { st.years = Number(e.target.value); runRules(); }), ' ' + d.after);
      }
      li.append(cb, el('div', { class: 'main' }, what,
        el('span', { class: 'then' }, el('span', { 'aria-hidden': 'true', text: '\u2192 ' }),
          select('What to do: ' + ruleName(st), CHOICES, st.choice, function (e) { st.choice = e.target.value; runRules(); }))),
        el('span', { class: 'n', id: 'ruleN-' + st.id }));
      list.appendChild(li);
    });
    return el('section', { class: 'rules', 'aria-labelledby': 'rulesTitle' },
      headMore('h2', { id: 'rulesTitle' }, 'Quick rules', 'Change lots of businesses at once, including ones we find later. Your own choices always stay. If two rules fit, the higher one wins. Banks, insurers, health and businesses we\u2019re not sure about are never changed.'),
      list, el('p', { class: 'why', id: 'rulesDone', role: 'status' }));
  }
  // Applies the rules to every row, then repaints rows, counts and the dock.
  function runRules() {
    var now = Date.now();
    DB.applyRules(S.rows, S.rules, now);
    S.rows.forEach(function (r) {
      var row = rowEl(r.id);
      if (!row) return;
      row.querySelectorAll('input[type=radio]').forEach(function (i) { i.checked = i.value === r.choice; });
      updateRow(row);
    });
    var on = 0;
    S.rules.forEach(function (st) {
      var n = $('ruleN-' + st.id), d = ruleDef(st.id);
      if (!n) return;
      var fits = S.rows.filter(function (r) { return !DB.ruleExempt(r) && d.test(r, now, st); }).length;
      var set = S.rows.filter(function (r) { return r.rule === st.id; }).length;
      n.textContent = st.on ? (set === fits ? plural(set, 'business', 'businesses') : set + ' of ' + fits + ' (a higher rule set the rest)') : 'Fits ' + plural(fits, 'business', 'businesses');
      var li = n.closest('li');
      li.classList.toggle('on', st.on);
      li.querySelector('.then select').setAttribute('aria-label', 'What to do: ' + ruleName(st));
      if (st.on) on++;
    });
    if ($('rulesDone')) $('rulesDone').textContent = on ? plural(on, 'rule', 'rules') + ' on. ' + plural(S.rows.filter(function (r) { return r.rule; }).length, 'business', 'businesses') + ' set by a rule.' : '';
    updateDock();
  }

  function firstFiveNode() {
    var top = S.mode === 'gmail' ? DB.topFive(S.rows) : [];
    var box = el('section', { class: 'firstfive', 'aria-labelledby': 'ffTitle' });
    if (top.length) {
      headMore('h2', { id: 'ffTitle' }, 'Do these ' + top.length + ' first', 'Our best guess at who holds the most about you, from documents you sent, orders, saved cards, ID checks and old accounts.').forEach(function (n) { box.appendChild(n); });
      box.appendChild(el('ol', null, top.map(function (t) {
        var r = rowById(t.id);
        return el('li', null, el('strong', { text: r.company.name }), t.why.length ? el('span', { class: 'why', text: ' (' + t.why.join(', ') + ')' }) : null);
      })));
    } else box.appendChild(el('h2', { id: 'ffTitle', class: 'vh', text: 'Our picks' }));
    box.appendChild(el('div', { class: 'acts' }, el('button', { class: 'btn alt sm', id: 'usePicks', text: 'Use our picks', onclick: usePicks }),
      el('span', { class: 'why', id: 'picksDone', role: 'status' })));
    return box;
  }

  // Sets every company back to our suggested choice. They still see the full list before sending.
  function usePicks() {
    S.rows.forEach(function (r) { r.choice = r.pick; r.manual = false; r.rule = ''; });
    S.rules.forEach(function (st) {
      st.on = false;
      var cb = $('rule-' + st.id);
      if (cb) cb.checked = false;
    });
    if (S.mode === 'gmail') runRules();
    else S.rows.forEach(function (r) { var row = rowEl(r.id); if (!row) return; row.querySelectorAll('input[type=radio]').forEach(function (i) { i.checked = i.value === r.choice; }); updateRow(row); });
    updateDock();
    $('picksDone').textContent = 'Done. Every company is set to our suggestion' + (S.mode === 'gmail' ? ' and the rules are off' : '') + '. Check the list below before you send.';
  }

  function rowNode(r) {
    var c = r.company;
    return el('article', { class: 'row', 'data-id': r.id },
      el('div', { class: 'who' }, el('div', { class: 'co' }, markNode(c), el('h3', { text: c.name })), el('p', { class: 'meta', text: r.meta }),
        r.evidence ? el('p', { class: 'evidence', text: r.evidence }) : null, breachNode(r)),
      segNode('c-' + r.id, r.choice, 'What should ' + c.name + ' do?'),
      holdNode(factsFor(r), r.choice),
      el('div', { class: 'foot' }, el('div', { class: 'notes' }, el('p', { class: 'rulenote' }), el('p', { class: 'reason' }), el('p', { class: 'addr' })),
        el('button', { class: 'link' }, 'Read the email', el('span', { class: 'vh', text: ' to ' + c.name }))));
  }

  function updateRow(row) {
    var r = rowById(row.dataset.id), c = r.company;
    row.querySelector('.hold').replaceWith(holdNode(factsFor(r), r.choice));
    var reason = '', addr = '';
    if (r.forgotten) {
      var ct = r.addressEdited ? null : r.contact;
      reason = r.choice === r.pick && !r.rule ? (r.reason || '') : '';
      if (ct && ct.status !== 'ready' && (!r.choice || r.choice === 'skip')) reason = (ct.status === 'blocked' ? 'We can\u2019t email them. ' : 'Not selected. ') + ct.reason;
      if (r.choice && r.choice !== 'skip') addr = !c.privacyEmail ? (ct && ct.status === 'blocked' ? ct.reason + ' ' : 'We didn\u2019t find an address to write to. ') + 'Add an address under Read the email, or we won\u2019t send it.' :
        'Sends to ' + c.privacyEmail + '. ' + (!ct ? 'You typed this address.' : ct.grade === 'P' ? ct.reason : ct.status === 'check' ? 'Check it first. ' + ct.reason : 'Found in your emails, so it may be out of date.');
      else if (r.choice === 'skip' && r.choice !== r.pick) reason = "We won't email them.";
    } else {
      reason = r.choice === 'skip' && r.group !== 'safe' ? "We won't email them." : (c.warning || '');
      if (r.choice !== 'skip' && !c.privacyEmail) addr = 'They take requests through a web form, so you\u2019ll paste this one in yourself.';
    }
    var st = r.rule && S.rules.filter(function (x) { return x.id === r.rule; })[0];
    var foot = row.querySelector('.foot');
    foot.querySelector('.rulenote').textContent = st ? 'Set by your rule: ' + ruleName(st) + '.' : '';
    foot.querySelector('.reason').textContent = reason;
    foot.querySelector('.addr').textContent = addr;
    row.querySelector('.link').hidden = !r.choice || r.choice === 'skip';
  }

  function going() { return S.rows.filter(function (r) { return r.choice && r.choice !== 'skip'; }); }
  function noAddress(r) { return r.forgotten && !r.company.privacyEmail; }
  function updateDock() {
    var list = going(), s = list.filter(function (r) { return r.choice === 'strip'; }).length;
    $('dockMain').textContent = list.length ? plural(list.length, 'email', 'emails') + ' ready' : 'No emails to send';
    $('dockSub').textContent = list.length ? s + ' strip back, ' + (list.length - s) + ' delete' : 'Choose an option for at least one company';
    $('toConfirm').disabled = !list.length;
  }

  $('groups').addEventListener('change', function (e) {
    var row = e.target.closest('.row');
    if (!row || e.target.type !== 'radio') return;
    var r = rowById(row.dataset.id);
    r.choice = e.target.value; r.manual = true; r.rule = '';
    updateRow(row); updateDock();
  });
  $('rName').addEventListener('input', function () {
    S.user.name = DB.cleanHeader($('rName').value);
    document.querySelectorAll('#groups .row').forEach(updateRow);
  });

  /* ---------- Emails ---------- */

  function editKey(r) { return r.id + ':' + r.choice; }
  function draftFor(r) {
    if (r.forgotten) return DBFind.draftForgotten(r.sender, r.judged, r.choice === 'strip' ? 'strip' : 'delete', S.user, { name: r.company.name });
    return DB.draft(r.company, factsFor(r), r.choice, S.user, { guest: r.group === 'guest', member: r.info.member, extraLines: r.company.playbook && r.company.playbook.extraLines });
  }
  function bodyFor(r) { return S.edits[editKey(r)] != null ? S.edits[editKey(r)] : draftFor(r); }
  function finalBody(r) { return DB.withTag(bodyFor(r), S.tagOn); }
  function refFor(r) {
    if (S.mode !== 'gmail') return '';
    if (!S.refs[r.id]) S.refs[r.id] = DB.makeRef(function (n) { return crypto.getRandomValues(new Uint8Array(n)); });
    return S.refs[r.id];
  }
  function subjectFor(r) { return DB.subjectFor(r.choice, r.group === 'guest', refFor(r), !!r.forgotten); }
  function replyTo() {
    if (S.mode !== 'gmail') return [];
    if (MS()) { var share = shareAddress(); return share && DB.isEmail(share) ? [S.user.email, share] : []; }
    return DB.replyToList(S.user.email, shareAddress());
  }
  function recipient(r) {
    var test = DEMO ? null : DB.testRecipient(CFG.TEST_RECIPIENT, S.user.email);
    if (S.mode === 'gmail' && test !== null) return test;
    return r.company.privacyEmail;
  }
  function toLine(r) {
    var c = r.company;
    if (!c.privacyEmail) return 'Goes through ' + c.name + '’s web form. You’ll paste this text in yourself.';
    var to = recipient(r);
    if (!to) return 'We didn\u2019t find an address to write to. Add one below.';
    var s = 'To ' + to + (to !== c.privacyEmail ? ' (test address, instead of ' + c.privacyEmail + ')' : '');
    if (S.user.email) s += ', from ' + S.user.email;
    if (replyTo().length) s += '. Replies go to ' + replyTo().join(' and ');
    if (r.forgotten) s += '. This address is from your emails, so it may be out of date.';
    else if (c.checkedOn) s += '. Address checked on ' + formatDate(c.checkedOn) + '.';
    else if (c.demo) s += '. Made-up address for the demo.';
    return s;
  }
  function formatDate(iso) {
    var d = new Date(iso + 'T00:00:00');
    return isNaN(d) ? iso : d.toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' });
  }

  var openRow = null;
  function tagPreview() {
    $('mailTag').textContent = '';
    if (S.tagOn) $('mailTag').append('Added at the bottom when sent: ', el('b', { text: DB.TAG_LINE }));
    else $('mailTag').textContent = 'The Stickybeak line is switched off.';
  }
  $('groups').addEventListener('click', function (e) {
    if (!e.target.closest('.link') || !e.target.closest('.row')) return;
    openRow = rowById(e.target.closest('.row').dataset.id);
    $('mailTitle').textContent = 'Email to ' + openRow.company.name;
    $('mailTo').textContent = toLine(openRow) + ' Subject: ' + subjectFor(openRow);
    $('mailText').value = bodyFor(openRow);
    $('mailAddrField').hidden = !openRow.forgotten;
    $('mailAddr').value = openRow.forgotten ? (openRow.company.privacyEmail || '') : '';
    $('mailAddrHint').textContent = 'From your emails, so it may be out of date. Change it if you know a better address.';
    tagPreview();
    $('mail').showModal(); $('mailText').scrollTop = 0;
  });
  $('mailCancel').onclick = function () { $('mail').close(); };
  $('mailReset').onclick = function () { $('mailText').value = draftFor(openRow); };
  $('mailSave').onclick = function () {
    if (openRow.forgotten) {
      var a = DB.cleanHeader($('mailAddr').value).toLowerCase();
      if (a && (!DB.isEmail(a) || DBFind.isNoReply(a))) {
        $('mailAddrHint').textContent = DB.isEmail(a) ? 'That looks like a no-reply address. Use one a person reads.' : 'That doesn\u2019t look like an email address.';
        $('mailAddr').focus();
        return;
      }
      if (a !== openRow.company.privacyEmail) { openRow.company.privacyEmail = a; openRow.addressEdited = true; }
      var rowEl = document.querySelector('.row[data-id="' + openRow.id + '"]');
      if (rowEl) updateRow(rowEl);
    }
    var v = $('mailText').value;
    if (v === draftFor(openRow)) delete S.edits[editKey(openRow)]; else S.edits[editKey(openRow)] = v;
    $('mail').close();
  };

  /* ---------- Confirm ---------- */

  $('toConfirm').onclick = function () {
    if (S.queue) return; // already sent from this page
    if (!S.user.name) { $('rName').focus(); $('rNameHint').textContent = 'Add your name first, so the emails are signed.'; return; }
    var list = going();
    var names = function (fn) { return list.filter(fn).map(function (r) { return r.company.name; }).join(', '); };
    var strip = names(function (r) { return r.choice === 'strip' && r.company.privacyEmail; });
    var del = names(function (r) { return r.choice === 'delete' && r.company.privacyEmail; });
    var forms = names(function (r) { return !r.forgotten && !r.company.privacyEmail; });
    var needAddr = names(noAddress);
    var nEmail = list.filter(function (r) { return r.company.privacyEmail; }).length;
    var sum = clear($('confSum'));
    if (strip) sum.appendChild(el('li', null, el('strong', { text: 'Keep the account, delete the extras' }), el('span', { text: strip })));
    if (del) sum.appendChild(el('li', null, el('strong', { text: 'Delete everything they can' }), el('span', { text: del + ". This usually can't be undone, so save any receipts and use any credit first." })));
    if (forms) sum.appendChild(el('li', null, el('strong', { text: 'Web forms you fill in yourself' }), el('span', { text: forms })));
    if (needAddr) sum.appendChild(el('li', null, el('strong', { text: 'Not sent: no address yet' }), el('span', { text: needAddr + '. Add an address under Read the email to include them.' })));
    if (S.mode === 'gmail') renderShare($('confShare')); else clear($('confShare'));
    if (S.scanning) $('confErr').textContent = 'The scan is still running. Sending now stops it, so anything found later won\u2019t be included.';
    // A burst of requests from one mailbox, with bounces coming back, is what mail providers limit accounts for.
    S.overCap = S.mode === 'gmail' && !DEMO && nEmail > MAX_RUN ? nEmail : 0;
    $('tag').checked = S.tagOn;
    S.dryRun = S.mode === 'gmail' && !DEMO && !CFG.SENDING_ENABLED;
    $('confExtras').hidden = S.mode !== 'gmail';
    // The summary and check-ins confirm the address with a Google sign-in, so they're Gmail only for now.
    $('sumOnRow').hidden = $('checkinQ').hidden = MS();
    if (MS()) { S.sumOn = false; S.checkin = 'no'; }
    if (!S.scanning) $('confErr').textContent = '';
    if (S.overCap) $('confErr').textContent = 'That\u2019s ' + S.overCap + ' emails. We send up to ' + MAX_RUN + ' in one go, so your mailbox isn\u2019t flagged for sending too many at once. Go back and choose the ' + MAX_RUN + ' that matter most. You can come back for the rest.';
    paintWho();
    $('sumOn').checked = S.sumOn;
    document.querySelectorAll('input[name=checkin]').forEach(function (i) { i.checked = S.checkin === i.value; });
    $('checkinHint').textContent = "We'd keep your email address and the date until the 30-day email, then delete them." +
      (!window.DBService.configured() && !DEMO ? ' (Not set up in this test build, so nothing would be kept.)' : '');
    if (S.mode === 'manual') {
      $('confTitle').textContent = 'Get ' + plural(list.length, 'email', 'emails') + ' ready?';
      $('confNote').textContent = "Next you'll send each one from your own email app, or paste it into the company's form.";
      $('confSend').textContent = 'Get them ready';
    } else {
      $('confTitle').textContent = 'Send ' + plural(nEmail, 'email', 'emails') + ' from your ' + MAIL() + '?';
      $('confNote').textContent = DEMO ? 'This is the demo, so nothing is really sent.' :
        S.dryRun ? "Sending is switched off in this build. You'll see exactly what would have been sent, and nothing leaves your " + MAIL() + "." :
          CO() + ' will ask you to allow sending. Stickybeak sends one at a time from your address, then disconnects.';
      $('confSend').textContent = S.dryRun ? 'Show what would be sent' : 'Send ' + plural(nEmail, 'email', 'emails');
    }
    $('confSend').disabled = !!S.overCap;
    $('confirm').showModal();
  };
  $('tag').addEventListener('change', function () { S.tagOn = $('tag').checked; });
  $('confBack').onclick = function () { $('confirm').close(); };
  $('sumOn').addEventListener('change', function () { S.sumOn = $('sumOn').checked; paintWho(); });
  document.querySelectorAll('input[name=checkin]').forEach(function (i) { i.addEventListener('change', function () { S.checkin = i.value; $('confErr').textContent = ''; paintWho(); }); });

  // Does this send need our service (summary or check-ins), for real?
  function needsService() { return S.mode === 'gmail' && !DEMO && !S.dryRun && window.DBService.configured() && (S.sumOn || S.checkin === 'yes'); }
  // Confirm the address with Google's signed sign-in token now, before sending, so the summary can go later.
  function paintWho() {
    var show = needsService() && !(S.ticket && S.ticket.email === S.user.email && S.ticket.expires > Date.now() + 600000);
    $('confWho').hidden = !needsService();
    if (!needsService()) return;
    if (!show) { $('confWhoText').textContent = 'Confirmed with Google: we\u2019ll only email ' + S.ticket.email + '.'; clear($('confGsi')); return; }
    $('confWhoText').textContent = 'To email you, confirm your address with Google. We only send to ' + (S.user.email || 'your Gmail address') + '.';
    confirmEmail($('confGsi'), function (ok, msg) { if (msg) $('confErr').textContent = msg; paintWho(); });
  }
  function confirmEmail(container, cb) {
    clear(container);
    getIdToken(container, function (idToken) {
      container.textContent = 'Checking\u2026';
      window.DBService.ticket(idToken).then(function (t) {
        if (t.email !== S.user.email) { clear(container); return cb(false, 'That\u2019s a different Google account. Choose ' + S.user.email + ', the Gmail you connected.'); }
        S.ticket = t;
        cb(true);
      }, function (err) { clear(container); cb(false, 'We couldn\u2019t confirm your address: ' + ((err && err.message) || 'unknown error') + '.'); });
    });
  }

  $('confSend').onclick = function () {
    if (S.queue) return;
    if (S.overCap) return;
    if (S.mode === 'gmail' && needShareChoice($('confShare'))) {
      $('confErr').textContent = 'Please answer “Help make Stickybeak better?” first.';
      return;
    }
    if (S.mode === 'gmail' && !S.checkin) {
      $('confErr').textContent = 'Please choose Yes or No for the check-ins first.';
      document.querySelector('input[name=checkin]').focus();
      return;
    }
    if (needsService() && !(S.ticket && S.ticket.email === S.user.email)) {
      $('confErr').textContent = 'Confirm your address with Google first, or switch off the summary and choose No for check-ins.';
      return;
    }
    if (S.scanning && S.gmail) S.gmail.stop();
    $('confirm').close();
    startSend();
  };

  /* ---------- Send ---------- */

  var STATUS = {
    pending: ['Waiting', ''], sending: ['Sending', ''], sent: ['Sent', 'ok'],
    failed: ['Not sent', 'bad'], unknown: ['Not sure it went', 'bad']
  };

  function startSend() {
    var list = going();
    var emailRows = list.filter(function (r) { return r.company.privacyEmail && !S.sentKeys[r.id]; });
    var formRows = list.filter(function (r) { return !r.forgotten && !r.company.privacyEmail; });
    var box = clear($('slist'));
    $('sendErr').textContent = '';

    if (S.mode === 'manual') {
      $('sendTitle').textContent = 'Send your emails';
      $('sendLede').textContent = "Open each one in your email app, or copy it. Tick it off when it's sent. Nothing here is saved.";
      list.forEach(function (r) { box.appendChild(manualRow(r)); });
      $('toDone').textContent = 'Finish';
      $('retry').hidden = true;
      show('send');
      return;
    }

    var items = emailRows.map(function (r) {
      return { key: refFor(r), companyId: r.id, row: r, to: recipient(r), subject: subjectFor(r), body: finalBody(r), replyTo: replyTo() };
    });
    S.queue = new DB.SendQueue(items, sendOne);
    if (!LIMITED && !MS() && items.length) box.appendChild(el('p', { class: 'note', id: 'folderNote', text: S.dryRun ?
      'Sending is off, so we didn\u2019t touch your Gmail. When it\u2019s on, we first make a Gmail label called ' + FOLDER + ' and a filter that moves email sent to ' + DB.plusAddress(S.user.email) + ' into it, skipping your inbox.' :
      'First we set up your ' + FOLDER + ' folder in Gmail, so replies skip your inbox.' }));
    S.queue.items.forEach(function (e) { box.appendChild(sendRow(e)); });
    formRows.forEach(function (r) { box.appendChild(manualRow(r)); });
    $('sendTitle').textContent = S.dryRun ? 'What would be sent' : DEMO ? 'Sending (demo)' : 'Sending from your ' + MAIL();
    $('sendLede').textContent = S.dryRun ? 'Sending is switched off in this build. Each email below shows exactly what would have gone. Nothing was sent.' :
      'One at a time. Keep this page open until it finishes.';
    show('send');

    if (S.dryRun || DEMO || !items.length) { S.folder = S.dryRun ? { dry: true } : DEMO ? { demo: true } : null; runQueue(); }
    else withSendPermission(function () { setupFolder(items.map(function (e) { return e.key; }), runQueue); });
  }

  /*
   * Makes (or reuses) the DeleteBot label and two kinds of filter: one for mail sent to the +deletebot address
   * (our Reply-To), and one per batch of references, for companies that answer the From address instead.
   * If the label or the first filter fails, asks before sending. A reference filter failing doesn't stop sending.
   */
  function setupFolder(refs, then) {
    if (LIMITED || MS()) { S.folder = { limited: true }; return then(); }
    var plus = DB.plusAddress(S.user.email);
    var fileRefs = function (labelId) {
      var queries = DB.refFilterQueries(refs);
      return queries.reduce(function (p, q) {
        return p.then(function (n) { return S.gmail.ensureQueryFilter(q, labelId).then(function () { return n + 1; }); });
      }, Promise.resolve(0)).catch(function () { return -1; });
    };
    var note = function (made) {
      if (!$('folderNote')) return;
      $('folderNote').textContent = (made ? 'Set up' : 'Found') + ' your ' + FOLDER + ' folder. Replies will skip your inbox' +
        (S.folder.refsFiled === -1 ? ', if they go to ' + plus + '.' : ', including replies to your usual address that keep our reference in the subject.');
    };
    if (S.folder && S.folder.ok) {
      return fileRefs(S.folder.labelId).then(function (n) { if (n === -1) S.folder.refsFiled = -1; note(false); then(); });
    }
    var step = function (name) { return function (e) { if (e && !e.step) e.step = name; throw e; }; };
    S.gmail.ensureLabel(FOLDER).catch(step('label')).then(function (label) {
      return S.gmail.ensureFilter(plus, label.id).catch(step('filter')).then(function (filter) {
        S.folder = { ok: true, labelId: label.id, labelCreated: label.created, filterCreated: filter.created, plus: plus };
        return fileRefs(label.id).then(function (n) {
          S.folder.refsFiled = n;
          note(label.created || filter.created || n > 0);
          then();
        });
      });
    }).catch(function (err) {
      S.folder = { ok: false, error: err && err.message };
      var said = err && err.step ? ' (Gmail said, making the ' + err.step + ': ' + DB.cleanHeader(err.message + (err.detail ? '. ' + err.detail : '')) + ')' : '';
      $('folderAskText').textContent = (err && err.status === 403 ? 'Google didn\u2019t give Stickybeak permission to make the folder. ' : 'Something went wrong making the folder' + said + '. ') +
        'You can still send. Replies would go to your inbox instead.';
      folderThen = then;
      $('folderAsk').showModal();
    });
  }
  var folderThen = null;
  $('folderGo').onclick = function () { $('folderAsk').close(); var f = folderThen; folderThen = null; if (f) f(); };
  $('folderStop').onclick = function () {
    $('folderAsk').close(); folderThen = null;
    $('sendErr').textContent = 'Nothing was sent. Press Try again when you\u2019re ready, or Finish to stop.';
    setSendButtons(true);
  };

  function sendOne(it) {
    if (S.sentKeys[it.key]) return Promise.resolve(); // never twice
    if (S.dryRun) return new Promise(function (r) { setTimeout(r, reduced ? 0 : 120); });
    var raw = DB.rawForGmail(it.to, it.subject, it.body, { replyTo: it.replyTo });
    return S.gmail.send(raw).then(function (res) {
      return new Promise(function (r) { setTimeout(function () { r(res); }, 300); });
    });
  }

  // Asks Google for send permission. Must run straight from a button press.
  function withSendPermission(then) {
    if (DEMO || S.dryRun) return then();
    if (signing) return;
    if (MS()) {
      var id = beginSignIn(11 * 60000);
      window.MsLogin.signIn({ clientId: CFG.MICROSOFT_CLIENT_ID, scopes: MS_SEND, loginHint: S.user.email }).then(function (t) {
        if (!finishSignIn(id) || !MS()) return;
        if (!window.MsLogin.hasScope(t.scope, 'Mail.Send')) {
          $('sendErr').textContent = "You didn't allow sending, so nothing was sent. Press Try again to allow it, or Finish to stop.";
          setSendButtons(true);
          return;
        }
        takeToken('microsoft', t.accessToken, t.expiresIn);
        setConn();
        then();
      }, function (err) {
        if (!finishSignIn(id) || (err && err.type === 'busy')) return;
        $('sendErr').textContent = msError(err, 'send'); setSendButtons(true);
      });
      return;
    }
    if (!(window.google && google.accounts && google.accounts.oauth2)) { $('sendErr').textContent = "Google's sign-in isn't loaded. Check your connection and try again."; setSendButtons(); return; }
    onSendGranted = then;
    if (!sendClient) {
      sendClient = google.accounts.oauth2.initTokenClient({
        client_id: CFG.GOOGLE_CLIENT_ID, scope: LIMITED ? SEND_SCOPE : [SEND_SCOPE, LABELS_SCOPE, SETTINGS_SCOPE].join(' '), include_granted_scopes: true,
        hint: S.user.email || undefined,
        callback: function (resp) {
          if (!finishSignIn(gSendId) || MS()) { dropToken('google', resp.access_token); return; }
          if (resp.error || !google.accounts.oauth2.hasGrantedAllScopes(resp, SEND_SCOPE)) {
            if (resp.access_token) takeToken('google', resp.access_token, resp.expires_in);
            $('sendErr').textContent = "You didn't allow sending, so nothing was sent. Press Try again to allow it, or Finish to stop.";
            setSendButtons(true);
            return;
          }
          takeToken('google', resp.access_token, resp.expires_in);
          setConn();
          var fn = onSendGranted; onSendGranted = null;
          if (fn) fn();
        },
        error_callback: tokenError('send')
      });
    }
    gSendId = beginSignIn(3 * 60000);
    sendClient.requestAccessToken();
  }

  function runQueue() {
    $('sendErr').textContent = '';
    setSendButtons();
    S.queue.run(function (e) {
      if (e.status === 'sent' || e.status === 'unknown') S.sentKeys[e.key] = true;
      paintSendRow(e);
      setSendButtons();
    }).then(function () {
      var c = S.queue.counts();
      setSendButtons();
      if (!c.failed) revokeAfterSend();
      else $('sendErr').textContent = plural(c.failed, 'email was', 'emails were') + " not sent. You can try those again. Emails that went, or might have, won't be sent twice.";
    });
  }

  function setSendButtons(permissionFailed) {
    var running = S.queue && S.queue.running;
    var c = S.queue ? S.queue.counts() : { failed: 0 };
    $('retry').hidden = !(c.failed || permissionFailed);
    $('retry').disabled = !!running || !!signing;
    $('retry').textContent = permissionFailed && !c.failed ? 'Try again' : 'Try the failed ones again';
    $('toDone').disabled = !!running;
  }
  $('retry').onclick = function () {
    if (!S.queue || S.queue.running) return;
    var needToken = !S.dryRun && !DEMO;
    var refs = S.queue.items.map(function (e) { return e.key; });
    if (needToken) withSendPermission(function () { setupFolder(refs, runQueue); }); else runQueue();
  };

  function sendRow(e) {
    var r = e.item.row;
    return el('article', { class: 'row', 'data-key': e.key, 'data-company': r.id },
      el('div', null, el('h3', { text: r.company.name }), el('p', { class: 'meta', text: 'To ' + e.item.to })),
      el('span', { class: 'status', role: 'status' }),
      el('details', { class: 'preview' }, el('summary', { text: S.dryRun ? 'Read what would have been sent' : 'Read the email' }),
        el('pre', { text: previewText(e.item) })),
      el('p', { class: 'meta err' }));
  }
  function previewText(it) {
    return 'To: ' + it.to + (it.replyTo && it.replyTo.length ? '\nReply-To: ' + it.replyTo.join(', ') : '') + '\nSubject: ' + it.subject + '\n\n' + it.body;
  }
  function paintSendRow(e) {
    var row = document.querySelector('#slist [data-key="' + e.key + '"]');
    if (!row) return;
    var st = STATUS[e.status];
    var label = S.dryRun && e.status === 'sent' ? 'Would be sent' : st[0];
    row.querySelector('.status').textContent = label;
    row.querySelector('.status').className = 'status ' + st[1];
    row.querySelector('.err').textContent = e.status === 'unknown' ? e.error + " We won't send it again." : e.status === 'failed' ? e.error : '';
  }

  function manualRow(r) {
    var c = r.company, subject = subjectFor(r), body = finalBody(r), idn = 'done-' + r.id;
    var acts = el('div', { class: 'btnrow' });
    if (c.privacyEmail) {
      var via = S.mode === 'manual' && DB.PROVIDERS[S.sendVia] ? S.sendVia : 'app';
      var href = DB.composeHref(via, c.privacyEmail, subject, body);
      // Webmail opens in a new tab; the email app link stays a plain mailto.
      acts.appendChild(el('a', via === 'app' ? { class: 'btn sm', href: href, text: DB.PROVIDERS.app.open } :
        { class: 'btn sm', href: href, target: '_blank', rel: 'noreferrer', text: DB.PROVIDERS[via].open }));
      // Webmail compose links aren't documented and have dropped the address or text before, so offer the email app too.
      if (via !== 'app') acts.appendChild(el('a', { class: 'applink', href: DB.composeHref('app', c.privacyEmail, subject, body), text: 'Or open in email app' }));
      acts.appendChild(copyBtn('Copy address', c.privacyEmail));
      acts.appendChild(copyBtn('Copy subject', subject));
    } else {
      acts.appendChild(el('a', { class: 'btn sm', href: c.requestFormUrl, target: '_blank', rel: 'noreferrer', text: 'Open their web form' }));
    }
    acts.appendChild(copyBtn('Copy text', body));
    var why = c.privacyEmail ? 'To ' + c.privacyEmail : 'Web form. Paste the text in. Leave out anything the form doesn’t need.';
    return el('article', { class: 'row' },
      el('div', null, el('h3', { text: c.name }), el('p', { class: 'meta', text: why })),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', id: idn, checked: !!S.manualDone[r.id], onchange: function (e) { S.manualDone[r.id] = e.target.checked; } }), el('span', { text: "I've sent it" })),
      acts,
      el('details', { class: 'preview' }, el('summary', { text: 'Read the email' }), el('pre', { text: (c.privacyEmail ? 'To: ' + c.privacyEmail + '\n' : '') + 'Subject: ' + subject + '\n\n' + body })));
  }

  function copyBtn(label, text) {
    var b = el('button', { class: 'btn alt sm', type: 'button', text: label });
    b.addEventListener('click', function () {
      copyText(text).then(function (ok) {
        b.textContent = ok ? 'Copied' : "Couldn't copy";
        setTimeout(function () { b.textContent = label; }, 2000);
      });
    });
    return b;
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, fallback);
    }
    return Promise.resolve(fallback());
    function fallback() {
      var t = el('textarea', { readOnly: true });
      t.value = text; t.className = 'vh';
      document.body.appendChild(t); t.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      t.remove();
      return ok;
    }
  }

  // Order: send the requests, remove our Gmail access, then send the summary.
  function revokeAfterSend() {
    if (S.mode !== 'gmail') return;
    revoke(function () { if (!$('done').hidden) paintRevoke(); afterAccessRemoved(); });
  }
  function afterAccessRemoved() {
    if (S.mode !== 'gmail' || S.summaryCtx) return;
    S.summaryCtx = { box: $('summaryBox'), payload: summaryPayload('first'), summary: S.sumOn, checkins: S.checkin === 'yes' };
    deliverSummary(S.summaryCtx);
  }

  $('toDone').onclick = function () {
    if (S.queue && S.queue.running) return;
    if (S.mode === 'gmail' && (S.token || (DEMO && S.revoked == null))) revoke(function () { paintRevoke(); afterAccessRemoved(); });
    else afterAccessRemoved();
    renderDone();
    show('done');
  };

  /* ---------- Done ---------- */

  var REPLIES = [
    ['They ask you to confirm who you are',
      "Thanks for your reply. I'm writing from the same email address you have on file for me, which should show it's me. I'd rather not send copies of ID, as that would mean you hold more of my personal information, not less.\n\nIf you need something else, please tell me the least you need, why you need it, and how you'll delete it once you've checked."],
    ['They ask you to use their web form',
      "Thanks. I've made my request by email from the address you have on file. Could you please handle it from this email?\n\nIf you can't, please tell me why, and send me the link to the right form."],
    ["They say they can't delete it",
      "Thanks for letting me know. So I understand, please tell me:\n- what personal information you're keeping\n- the law or reason that means you have to keep it\n- when you'll delete it\n- whether you've deleted everything else and stopped marketing to me"],
    ['No reply after 30 days',
      "I emailed you on [date] asking you to delete personal information you no longer need, and I haven't had a reply.\n\nPlease reply within 14 days. If I don't hear back, I may complain to the Office of the Australian Information Commissioner (OAIC)."]
  ];

  function renderDone() {
    var n;
    var demoOrDry = DEMO || S.dryRun;
    if (S.mode === 'manual') n = going().filter(function (r) { return S.manualDone[r.id]; }).length;
    else n = (S.queue ? S.queue.counts().sent : 0) + going().filter(function (r) { return !r.company.privacyEmail && S.manualDone[r.id]; }).length;

    if (S.dryRun) {
      $('doneTitle').textContent = plural(S.queue ? S.queue.items.length : 0, 'email', 'emails') + ' ready, none sent';
      $('doneLede').textContent = 'Sending is switched off in this build, so nothing was sent. Every email that would have gone is listed below.';
    } else if (DEMO) {
      $('doneTitle').textContent = plural(n, 'company', 'companies') + ' asked';
      $('doneLede').textContent = 'This is the end of the demo, so no emails were sent.';
    } else if (S.mode === 'manual') {
      $('doneTitle').textContent = n ? plural(n, 'company', 'companies') + ' asked' : 'Your emails are ready';
      $('doneLede').textContent = n ? 'Replies will come to your email.' : "You haven't ticked any as sent. Go back and send them, or start again.";
    } else {
      $('doneTitle').textContent = plural(n, 'company', 'companies') + ' asked';
      $('doneLede').textContent = 'Replies will come to your ' + MAIL() + '. Check your ' + SENT_BOX() + ' folder to see what went.';
    }

    // What was (or would have been) sent, for the record on this page only.
    var list = clear($('sentList'));
    if (S.queue && S.queue.items.length) {
      $('sentDetails').hidden = false;
      $('sentDetails').open = !!S.dryRun;
      $('sentSummary').textContent = S.dryRun ? 'Every email that would have been sent' : 'The emails';
      S.queue.items.forEach(function (e) {
        list.appendChild(el('div', null, el('h3', { text: e.item.row.company.name + ': ' + (S.dryRun ? 'not sent (sending is off)' : STATUS[e.status][0]) }),
          el('pre', { text: previewText(e.item) })));
      });
    } else $('sentDetails').hidden = true;

    var rep = clear($('replies'));
    var sign = '\n\nThanks,\n' + (S.user.name || '[Your name]');
    REPLIES.forEach(function (x) {
      var text = 'Hi [Company] privacy team,\n\n' + x[1] + sign;
      rep.appendChild(el('details', null, el('summary', { text: x[0] }), el('pre', { text: text }), copyBtn('Copy reply', text)));
    });

    paintFolder();
    if (S.summaryCtx) paintSummaryBox(S.summaryCtx); else { $('summaryBox').hidden = false; clear($('summaryBox')).append(el('p', { text: 'Removing our ' + MAIL() + ' access first\u2026' })); }
    paintFinish();
    var hasFolder = S.mode === 'gmail' && S.folder && (S.folder.ok || S.folder.dry || S.folder.demo);
    // No DeleteBot folder for Outlook, the picker or limited Gmail: replies land in the inbox.
    $('watchHead').textContent = hasFolder ? 'Watch your DeleteBot folder' : 'Watch your inbox';
    $('watchText').textContent = hasFolder ?
      'Replies skip your inbox. Check your DeleteBot folder, because some companies set a deadline to confirm. Allow about 30 days, then come back and press Check my replies.' :
      'Replies come straight to you. Allow about 30 days.' + (S.mode === 'gmail' && !LIMITED && !MS() ? ' Then come back and press Check my replies.' : '');

    var share = $('shareText');
    clear(share);
    share.append('I just asked ', el('b', { text: String(n) }), ' ' + (n === 1 ? 'company' : 'companies') + ' to delete my data.');
    $('share').parentNode.hidden = !(n > 0) || !!S.dryRun;
    $('copied').textContent = '';
    paintRevoke(demoOrDry);
  }

  function paintFolder() {
    var box = clear($('folderBox'));
    var f = S.folder;
    box.hidden = !(S.mode === 'gmail' && f && !f.limited);
    if (box.hidden) return;
    var plus = DB.plusAddress(S.user.email);
    if (f.dry) { box.append(el('p', { text: 'Sending was off, so no folder or filter was made in your Gmail.' })); return; }
    if (f.demo) { box.append(el('p', { text: 'In the real thing, replies would go to a DeleteBot folder in your Gmail and skip your inbox.' })); return; }
    if (!f.ok) { box.append(el('p', { text: 'We couldn\u2019t make your DeleteBot folder, so replies will come to your inbox.' })); return; }
    box.append(el('p', null, el('strong', { text: 'Replies skip your inbox. ' }), 'Check your DeleteBot folder, because some companies set a deadline to confirm.'),
      el('p', { text: (f.refsFiled > 0 ? 'Replies to your usual address go there too, if they keep the reference (like DB-7K2Q9) in the subject. ' : '') +
        'The filters keep working after we remove our access. To remove them: in Gmail, open Settings, then See all settings, then Filters and blocked addresses, and delete the filter for ' + plus +
        (f.refsFiled > 0 ? ' and the ones for your DB- references.' : '.') }));
  }

  /*
   * What goes to our service for the summary: company IDs from our list, or a plain name for other
   * businesses, plus the reference, ask, date and status. Never addresses, member numbers or email text.
   */
  function summaryPayload(kind) {
    var today = new Date().toISOString().slice(0, 10);
    var items = S.queue ? S.queue.items.map(function (e) {
      var r = e.item.row;
      var o = { ref: e.key, ask: r.choice === 'strip' ? 'strip' : 'delete', date: today,
        status: e.status === 'sent' ? 'sent' : e.status === 'failed' || e.status === 'pending' ? 'failed' : 'unsure' };
      if (r.forgotten) o.name = DBSummary.cleanName(r.company.name); else o.companyId = r.id;
      return o;
    }) : [];
    var finish = going().filter(function (r) { return !r.forgotten && !r.company.privacyEmail && r.company.requestFormUrl; })
      .map(function (r) { return { companyId: r.id, ask: r.choice === 'strip' ? 'strip' : 'delete' }; });
    return { kind: kind, firstName: DBSummary.cleanName(S.user.name).split(' ')[0], items: items, finish: finish,
      folder: !!(S.folder && S.folder.ok), accessRemoved: S.revoked === true, checkins: S.checkin === 'yes' };
  }

  // ctx: { box, payload, summary, checkins }. Sends once, then paints. Keeps the payload if it needs a retry.
  function deliverSummary(ctx) {
    ctx.payload.accessRemoved = S.revoked === true || (DEMO && S.revoked !== false);
    if (!ctx.summary && !ctx.checkins) { ctx.status = 'off'; return paintSummaryBox(ctx); }
    if (DEMO || S.dryRun || !window.DBService.configured()) { ctx.status = 'preview'; return paintSummaryBox(ctx); }
    if (!S.ticket || S.ticket.expires < Date.now()) { ctx.status = 'needTicket'; return paintSummaryBox(ctx); }
    ctx.status = 'sending'; paintSummaryBox(ctx);
    window.DBService.summary(S.ticket.ticket, ctx.payload, { summary: ctx.summary, checkins: ctx.checkins }).then(function () {
      ctx.status = 'sent'; paintSummaryBox(ctx);
    }, function (err) {
      ctx.status = err && err.status === 401 ? 'needTicket' : 'failed';
      ctx.error = err && err.status === 429 ? 'You\u2019ve asked for a few summaries already today. Try again tomorrow.' : (err && err.message) || 'unknown error';
      paintSummaryBox(ctx);
    });
  }

  function paintSummaryBox(ctx) {
    var box = clear(ctx.box);
    box.hidden = ctx.status === 'off';
    if (box.hidden) return;
    var built = DBSummary.fromPayload(ctx.payload, S.companies, siteUrl());
    var preview = el('details', null, el('summary', { text: 'What the summary says' }), el('pre', { text: 'Subject: ' + built.subject + '\n\n' + built.text }));
    var what = [ctx.summary ? 'email you a summary' : '', ctx.checkins ? 'check in after 7 and 30 days' : ''].filter(Boolean).join(' and ');
    if (ctx.status === 'preview') {
      box.append(el('p', { text: DEMO ? 'In the real thing, we\u2019d ' + what + '.' : S.dryRun ? 'Sending was off, so we didn\u2019t ' + what + '.' :
        'Our summary service isn\u2019t set up in this build yet, so we can\u2019t ' + what + '.' }), ctx.summary ? preview : '');
    } else if (ctx.status === 'sending') box.append(el('p', { text: 'Sending your summary\u2026' }));
    else if (ctx.status === 'sent') {
      box.append(el('p', { text: (ctx.summary ? 'We\u2019ve emailed your summary to ' + S.ticket.email + '. Save it: Stickybeak uses it to find your requests next time.' : '') +
        (ctx.checkins ? ' We\u2019ll check in after 7 and 30 days.' : '') }), ctx.summary ? preview : '');
    } else if (ctx.status === 'needTicket') {
      var gsi = el('div', { class: 'gbtn' });
      box.append(el('p', { text: 'Your Google confirmation ran out. Confirm your address again and we\u2019ll ' + what + '. Nothing is lost.' }), gsi);
      confirmEmail(gsi, function (ok, msg) { if (ok) deliverSummary(ctx); else if (msg) box.append(el('p', { class: 'err', text: msg })); });
    } else if (ctx.status === 'failed') {
      box.append(el('p', { class: 'err', text: 'We couldn\u2019t send your summary: ' + ctx.error }),
        el('button', { class: 'btn alt sm', text: 'Try again', onclick: function () { deliverSummary(ctx); } }), ctx.summary ? preview : '');
    }
  }
  function siteUrl() { return location.origin + location.pathname; }

  // Companies that only take forms (and any quicker routes we've checked), shown even if the summary is off.
  function paintFinish() {
    var box = clear($('finishBox'));
    var forms = S.mode === 'gmail' ? going().filter(function (r) { return !r.forgotten && !r.company.privacyEmail && r.company.requestFormUrl; }) : [];
    var tips = S.queue ? S.queue.items.filter(function (e) { return e.status === 'sent' && !e.item.row.forgotten && DBSummary.routeOf(e.item.row.company); }) : [];
    box.hidden = !forms.length && !tips.length;
    if (box.hidden) return;
    if (forms.length) {
      box.append(el('h2', { text: forms.length === 1 ? 'Finish this one yourself' : 'Finish these yourself' }));
      forms.forEach(function (r) {
        var paste = DBSummary.PASTE[r.choice === 'strip' ? 'strip' : 'delete'];
        box.append(el('div', { class: 'fin' }, el('p', null, el('strong', { text: r.company.name }), ' only takes requests through a form. ',
          el('a', { href: r.company.requestFormUrl, target: '_blank', rel: 'noreferrer', text: 'Open form' })),
          el('p', { class: 'note', text: 'Paste this: \u201c' + paste + '\u201d' }), copyBtn('Copy text', paste)));
      });
    }
    if (tips.length) {
      box.append(el('h2', { text: 'Quicker ways' }));
      tips.forEach(function (e) {
        var c = e.item.row.company, t = DBSummary.routeOf(c);
        box.append(el('div', { class: 'fin' }, el('p', null, 'We\u2019ve emailed them for you. ' + DBSummary.tipText({ name: c.name, tip: t }) + ': ',
          el('a', { href: t.url, target: '_blank', rel: 'noreferrer', text: t.kind === 'account' ? 'Open page' : 'Open form' }), t.signIn ? ' ' + DBSummary.SIGN_IN : ''),
          t.paste ? el('p', { class: 'note', text: 'Paste this: \u201c' + t.paste + '\u201d' }) : null));
      });
    }
  }

  // Google's "Sign in with Google" button gives a signed token with the person's email address.
  function getIdToken(container, cb) {
    loadGis().then(function () {
      google.accounts.id.initialize({ client_id: CFG.GOOGLE_CLIENT_ID, auto_select: false, login_hint: S.user.email || undefined,
        callback: function (resp) { if (resp && resp.credential) cb(resp.credential); } });
      google.accounts.id.renderButton(container, { type: 'standard', text: 'continue_with', theme: 'outline', size: 'large' });
    }, function () { container.textContent = 'Google\u2019s sign-in didn\u2019t load.'; });
  }

  function paintRevoke() {
    var box = $('revokeBox');
    clear(box); box.className = 'revoke';
    if (S.mode !== 'gmail') { box.hidden = true; return; }
    box.hidden = false;
    if (DEMO) { box.textContent = 'In the real thing, your Gmail access would end here.'; return; }
    if (S.token) { box.textContent = 'Disconnecting ' + MAIL() + '…'; return; }
    if (MS()) {
      box.className = 'revoke bad';
      box.append(el('strong', { text: 'We deleted our Outlook access key from this page. ' }),
        'Microsoft doesn\u2019t let apps cancel access early, so the key keeps working for up to 90 minutes, though nothing here uses it. To remove Stickybeak now, go to ',
        el('a', { href: window.MsLogin.PERMISSIONS_PERSONAL, target: '_blank', rel: 'noreferrer', text: 'your Microsoft account\u2019s app permissions' }),
        ' (Outlook.com and Hotmail) or ',
        el('a', { href: window.MsLogin.PERMISSIONS_WORK, target: '_blank', rel: 'noreferrer', text: 'My Apps' }), ' (work or school).');
      return;
    }
    if (S.revoked) { box.append(el('strong', { text: 'Gmail access is gone. ' }), 'Stickybeak can no longer read or send your email.' + (S.revokeChecked ? ' We checked: the old access no longer works.' : '')); return; }
    box.className = 'revoke bad';
    box.append(el('strong', { text: "We couldn't confirm Gmail access was removed. " }),
      'Our access runs out on its own within an hour, but to be sure, remove Stickybeak in your ',
      el('a', { href: 'https://myaccount.google.com/permissions', target: '_blank', rel: 'noreferrer', text: 'Google account permissions' }), '.');
  }

  $('copy').onclick = function () {
    var text = $('shareText').textContent + ' Find out who has yours: Stickybeak';
    copyText(text).then(function (ok) { $('copied').textContent = ok ? 'Copied' : "Couldn't copy. Select the text above instead."; });
  };

  // Wipe: revoke if needed, then reload so nothing from this session stays in memory.
  function wipe() {
    function go() { location.replace(location.pathname + (DEMO ? '?demo' : '')); }
    if (S.token) revoke(go); else go();
  }
  $('again').onclick = wipe;

  // Shared with js/visit2.js (the second visit).
  window.DBApp = {
    CFG: CFG, DEMO: DEMO, LIMITED: LIMITED, READ_SCOPE: READ_SCOPE, SEND_SCOPE: SEND_SCOPE,
    state: function () { return S; }, fresh: function () { var keep = S.token, exp = S.tokenExpires; fresh(); S.token = keep; S.tokenExpires = exp; return S; },
    $: $, el: el, clear: clear, show: show, headMore: headMore, problem: problem, flash: flash, setBar: setBar, copyBtn: copyBtn, copyText: copyText,
    revoke: revoke, setConn: setConn, wipe: wipe, dataReady: dataReady, loadGis: loadGis, tokenError: tokenError,
    needShareChoice: needShareChoice, shareAddress: shareAddress, review: function () { return REVIEW; }, contactable: contactable,
    renderShare: renderShare, resetShare: resetShare, confirmEmail: confirmEmail, deliverSummary: deliverSummary, getIdToken: getIdToken,
    formatDate: formatDate, newClient: newClient, loadBreaches: loadBreaches
  };
})();
