/*
 * Outlook client for DeleteBot (Outlook.com, Hotmail, Live and Microsoft 365), through Microsoft Graph.
 * Runs in the browser only. The access token is passed in from memory and never stored.
 *
 * It offers the same methods as GmailClient, so the rest of the app doesn't need to know which one it has.
 * The difference is how it looks through the mailbox. Gmail is cheapest searched sender by sender.
 * Graph can list 1,000 emails (sender, recipients, subject, date) in one request, so we list the whole
 * mailbox once and answer the scan's searches from that list, in this tab. A 60,000-email mailbox
 * takes about 60 requests instead of thousands.
 *
 * The searches the scan uses are written in Gmail's search words (from:, to:, subject:, in:sent,
 * has:attachment, filename:, OR, brackets, minus). matchQuery() understands those words only.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./gmail.js'));
  else root.OutlookClient = factory(root.GmailClient);
})(typeof self !== 'undefined' ? self : this, function (GmailClient) {
  'use strict';

  var API = 'https://graph.microsoft.com/v1.0/me/';
  var LIST_FIELDS = 'id,conversationId,receivedDateTime,sentDateTime,from,toRecipients,ccRecipients,replyTo,subject,hasAttachments,parentFolderId,isDraft';
  // Searches here are answered from memory, but the search words have to stay the same
  // as Gmail's. This caps how many emails with attachments we'd look inside for one filename: search.
  var MAX_ATTACHMENT_LOOKUPS = 600;

  function OError(message, code, status) {
    var e = new Error(message);
    e.code = code; e.status = status;
    return e;
  }
  function wait(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) return reject(OError('Stopped', 'stopped'));
      function onAbort() { clearTimeout(t); reject(OError('Stopped', 'stopped')); }
      var t = setTimeout(function () { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  // Longest we'll wait when Microsoft says Retry-After.
  var MAX_PAUSE = 120000;
  function libDB() { return root().DB || (typeof require === 'function' ? require('./lib.js') : null); }
  function root() { return typeof self !== 'undefined' ? self : globalThis; }

  /*
   * opts.getToken(): the current access token (from memory)
   * opts.fetch: fetch function (tests pass a fake)
   * opts.concurrency: requests in flight at once. Microsoft allows 4 per mailbox.
   */
  function OutlookClient(opts) {
    this.getToken = opts.getToken;
    this.fetch = opts.fetch || (typeof fetch !== 'undefined' ? fetch.bind(root()) : null);
    this.concurrency = Math.min(opts.concurrency || 4, 4);
    this.retries = opts.retries == null ? 6 : opts.retries;
    this.backoff = opts.backoff == null ? 600 : opts.backoff;
    this.max = opts.max || 1e7;
    this.rate = this.maxRate = 0; // no per-second pacing: Microsoft says when to wait (Retry-After)
    this.inFlight = 0; this.waiting = [];
    this.pausedUntil = 0;
    this.lastReason = '';
    this.headersOnly = false;
    this.controller = null;
    this.index = null; this.byId = null; this.indexing = null;
    this.unsubByAddress = {}; this.attachNames = {};
    // Counts only, for the scan details panel. Never names or addresses.
    this.stats = { searches: 0, reads: 0, other: 0, listed: 0, slowdowns: 0, reasons: {}, slowestRate: 0, pausedMs: 0, penalties: 0, message: '' };
  }

  OutlookClient.prototype.provider = 'microsoft';
  OutlookClient.prototype.stop = function () { if (this.controller) this.controller.abort(); };

  // At most this.concurrency requests at once.
  OutlookClient.prototype.slot = function () {
    var self = this;
    if (this.inFlight < this.concurrency) { this.inFlight++; return Promise.resolve(); }
    return new Promise(function (resolve) { self.waiting.push(resolve); });
  };
  OutlookClient.prototype.release = function () {
    var next = this.waiting.shift();
    if (next) next(); else this.inFlight--;
  };

  // GET or POST with retry on throttling (429) and server trouble (503, 504).
  // path is relative to /me/, or a full Graph URL (for nextLink paging).
  OutlookClient.prototype.call = async function (path, init, signal, kind) {
    var url = /^https:\/\/graph\.microsoft\.com\//.test(path) ? path : API + path;
    for (var attempt = 0; ; attempt++) {
      if (signal && signal.aborted) throw OError('Stopped', 'stopped');
      var now = Date.now();
      if (this.pausedUntil > now) await wait(this.pausedUntil - now, signal);
      if (attempt === 0) this.stats[kind || 'other']++;
      await this.slot();
      var res;
      try {
        res = await this.fetch(url, Object.assign({}, init, {
          headers: Object.assign({ Authorization: 'Bearer ' + this.getToken() }, init && init.headers),
          signal: signal, cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'omit'
        }));
      } catch (err) {
        this.release();
        if (signal && signal.aborted) throw OError('Stopped', 'stopped');
        if (attempt < this.retries) { await wait(this.backoff * Math.pow(2, attempt), signal); continue; }
        throw OError('Network problem', 'network');
      }
      this.release();
      if (res.ok) return res.status === 202 || res.status === 204 ? null : res.json();
      var code = '', message = '';
      try {
        var body = await res.json();
        code = String((body.error && body.error.code) || '');
        message = String((body.error && body.error.message) || '');
      } catch (e) { /* not JSON */ }
      this.lastReason = res.status + (code ? ' ' + code : '');
      var busy = res.status === 429 || res.status === 503 || res.status === 504;
      if (busy && attempt < this.retries) {
        this.stats.slowdowns++;
        this.stats.reasons[this.lastReason] = (this.stats.reasons[this.lastReason] || 0) + 1;
        if (!this.stats.message) this.stats.message = message.replace(/\S+@\S+/g, '[address]').slice(0, 140);
        var after = 0;
        try { after = parseFloat(res.headers && res.headers.get && res.headers.get('Retry-After')) || 0; } catch (e) { after = 0; }
        var pause = after ? Math.min(MAX_PAUSE, after * 1000) : Math.min(30000, this.backoff * Math.pow(2, attempt)) + Math.random() * 250;
        var until = Date.now() + pause;
        if (until > this.pausedUntil) { this.stats.pausedMs += until - Math.max(Date.now(), this.pausedUntil); this.pausedUntil = until; }
        continue;
      }
      if (res.status >= 500 && attempt < this.retries) { await wait(Math.min(30000, this.backoff * Math.pow(2, attempt)), signal); continue; }
      if (res.status === 401) throw OError('Outlook access has ended', 'auth', 401);
      if (res.status === 403) throw OError('Permission not given', 'scope', 403);
      if (busy) throw OError('Outlook is busy (' + this.lastReason + ')', 'rate', res.status);
      throw OError('Outlook error ' + this.lastReason, 'http', res.status);
    }
  };

  OutlookClient.prototype.profile = async function () {
    var me = await this.call('https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName', { method: 'GET' }, null, 'other');
    var email = String(me.mail || me.userPrincipalName || '').toLowerCase();
    return { emailAddress: email };
  };

  /* ---------- The mailbox list ---------- */

  // One real address or nothing: 'evil@x.com, ceo@bank.com.au' must not turn into two people.
  function addr(r) {
    var a = r && r.emailAddress ? String(r.emailAddress.address || '').trim().toLowerCase() : '';
    var db = libDB();
    return a && db && db.isEmail(a) ? a : '';
  }
  function nameOf(r) { return r && r.emailAddress ? String(r.emailAddress.name || '').replace(/[\u0000-\u001f\u007f]/g, ' ') : ''; }
  // Back into a header-style line, "Name" <address>, so the shared sender code reads it as it reads Gmail's.
  function headerLine(list) {
    return (list || []).map(function (r) {
      var a = addr(r);
      if (!a) return '';
      var n = nameOf(r).replace(/["\\<>]/g, '').replace(/\s+/g, ' ').trim();
      return n && n.toLowerCase() !== a ? '"' + n + '" <' + a + '>' : a;
    }).filter(Boolean).join(', ');
  }

  function toRec(m, folders) {
    var sent = m.parentFolderId === folders.sentitems;
    var to = (m.toRecipients || []).concat(m.ccRecipients || []);
    return {
      id: m.id, threadId: m.conversationId || m.id,
      date: Date.parse(sent ? m.sentDateTime || m.receivedDateTime : m.receivedDateTime || m.sentDateTime) || 0,
      from: headerLine(m.from ? [m.from] : []), fromAddr: addr(m.from),
      to: headerLine(m.toRecipients), cc: headerLine(m.ccRecipients), replyTo: headerLine(m.replyTo),
      toAddrs: to.map(addr).filter(Boolean),
      subject: String(m.subject || ''), sent: sent, hasAttachments: !!m.hasAttachments
    };
  }

  // Lists every email once (newest first), leaving out drafts, Deleted and Junk, as Gmail's search does.
  OutlookClient.prototype.ensureIndex = function (signal) {
    var self = this;
    if (this.index) return Promise.resolve(this.index);
    if (this.indexing) return this.indexing;
    this.indexing = (async function () {
      var folders = {};
      await Promise.all(['sentitems', 'drafts', 'deleteditems', 'junkemail'].map(async function (name) {
        try { folders[name] = (await self.call('mailFolders/' + name + '?$select=id', { method: 'GET' }, signal, 'other')).id; }
        catch (e) { if (e.code === 'stopped' || e.code === 'auth' || e.code === 'scope') throw e; folders[name] = ''; }
      }));
      var skip = {}; [folders.drafts, folders.deleteditems, folders.junkemail].forEach(function (f) { if (f) skip[f] = true; });
      var out = [], next = 'messages?$top=1000&$orderby=receivedDateTime%20desc&$select=' + LIST_FIELDS;
      while (next && out.length < self.max) {
        var page;
        try { page = await self.call(next, { method: 'GET' }, signal, 'listed'); }
        catch (e) {
          // Big pages can time out on Graph's side (504). Ask for that page again in smaller pieces, once.
          var smaller = e.status === 504 && next.replace(/(\$|%24)top=\d+/i, '$1top=250');
          if (!smaller || smaller === next) throw e;
          next = smaller;
          page = await self.call(next, { method: 'GET' }, signal, 'listed');
        }
        (page.value || []).forEach(function (m) {
          if (out.length >= self.max || m.isDraft || skip[m.parentFolderId]) return;
          out.push(toRec(m, folders));
        });
        if (self.onListed) self.onListed(out.length);
        next = page['@odata.nextLink'] || '';
      }
      self.index = out;
      self.byId = {};
      out.forEach(function (r) { self.byId[r.id] = r; });
      return out;
    })();
    this.indexing.catch(function () { self.indexing = null; });
    return this.indexing;
  };

  /* ---------- Gmail-style search words, answered from the list ---------- */

  function tokenize(q) {
    var out = [], re = /\s*(?:(\()|(\))|"([^"]*)"|([^\s()"]+))/g, m;
    while ((m = re.exec(q)) && m[0]) {
      if (m[1]) out.push({ t: '(' });
      else if (m[2]) out.push({ t: ')' });
      else if (m[3] != null) out.push({ t: 'word', v: m[3], quoted: true });
      else out.push({ t: 'word', v: m[4] });
    }
    return out;
  }

  // Grammar: or := and ('OR' and)* ; and := unary+ ; unary := '-' unary | field ':' (group | word) | group | word
  // Pieces that say nothing (a lone '-', 'OR' at an edge, '()', 'subject:' with no word) are dropped (null).
  // A query that is left with nothing matches nothing. A stray ')' is skipped and the rest still counts.
  var NOTHING = { or: [] };
  function isOr(tk) { return tk && tk.t === 'word' && !tk.quoted && tk.v === 'OR'; }
  function parse(q) {
    var toks = tokenize(String(q || '')), i = 0;
    function peek() { return toks[i]; }
    function parseOr(field) {
      var parts = [parseAnd(field)];
      while (isOr(peek())) { i++; parts.push(parseAnd(field)); }
      parts = parts.filter(Boolean);
      return !parts.length ? null : parts.length === 1 ? parts[0] : { or: parts };
    }
    function parseAnd(field) {
      var parts = [];
      while (peek() && peek().t !== ')' && !isOr(peek())) parts.push(parseUnary(field));
      parts = parts.filter(Boolean);
      return !parts.length ? null : parts.length === 1 ? parts[0] : { and: parts };
    }
    function parseUnary(field) {
      var tk = toks[i++];
      if (!tk) return null;
      if (tk.t === '(') { var inner = parseOr(field); if (peek() && peek().t === ')') i++; return inner; }
      if (tk.t === ')') return null;
      var v = tk.v, neg;
      if (!tk.quoted && v.length > 1 && v[0] === '-') {
        // "-in:sent" or "-(...)": the minus is part of this word
        toks.splice(i, 0, { t: 'word', v: v.slice(1) });
        neg = parseUnary(field);
        return neg ? { not: neg } : null;
      }
      if (!tk.quoted && v === '-') { neg = isOr(peek()) || (peek() && peek().t === ')') ? null : parseUnary(field); return neg ? { not: neg } : null; }
      var colon = tk.quoted ? -1 : v.indexOf(':');
      if (colon > 0) {
        var f = v.slice(0, colon).toLowerCase(), rest = v.slice(colon + 1);
        if (rest) return { field: f, value: rest };
        if (peek() && peek().t === '(') { i++; var g = parseOr(f); if (peek() && peek().t === ')') i++; return g; }
        if (peek() && peek().t === 'word' && !isOr(peek())) { i++; return { field: f, value: toks[i - 1].v }; }
        return null;
      }
      return { field: field || 'text', value: v };
    }
    // Keep going to the end, so a stray ')' can't hide the words after it.
    var parts = [];
    while (i < toks.length) {
      var part = parseOr(null);
      if (part) parts.push(part);
      if (peek() && peek().t === ')') i++;
    }
    return !parts.length ? NOTHING : parts.length === 1 ? parts[0] : { and: parts };
  }

  function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  // Gmail matches whole words, ignoring case. A phrase matches its words in order.
  function hasWords(text, phrase) {
    var words = String(phrase).toLowerCase().split(/\s+/).filter(Boolean).map(escRe);
    if (!words.length) return true;
    return new RegExp('(^|[^a-z0-9])' + words.join('[^a-z0-9]+') + '($|[^a-z0-9])', 'i').test(String(text || ''));
  }
  // from:kmart.com.au matches any address at kmart.com.au or below it (e.kmart.com.au); from:a@b.com that address.
  function addrMatches(a, v) {
    v = String(v).toLowerCase();
    if (!a) return false;
    if (v.indexOf('@') !== -1) return a === v;
    var d = a.split('@')[1] || '';
    return d === v || d.slice(-(v.length + 1)) === '.' + v;
  }

  // Returns true, false, or null (needs attachment names we haven't fetched).
  function test(node, r, names) {
    if (node.or) { var unknown = false; for (var i = 0; i < node.or.length; i++) { var x = test(node.or[i], r, names); if (x === true) return true; if (x === null) unknown = true; } return unknown ? null : false; }
    if (node.and) { var unk = false; for (var j = 0; j < node.and.length; j++) { var y = test(node.and[j], r, names); if (y === false) return false; if (y === null) unk = true; } return unk ? null : true; }
    if (node.not) { var z = test(node.not, r, names); return z === null ? null : !z; }
    var v = node.value;
    switch (node.field) {
      case 'from': return addrMatches(r.fromAddr, v);
      case 'to': return r.toAddrs.some(function (a) { return addrMatches(a, v); });
      case 'in': v = v.toLowerCase(); return v === 'sent' ? r.sent : v === 'anywhere' ? true : false; // no chats or drafts in the list
      case 'has': return /^attachments?$/i.test(v) ? r.hasAttachments : false;
      case 'subject': return hasWords(r.subject, v);
      case 'filename':
        if (!r.hasAttachments) return false;
        if (!names) return null;
        return names.some(function (n) { return hasWords(n.replace(/\.[a-z0-9]{1,5}$/i, ' ').replace(/[_-]+/g, ' '), v); });
      default: return hasWords(r.subject, v) || hasWords(r.from, v);
    }
  }

  // Attachment names of one email (names only, never the files).
  OutlookClient.prototype.attachmentNames = async function (id, signal) {
    if (this.attachNames[id]) return this.attachNames[id];
    var r = await this.call('messages/' + encodeURIComponent(id) + '/attachments?$select=name', { method: 'GET' }, signal, 'reads');
    this.attachNames[id] = (r.value || []).map(function (a) { return String(a.name || ''); }).filter(Boolean);
    return this.attachNames[id];
  };

  // Returns { ids: [{ id, threadId }], estimate }, newest first, like Gmail's search.
  OutlookClient.prototype.search = async function (q, max, signal) {
    var self = this;
    var index = await this.ensureIndex(signal);
    this.stats.searches++;
    var ast = parse(q), out = [], maybe = [];
    for (var i = 0; i < index.length; i++) {
      var r = index[i], hit = test(ast, r, this.attachNames[r.id]);
      if (hit === true) out.push(r);
      else if (hit === null && maybe.length < MAX_ATTACHMENT_LOOKUPS) maybe.push(r);
    }
    // filename: needs a look at attachment names. Only for emails that pass everything else.
    if (maybe.length) {
      var next = 0;
      var worker = async function () {
        while (next < maybe.length) {
          var m = maybe[next++];
          try { await self.attachmentNames(m.id, signal); } catch (e) { if (e.code === 'stopped' || e.code === 'auth') throw e; self.attachNames[m.id] = []; }
        }
      };
      var ws = [];
      for (var w = 0; w < this.concurrency; w++) ws.push(worker());
      await Promise.all(ws);
      var extra = maybe.filter(function (r) { return test(ast, r, self.attachNames[r.id]) === true; });
      var seen = {}; out.concat(extra).forEach(function (r) { seen[r.id] = r; });
      out = index.filter(function (r) { return seen[r.id]; });
    }
    var total = out.length;
    out = out.slice(0, max || total);
    return { ids: out.map(function (r) { return { id: r.id, threadId: r.threadId }; }), estimate: total };
  };

  /* ---------- One email ---------- */

  // Whether this sender's mail has an unsubscribe link. Asked once per sending address, not per email,
  // because the list doesn't include it and each look is a request.
  OutlookClient.prototype.unsub = async function (r, signal) {
    if (r.sent || !r.fromAddr) return false;
    var key = r.fromAddr;
    if (key in this.unsubByAddress) return this.unsubByAddress[key];
    var self = this;
    this.unsubByAddress[key] = (async function () {
      try {
        var m = await self.call('messages/' + encodeURIComponent(r.id) + '?$select=internetMessageHeaders', { method: 'GET' }, signal, 'reads');
        return (m.internetMessageHeaders || []).some(function (h) { return String(h.name).toLowerCase() === 'list-unsubscribe'; });
      } catch (e) {
        if (e.code === 'stopped' || e.code === 'auth') { delete self.unsubByAddress[key]; throw e; }
        return false;
      }
    })();
    return this.unsubByAddress[key];
  };

  function missing() { return OError('Outlook error 404', 'http', 404); }

  OutlookClient.prototype.meta = async function (id, withParts, signal) {
    await this.ensureIndex(signal);
    var r = this.byId[id];
    if (!r) throw missing();
    var names = withParts && r.sent && r.hasAttachments ? await this.attachmentNames(id, signal) : [];
    return {
      id: r.id, threadId: r.threadId, date: r.date, from: r.from, to: r.to, cc: r.cc, replyTo: r.replyTo,
      subject: r.subject, listUnsubscribe: await this.unsub(r, signal), sent: r.sent, attachments: withParts ? names : []
    };
  };

  OutlookClient.prototype.headerRecord = async function (id, signal) {
    await this.ensureIndex(signal);
    var r = this.byId[id];
    if (!r) throw missing();
    return { id: r.id, from: r.from, to: r.to, subject: r.subject, date: r.date, listUnsubscribe: await this.unsub(r, signal) };
  };

  // The same two scans as Gmail's: they only use search(), meta() and headerRecord().
  OutlookClient.prototype.scanCompanies = GmailClient.prototype.scanCompanies;
  OutlookClient.prototype.scanBySender = GmailClient.prototype.scanBySender;

  // Plain text of a few emails, to look for a member number.
  var TEXT = { Prefer: 'outlook.body-content-type="text"' };
  OutlookClient.prototype.bodies = async function (ids) {
    this.controller = this.controller && !this.controller.signal.aborted ? this.controller : new AbortController();
    var signal = this.controller.signal, self = this, out = [], next = 0;
    async function worker() {
      while (next < ids.length) {
        var id = ids[next++];
        try {
          var m = await self.call('messages/' + encodeURIComponent(id) + '?$select=body', { method: 'GET', headers: TEXT }, signal, 'reads');
          out.push(String((m.body && m.body.content) || '').slice(0, 60000));
        } catch (e) {
          if (e.code === 'stopped' || e.code === 'auth') throw e;
        }
      }
    }
    var workers = [];
    for (var w = 0; w < Math.min(this.concurrency, ids.length); w++) workers.push(worker());
    await Promise.all(workers);
    return out;
  };

  OutlookClient.prototype.read = async function (id) {
    var m = await this.call('messages/' + encodeURIComponent(id) +
      '?$select=id,conversationId,receivedDateTime,from,toRecipients,ccRecipients,replyTo,subject,internetMessageId,internetMessageHeaders,body',
      { method: 'GET', headers: TEXT }, null, 'reads');
    var headers = m.internetMessageHeaders || [];
    var h = function (n) { n = n.toLowerCase(); for (var i = 0; i < headers.length; i++) if (String(headers[i].name).toLowerCase() === n) return String(headers[i].value || ''); return ''; };
    return {
      id: m.id, threadId: m.conversationId, date: Date.parse(m.receivedDateTime) || 0, headers: headers,
      from: headerLine(m.from ? [m.from] : []), to: headerLine(m.toRecipients), cc: headerLine(m.ccRecipients), replyTo: headerLine(m.replyTo),
      subject: String(m.subject || ''), messageId: String(m.internetMessageId || ''), references: h('References'),
      text: String((m.body && m.body.content) || '').slice(0, 60000)
    };
  };

  // No DeleteBot folder on Outlook yet. The app checks provider before asking for one.
  OutlookClient.prototype.ensureLabel = function () { return Promise.reject(OError('Not available on Outlook', 'unsupported')); };
  OutlookClient.prototype.ensureFilter = function () { return Promise.reject(OError('Not available on Outlook', 'unsupported')); };
  OutlookClient.prototype.ensureQueryFilter = function () { return Promise.reject(OError('Not available on Outlook', 'unsupported')); };

  // Graph takes the same MIME message Gmail does, as standard base64 rather than base64url.
  function urlToStd(raw) {
    var s = String(raw).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return s;
  }

  /*
   * Sends one email. Rejects with err.definite = true only when Outlook clearly refused it,
   * so the caller knows it is safe to try again. Anything unclear is not retried.
   */
  OutlookClient.prototype.send = async function (raw) {
    var res;
    try {
      res = await this.fetch(API + 'sendMail', {
        method: 'POST', cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'omit',
        headers: { Authorization: 'Bearer ' + this.getToken(), 'Content-Type': 'text/plain' },
        body: urlToStd(raw)
      });
    } catch (e) {
      var err = new Error("We couldn't reach Outlook, so we can't tell if it went. Check your Sent Items.");
      err.definite = false; throw err;
    }
    if (res.ok) return {};
    var e2 = new Error(res.status === 401 ? 'Outlook access ended before this one was sent.' :
      res.status === 403 ? "Outlook didn't allow sending. You may not have allowed the send permission." :
      res.status === 429 ? 'Outlook says you have sent too many emails. Try again later.' :
      res.status >= 500 ? "Outlook had a problem, so we can't tell if it went. Check your Sent Items." :
      'Outlook refused this email (error ' + res.status + ').');
    e2.definite = res.status < 500 && res.status !== 408; e2.status = res.status;
    throw e2;
  };

  OutlookClient.parse = parse;
  OutlookClient.test = test;
  OutlookClient.toRec = toRec;
  OutlookClient.urlToStd = urlToStd;
  return OutlookClient;
});
