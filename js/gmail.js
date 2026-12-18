/*
 * Gmail API client for DeleteBot. Runs in the browser only.
 * The access token is passed in from memory and never stored.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GmailClient = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var API = 'https://gmail.googleapis.com/gmail/v1/users/me/';
  var HEADERS = ['From', 'To', 'Subject', 'Date', 'List-Unsubscribe'];

  function GmailError(message, code, status) {
    var e = new Error(message);
    e.code = code; e.status = status;
    return e;
  }

  function wait(ms, signal) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', function () { clearTimeout(t); reject(GmailError('Stopped', 'stopped')); }, { once: true });
    });
  }

  /*
   * opts.getToken(): returns the current access token (from memory)
   * opts.fetch: fetch function (tests pass a fake)
   */
  function GmailClient(opts) {
    this.getToken = opts.getToken;
    this.fetch = opts.fetch || (typeof fetch !== 'undefined' ? fetch.bind(root()) : null);
    this.concurrency = opts.concurrency || 8;
    this.retries = opts.retries == null ? 8 : opts.retries;
    // Gmail allows about 250 quota units per user per second; reading one email costs 5.
    // Stay under that across all parallel requests, and slow down further if Gmail complains.
    this.rate = opts.rate || 35;          // requests per second, shared by all workers
    this.maxRate = this.rate;
    this.minRate = Math.min(this.rate, 3);
    this.nextSlot = 0;
    this.pausedUntil = 0;
    this.lastReason = '';
    this.backoff = opts.backoff == null ? 600 : opts.backoff;
    this.headersOnly = !!opts.headersOnly;
    this.controller = null;
    // Counts only, for the scan details panel. Never names or addresses.
    this.stats = { searches: 0, reads: 0, other: 0, slowdowns: 0, reasons: {}, slowestRate: this.rate, pausedMs: 0, penalties: 0, message: '' };
    this.okStreak = 0;
  }
  function root() { return typeof self !== 'undefined' ? self : globalThis; }

  GmailClient.prototype.stop = function () { if (this.controller) this.controller.abort(); };

  // Waits for the next free slot so all requests together stay under this.rate.
  GmailClient.prototype.take = async function (signal) {
    var now = Date.now();
    var start = Math.max(now, this.nextSlot, this.pausedUntil);
    this.nextSlot = start + 1000 / this.rate;
    if (start > now) await wait(start - now, signal);
  };

  // Gmail said slow down: pause, halve the speed, and remember a ceiling just under the speed that failed.
  // Several requests are in flight at once, so a burst of complaints within a second counts as one.
  // retryAt: the time Gmail's message said to wait until ("Retry after ..."), if it gave one.
  GmailClient.prototype.slowDown = function (res, attempt, retryAt) {
    this.okStreak = 0;
    var now = Date.now();
    if (now - (this.lastSlowDown || 0) > 1000) {
      this.lastSlowDown = now;
      this.rate = Math.max(this.minRate, this.rate / 2);
      this.stats.slowestRate = Math.min(this.stats.slowestRate, this.rate);
    }
    var after = 0;
    try { after = parseFloat(res.headers && res.headers.get && res.headers.get('Retry-After')) || 0; } catch (e) { after = 0; }
    var pause = retryAt && retryAt > now ? Math.min(120000, retryAt - now + 250) :
      after ? after * 1000 : Math.min(30000, this.backoff * Math.pow(2, attempt)) + Math.random() * 250;
    if (retryAt && retryAt > now) this.stats.penalties = (this.stats.penalties || 0) + 1;
    var until = now + pause;
    // Count only the time the pause adds, so overlapping pauses aren't counted twice.
    if (until > this.pausedUntil) { this.stats.pausedMs += until - Math.max(now, this.pausedUntil); this.pausedUntil = until; }
  };

  // Every 10 requests in a row that Gmail accepts, speed back up a little, up to the limit we set.
  GmailClient.prototype.noteOk = function () {
    if (this.rate >= this.maxRate) { this.okStreak = 0; return; }
    if (++this.okStreak >= 10) { this.okStreak = 0; this.rate = Math.min(this.maxRate, this.rate + 3); }
  };

  // GET or POST with retry on rate limits and server errors.
  GmailClient.prototype.call = async function (path, init, signal) {
    for (var attempt = 0; ; attempt++) {
      if (signal && signal.aborted) throw GmailError('Stopped', 'stopped');
      var res;
      await this.take(signal);
      if (attempt === 0) { if (/^messages\?/.test(path)) this.stats.searches++; else if (/^messages\/[^/?]+\?/.test(path)) this.stats.reads++; else this.stats.other++; }
      try {
        res = await this.fetch(API + path, Object.assign({}, init, {
          headers: Object.assign({ Authorization: 'Bearer ' + this.getToken() }, init && init.headers),
          signal: signal, cache: 'no-store', referrerPolicy: 'no-referrer'
        }));
      } catch (err) {
        if (signal && signal.aborted) throw GmailError('Stopped', 'stopped');
        if (attempt < this.retries) { await wait(this.backoff * Math.pow(2, attempt), signal); continue; }
        throw GmailError('Network problem', 'network');
      }
      if (res.ok) { this.noteOk(); return res.status === 204 ? null : res.json(); }
      var reason = '', message = '', retryAt = 0;
      try {
        var body = await res.json();
        reason = (body.error && (body.error.errors || [])[0] || {}).reason || (body.error && body.error.status) || '';
        message = String((body.error && body.error.message) || '');
        // Same code, different cause: too many at once, or too many a second.
        if (/concurrent/i.test(message)) reason += ' (too many at once)';
        var m = /retry after (\d{4}-\d\d-\d\dT[\d:.]+Z)/i.exec(message);
        if (m) retryAt = Date.parse(m[1]) || 0;
      } catch (e) { /* not JSON */ }
      var rateLimited = res.status === 429 || (res.status === 403 && /rateLimit|quota/i.test(reason));
      this.lastReason = res.status + (reason ? ' ' + reason : '');
      if (rateLimited && attempt < this.retries) {
        this.stats.slowdowns++;
        this.stats.reasons[this.lastReason] = (this.stats.reasons[this.lastReason] || 0) + 1;
        // Gmail's own wording, for the scan details. Dates and anything like an address are removed.
        if (!this.stats.message) this.stats.message = message.replace(/\S+@\S+/g, '[address]').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '[time]').slice(0, 140);
        this.slowDown(res, attempt, retryAt);
        continue;
      }
      if (res.status >= 500 && attempt < this.retries) {
        await wait(Math.min(30000, this.backoff * Math.pow(2, attempt)) + Math.random() * 250, signal);
        continue;
      }
      if (res.status === 401) throw GmailError('Gmail access has ended', 'auth', 401);
      if (res.status === 403 && /insufficient|scope|PERMISSION/i.test(reason)) throw GmailError('Permission not given', 'scope', 403);
      if (rateLimited) throw GmailError('Gmail is busy (' + this.lastReason + ')', 'rate', res.status);
      var ge = GmailError('Gmail error ' + this.lastReason, 'http', res.status);
      // Gmail's own words, for showing on screen. Addresses and times are removed.
      ge.detail = message.replace(/\S+@\S+/g, '[address]').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '[time]').slice(0, 160);
      throw ge;
    }
  };

  GmailClient.prototype.profile = function () {
    return this.call('profile?fields=emailAddress,messagesTotal', { method: 'GET' });
  };

  /*
   * Lists the newest `max` messages (not sent, chats or drafts), then reads headers only.
   * onProgress({ listed, read }) is called as it goes; onRecord(message) for each message read.
   */
  GmailClient.prototype.scanHeaders = async function (max, onProgress, onRecord) {
    var self = this;
    this.controller = new AbortController();
    var signal = this.controller.signal;
    var ids = [], pageToken = '';
    do {
      // The metadata permission doesn't allow search queries, so headers-only lists everything.
      var q = 'messages?maxResults=500' + (this.headersOnly ? '' : '&q=' + encodeURIComponent('-in:sent -in:chats -in:drafts')) +
        '&fields=messages/id,nextPageToken' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
      var page = await this.call(q, { method: 'GET' }, signal);
      (page.messages || []).forEach(function (m) { if (ids.length < max) ids.push(m.id); });
      pageToken = page.nextPageToken || '';
      if (onProgress) onProgress({ listed: ids.length, read: 0 });
    } while (pageToken && ids.length < max);

    var out = new Array(ids.length), next = 0, read = 0;
    var qs = 'format=metadata&' + HEADERS.map(function (h) { return 'metadataHeaders=' + encodeURIComponent(h); }).join('&') +
      '&fields=id,internalDate,payload/headers';
    async function worker() {
      while (next < ids.length) {
        var i = next++;
        var m = await self.call('messages/' + encodeURIComponent(ids[i]) + '?' + qs, { method: 'GET' }, signal);
        out[i] = toHeaderRecord(m);
        if (onRecord) onRecord(out[i]);
        read++;
        if (onProgress && (read % 25 === 0 || read === ids.length)) onProgress({ listed: ids.length, read: read });
      }
    }
    var workers = [];
    for (var w = 0; w < Math.min(this.concurrency, ids.length); w++) workers.push(worker());
    await Promise.all(workers);
    return out.filter(Boolean);
  };

  /* ---------- Searches (need gmail.readonly; the metadata permission can't search) ---------- */

  // Returns { ids: [{ id, threadId }], estimate }
  GmailClient.prototype.search = async function (q, max, signal) {
    if (this.headersOnly) throw GmailError('Search needs full read access', 'limited');
    var out = [], pageToken = '', estimate = 0;
    do {
      var page = await this.call('messages?maxResults=' + Math.min(500, max) + '&q=' + encodeURIComponent(q) +
        '&fields=messages(id,threadId),nextPageToken,resultSizeEstimate' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''),
        { method: 'GET' }, signal);
      if (!estimate) estimate = page.resultSizeEstimate || 0;
      (page.messages || []).forEach(function (m) { if (out.length < max) out.push(m); });
      pageToken = page.nextPageToken || '';
    } while (pageToken && out.length < max);
    return { ids: out, estimate: Math.max(estimate, out.length) };
  };

  /* ---------- By-sender scan ---------- */

  var META_HEADERS = ['From', 'To', 'Cc', 'Reply-To', 'Subject', 'Date', 'List-Unsubscribe'];

  function filenames(part, out) {
    if (!part) return out;
    if (part.filename) out.push(String(part.filename));
    (part.parts || []).forEach(function (p) { filenames(p, out); });
    return out;
  }

  // Headers of one email, whether we sent it, and attachment file names (never the files).
  GmailClient.prototype.meta = async function (id, withParts, signal) {
    var qs = withParts && !this.headersOnly ?
      'format=full&fields=id,threadId,internalDate,labelIds,payload(headers,filename,parts(filename,parts(filename,parts(filename))))' :
      'format=metadata&' + META_HEADERS.map(function (h) { return 'metadataHeaders=' + encodeURIComponent(h); }).join('&') + '&fields=id,threadId,internalDate,labelIds,payload/headers';
    var m = await this.call('messages/' + encodeURIComponent(id) + '?' + qs, { method: 'GET' }, signal);
    var h = (m.payload && m.payload.headers) || [];
    return {
      id: m.id, threadId: m.threadId, date: +m.internalDate || Date.parse(header(h, 'Date')) || 0,
      from: header(h, 'From'), to: header(h, 'To'), cc: header(h, 'Cc'), replyTo: header(h, 'Reply-To'),
      subject: header(h, 'Subject'), listUnsubscribe: !!header(h, 'List-Unsubscribe'),
      sent: (m.labelIds || []).indexOf('SENT') !== -1,
      attachments: withParts ? filenames(m.payload, []).filter(function (n) { return n; }) : []
    };
  };

  /*
   * Accounts for every email in the mailbox (inbox, archive and Sent) without reading each one:
   *  1. list every message ID (cheap, 500 a request)
   *  2. read the headers of one email not yet accounted for, to learn who it's with
   *  3. search for everything to or from that sender and tick all of it off
   *  4. repeat until nothing is left
   * Signal searches run first, so the most telling emails (documents sent, applications) show early.
   *
   * opts: { keysOf(rec) -> [key], queryFor(key) -> q, signals: [{q, tag, max}], onRecord(rec, keys),
   *         onProgress({ total, accounted, senders, phase }), workers }
   * Returns { total, accounted, senders, complete, counts: { key: emails } }.
   */
  GmailClient.prototype.scanBySender = async function (opts) {
    this.controller = new AbortController();
    var signal = this.controller.signal, self = this;
    var state = { total: 0, accounted: 0, senders: 0, skipped: 0, bulk: 0, notCovered: 0, datedByIds: 0, readsBy: { discover: 0, history: 0, signal: 0 }, phase: 'listing', complete: false, counts: {} };
    var keyFrom = {};
    var pending = new Set(), order = [], ptr = 0, searched = {}, queue = [], readIds = {};
    function progress() { if (opts.onProgress) opts.onProgress({ total: state.total, accounted: state.accounted, senders: state.senders, phase: state.phase }); }
    function tick(id) { if (pending.delete(id)) state.accounted++; }

    var all = await this.search('-in:chats -in:drafts', opts.max || 1e7, signal);
    all.ids.forEach(function (m) { if (!pending.has(m.id)) { pending.add(m.id); order.push(m.id); } });
    state.total = pending.size;
    state.phase = 'signals';
    progress();

    // One email we can't read (deleted mid-scan, or odd) is skipped, not a reason to stop.
    function skippable(err) { return err && err.code === 'http' && (err.status === 404 || err.status === 400); }
    // Gmail message ids start with the time the email arrived (milliseconds, in hex). Google doesn't
    // promise this, so we rely on it only once it has matched the real date on the emails we did read.
    var idCheck = { n: 0, ok: 0 };
    function idTime(id) { return /^[0-9a-f]{16}$/i.test(id) ? parseInt(id.slice(0, 11), 16) : 0; }
    function idDatesTrusted() { return idCheck.n >= 40 && idCheck.ok >= idCheck.n * 0.97; }

    // why: 'discover' (an email no search has covered yet), 'history' (newest and oldest), 'signal'.
    async function read(id, withParts, tags, why) {
      if (readIds[id]) return null;
      readIds[id] = true;
      state.readsBy[why || 'discover']++;
      var rec;
      try { rec = await self.meta(id, withParts, signal); } catch (err) {
        if (!skippable(err)) throw err;
        state.skipped++; tick(id); return null;
      }
      rec.tags = tags || [];
      var t = idTime(id);
      if (t && rec.date) { idCheck.n++; if (Math.abs(t - rec.date) < 2 * 86400000) idCheck.ok++; }
      tick(id);
      var keys = opts.keysOf(rec);
      keys.forEach(function (k) { if (!searched[k] && queue.indexOf(k) === -1) { queue.push(k); if (!keyFrom[k]) keyFrom[k] = rec.id; } });
      if (opts.onRecord) opts.onRecord(rec, keys);
      return rec;
    }

    async function tickOff(key) {
      if (searched[key]) return;
      searched[key] = true;
      state.senders++;
      var q = opts.queryFor(key);
      if (!q) return;
      var r;
      // A search Gmail won't run is skipped; those emails are still read one by one below.
      try { r = await self.search(q, opts.perSenderMax || 1e6, signal); } catch (err) { if (skippable(err)) return; throw err; }
      state.counts[key] = r.ids.length;
      r.ids.forEach(function (m) { tick(m.id); });
      // Did the search find the email that led us here? If not, the search is missing some of their mail.
      if (keyFrom[key] && !r.ids.some(function (m) { return m.id === keyFrom[key]; })) state.notCovered++;
      progress();
      // Newest and oldest emails with them: when it started and when it ended. Skipped for bulk mail.
      if (opts.needsHistory && !opts.needsHistory(key)) { state.bulk++; return; }
      // First and last contact from the message ids, when those have proven reliable in this mailbox.
      if (opts.onDates && r.ids.length && idDatesTrusted()) {
        var lo = Infinity, hi = 0, all = true;
        r.ids.forEach(function (m) { var x = idTime(m.id); if (!x) all = false; else { if (x < lo) lo = x; if (x > hi) hi = x; } });
        if (all) { opts.onDates(key, lo, hi); state.datedByIds++; return; }
      }
      if (r.ids.length) await read(r.ids[0].id, false, null, 'history');
      if (r.ids.length > 1) await read(r.ids[r.ids.length - 1].id, false, null, 'history');
    }

    // Signals: a few targeted searches whose hits we read (with attachment names for Sent mail).
    // They run alongside the sender sweep, so whole senders are ticked off from the start.
    var sigIds = [];
    for (var i = 0; i < (opts.signals || []).length; i++) {
      var sg = opts.signals[i];
      var hits = await this.search(sg.q, sg.max || 300, signal);
      hits.ids.forEach(function (m) { sigIds.push({ id: m.id, tag: sg.tag, parts: /in:sent/.test(sg.q) }); });
    }
    state.phase = 'senders';
    progress();
    var si = 0;
    async function sigWorker() {
      while (si < sigIds.length) { var x = sigIds[si++]; await read(x.id, x.parts, [x.tag], 'signal'); progress(); }
    }
    async function senderWorker() {
      for (;;) {
        if (queue.length) { await tickOff(queue.shift()); continue; }
        while (ptr < order.length && !pending.has(order[ptr])) ptr++;
        if (ptr >= order.length) { if (si < sigIds.length) { await sigWorker(); continue; } return; }
        var id = order[ptr++];
        var rec = await read(id, false, null, 'discover');
        if (!rec) tick(id);
        progress();
      }
    }
    var ws = [], nw = opts.workers || 4;
    for (var w = 0; w < Math.max(1, Math.floor(nw / 3)); w++) ws.push(sigWorker());
    for (w = 0; w < nw; w++) ws.push(senderWorker());
    try {
      await Promise.all(ws);
      // Anything queued by the last reads.
      while (queue.length) await tickOff(queue.shift());
    } catch (err) {
      // Stop every other reader too, so nothing carries on after we've reported the problem.
      if (!signal.aborted) this.controller.abort();
      err.accounted = state.accounted; err.total = state.total;
      err.scanState = { senders: state.senders, bulk: state.bulk, notCovered: state.notCovered, skipped: state.skipped, datedByIds: state.datedByIds, idCheck: idCheck, readsBy: state.readsBy };
      throw err;
    }
    state.phase = 'done';
    state.complete = pending.size === 0;
    progress();
    return { total: state.total, accounted: state.accounted, senders: state.senders, complete: state.complete, counts: state.counts,
      bulk: state.bulk, notCovered: state.notCovered, skipped: state.skipped, datedByIds: state.datedByIds, idCheck: idCheck, readsBy: state.readsBy };
  };

  function fromQuery(domains) {
    return '(' + domains.map(function (d) { return 'from:' + String(d).replace(/[^a-z0-9.-]/gi, ''); }).join(' OR ') + ')';
  }
  GmailClient.fromQuery = fromQuery;

  /*
   * Fast scan: one set of searches per company on our list, instead of reading every email.
   * For each company: its newest emails, plus its newest account and order emails (which may be older).
   * onProgress({ done, total, company }), onRecord(record) for each header record.
   * Returns { messages, estimates: { companyId: approxEmailCount } }
   */
  GmailClient.prototype.scanCompanies = async function (companies, perCompany, onProgress, onRecord) {
    this.controller = new AbortController();
    var signal = this.controller.signal, self = this;
    var messages = [], estimates = {}, done = 0;
    var list = companies.filter(function (c) { return (c.domains || []).length; });
    var next = 0;
    // Only a few emails per company: the newest, the oldest, and the newest account and order emails.
    // Gmail's own count gives the total, so we don't need to read the rest.
    async function one(c) {
      var base = fromQuery(c.domains) + ' -in:chats';
      var main = await self.search(base, perCompany, signal);
      if (!main.ids.length) return;
      estimates[c.id] = main.estimate;
      var picks = main.ids.slice(0, Math.max(1, perCompany - 1));
      // Account and order emails need separate searches: a combined one fills up with recent receipts
      // and misses the welcome email, which makes a member look like a guest.
      var extra = await Promise.all([
        self.search(base + ' subject:(welcome OR password OR account OR membership OR verify OR identity)', 1, signal),
        self.search(base + ' subject:(order OR receipt OR invoice OR booking OR shipped OR tickets OR purchase)', 1, signal)
      ]);
      if (main.ids.length > picks.length) picks.push(main.ids[main.ids.length - 1]);
      extra.forEach(function (r) { r.ids.forEach(function (m) { if (!picks.some(function (x) { return x.id === m.id; })) picks.push(m); }); });
      var recs = await Promise.all(picks.map(function (m) { return self.headerRecord(m.id, signal); }));
      recs.forEach(function (rec) { messages.push(rec); if (onRecord) onRecord(rec); });
    }
    async function worker() {
      while (next < list.length) {
        var c = list[next++];
        await one(c);
        done++;
        if (onProgress) onProgress({ done: done, total: list.length, company: c, estimate: estimates[c.id] || 0 });
      }
    }
    var workers = [];
    for (var w = 0; w < Math.min(this.concurrency, list.length); w++) workers.push(worker());
    await Promise.all(workers);
    return { messages: messages, estimates: estimates };
  };

  // Headers of one email as a short record: { id, from, to, subject, date, listUnsubscribe }.
  // Shared scan code calls this, so the Outlook client can answer it its own way.
  GmailClient.prototype.headerRecord = async function (id, signal) {
    var qs = 'format=metadata&' + HEADERS.map(function (h) { return 'metadataHeaders=' + encodeURIComponent(h); }).join('&') +
      '&fields=id,threadId,internalDate,payload/headers';
    return toHeaderRecord(await this.call('messages/' + encodeURIComponent(id) + '?' + qs, { method: 'GET' }, signal));
  };

  // Full message: headers in message order, plain text, thread. For replies, our Sent mail and the summary.
  GmailClient.prototype.read = async function (id) {
    var m = await this.call('messages/' + encodeURIComponent(id) + '?format=full&fields=id,threadId,internalDate,payload', { method: 'GET' });
    var headers = (m.payload && m.payload.headers) || [];
    return {
      id: m.id, threadId: m.threadId, date: +m.internalDate || 0, headers: headers,
      from: header(headers, 'From'), to: header(headers, 'To'), cc: header(headers, 'Cc'), replyTo: header(headers, 'Reply-To'),
      subject: header(headers, 'Subject'), messageId: header(headers, 'Message-ID') || header(headers, 'Message-Id'),
      references: header(headers, 'References'),
      text: bodyText(m.payload).slice(0, 60000)
    };
  };

  /* ---------- DeleteBot folder (label + filter) ---------- */

  // Reuses a label with the same name if there is one. Needs gmail.labels.
  GmailClient.prototype.ensureLabel = async function (name) {
    var find = async () => {
      var r = await this.call('labels?fields=labels(id,name)', { method: 'GET' });
      return ((r && r.labels) || []).filter(function (l) { return String(l.name).toLowerCase() === name.toLowerCase(); })[0];
    };
    var found = await find();
    if (found) return { id: found.id, created: false };
    try {
      var made = await this.call('labels', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }) });
      return { id: made.id, created: true };
    } catch (e) {
      if (e.status === 409) { var again = await find(); if (again) return { id: again.id, created: false }; }
      throw e;
    }
  };

  // Moves mail sent to the +deletebot address into the label, skipping the inbox. Needs gmail.settings.basic.
  // Gmail answers the filter list with 204 and no body when there are no filters yet, so an empty reply means none.
  GmailClient.prototype.ensureFilter = async function (to, labelId) {
    var r = await this.call('settings/filters', { method: 'GET' });
    var existing = ((r && r.filter) || []).filter(function (f) {
      var c = f.criteria || {}, a = f.action || {};
      return String(c.to || '').toLowerCase() === to.toLowerCase() &&
        (a.addLabelIds || []).indexOf(labelId) !== -1 && (a.removeLabelIds || []).indexOf('INBOX') !== -1;
    })[0];
    if (existing) return { id: existing.id, created: false };
    var made = await this.call('settings/filters', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ criteria: { to: to }, action: { addLabelIds: [labelId], removeLabelIds: ['INBOX'] } }) });
    return { id: made.id, created: true };
  };

  // Same, for a Gmail search (used to file replies by their [DB-XXXXX] reference). Reuses an identical filter.
  GmailClient.prototype.ensureQueryFilter = async function (query, labelId) {
    var r = await this.call('settings/filters', { method: 'GET' });
    var existing = ((r && r.filter) || []).filter(function (f) {
      var c = f.criteria || {}, a = f.action || {};
      return c.query === query && (a.addLabelIds || []).indexOf(labelId) !== -1 && (a.removeLabelIds || []).indexOf('INBOX') !== -1;
    })[0];
    if (existing) return { id: existing.id, created: false };
    var made = await this.call('settings/filters', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ criteria: { query: query }, action: { addLabelIds: [labelId], removeLabelIds: ['INBOX'] } }) });
    return { id: made.id, created: true };
  };

  function header(headers, name) {
    name = name.toLowerCase();
    for (var i = 0; i < (headers || []).length; i++) if (String(headers[i].name).toLowerCase() === name) return String(headers[i].value || '');
    return '';
  }

  function toHeaderRecord(m) {
    var h = (m.payload && m.payload.headers) || [];
    return {
      id: m.id,
      from: header(h, 'From'),
      to: header(h, 'To'),
      subject: header(h, 'Subject'),
      date: +m.internalDate || Date.parse(header(h, 'Date')) || 0,
      listUnsubscribe: !!header(h, 'List-Unsubscribe')
    };
  }

  // Reads the full text of a few messages. Returns plain text strings.
  GmailClient.prototype.bodies = async function (ids) {
    if (this.headersOnly) return [];
    this.controller = this.controller && !this.controller.signal.aborted ? this.controller : new AbortController();
    var signal = this.controller.signal, self = this, out = [], next = 0;
    async function worker() {
      while (next < ids.length) {
        var id = ids[next++];
        try {
          var m = await self.call('messages/' + encodeURIComponent(id) + '?format=full&fields=payload', { method: 'GET' }, signal);
          out.push(bodyText(m.payload).slice(0, 60000));
        } catch (e) {
          if (e.code === 'stopped' || e.code === 'auth') throw e;
          // One unreadable message is not a reason to stop.
        }
      }
    }
    var workers = [];
    for (var w = 0; w < Math.min(this.concurrency, ids.length); w++) workers.push(worker());
    await Promise.all(workers);
    return out;
  };

  function decodeB64url(data) {
    var s = String(data || '').replace(/-/g, '+').replace(/_/g, '/');
    try {
      if (typeof atob === 'function') {
        var bin = atob(s), bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder('utf-8').decode(bytes);
      }
      return Buffer.from(s, 'base64').toString('utf8');
    } catch (e) { return ''; }
  }

  function bodyText(payload) {
    var plain = [], html = [];
    (function walk(p) {
      if (!p) return;
      var type = String(p.mimeType || '').toLowerCase();
      if (p.body && p.body.data) {
        if (type === 'text/plain') plain.push(decodeB64url(p.body.data));
        else if (type === 'text/html') html.push(decodeB64url(p.body.data));
      }
      (p.parts || []).forEach(walk);
    })(payload);
    if (plain.length) return plain.join('\n');
    var DB = root().DB || (typeof require === 'function' ? require('./lib.js') : null);
    return html.map(DB.htmlToText).join('\n');
  }

  /*
   * Sends one email. Rejects with err.definite = true only when Gmail clearly refused it,
   * so the caller knows it is safe to try again. Anything unclear is not retried.
   */
  GmailClient.prototype.send = async function (raw, threadId) {
    var res;
    var payload = { raw: raw };
    if (threadId) payload.threadId = String(threadId);
    try {
      res = await this.fetch(API + 'messages/send?fields=id,threadId', {
        method: 'POST', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { Authorization: 'Bearer ' + this.getToken(), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch (e) {
      var err = new Error("We couldn't reach Gmail, so we can't tell if it went. Check your Sent folder.");
      err.definite = false; throw err;
    }
    if (res.ok) return res.json();
    var e2 = new Error(res.status === 401 ? 'Gmail access ended before this one was sent.' :
      res.status === 403 ? "Gmail didn't allow sending. You may not have ticked the send permission." :
      res.status === 429 ? 'Gmail says you have sent too many emails. Try again later.' :
      res.status >= 500 ? "Gmail had a problem, so we can't tell if it went. Check your Sent folder." :
      'Gmail refused this email (error ' + res.status + ').');
    e2.definite = res.status < 500; e2.status = res.status;
    throw e2;
  };

  GmailClient.bodyText = bodyText;
  GmailClient.toHeaderRecord = toHeaderRecord;
  return GmailClient;
});
