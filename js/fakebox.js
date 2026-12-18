/*
 * DEMO AND TESTS ONLY. A pretend Gmail mailbox that answers the same API calls as Gmail,
 * so the demo and the tests run DeleteBot's real Gmail code. Every message here is made up.
 *
 * Understands the searches DeleteBot makes: in:sent, has:attachment, filename:(..), subject:(..),
 * subject:"..", from:/to:/deliveredto: terms joined by OR, after:YYYY/M/D, and -in:chats/-in:drafts.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FakeBox = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function lc(s) { return String(s == null ? '' : s).toLowerCase(); }
  function terms(group) {
    var out = [], re = /"([^"]+)"|([^\s()]+)/g, m;
    while ((m = re.exec(group))) { var t = m[1] || m[2]; if (t !== 'OR') out.push(lc(t)); }
    return out;
  }

  // Returns a test function for a Gmail query.
  function compile(q) {
    q = String(q || '');
    var tests = [];
    q = q.replace(/-in:(chats|drafts|spam|trash)/g, '');
    q = q.replace(/\bin:sent\b/g, function () { tests.push(function (m) { return m.sent; }); return ''; });
    q = q.replace(/\bin:anywhere\b/g, '');
    q = q.replace(/\bhas:attachment\b/g, function () { tests.push(function (m) { return (m.attachments || []).length > 0; }); return ''; });
    q = q.replace(/\bfilename:\(([^)]*)\)|\bfilename:(\S+)/g, function (_, g, one) {
      var ts = g ? terms(g) : [lc(one)];
      tests.push(function (m) { return (m.attachments || []).some(function (a) { return ts.some(function (t) { return lc(a).indexOf(t) !== -1; }); }); });
      return '';
    });
    q = q.replace(/\bsubject:\(([^)]*)\)|\bsubject:"([^"]*)"|\bsubject:(\S+)/g, function (_, g, quoted, one) {
      var ts = g ? terms(g) : [lc(quoted || one)];
      tests.push(function (m) { return ts.some(function (t) { return lc(m.subject).indexOf(t) !== -1; }); });
      return '';
    });
    q = q.replace(/\bafter:(\d{4})\/(\d{1,2})\/(\d{1,2})/g, function (_, y, mo, d) {
      var t = Date.UTC(+y, +mo - 1, +d);
      tests.push(function (m) { return m.date >= t; });
      return '';
    });
    q = q.replace(/\bolder_than:(\d+)d\b/g, function (_, n) {
      var t = Date.now() - n * 864e5;
      tests.push(function (m) { return m.date < t; });
      return '';
    });
    // Address terms: any one matching is enough (we only ever join these with OR).
    var addr = [], mm;
    q = q.replace(/\b(from|to|deliveredto):\(([^)]*)\)/g, function (_, k, g) { terms(g).forEach(function (t) { addr.push([k, t]); }); return ''; });
    var re = /\b(from|to|deliveredto):([^\s()]+)/g;
    while ((mm = re.exec(q))) addr.push([mm[1], lc(mm[2])]);
    if (addr.length) tests.push(function (m) {
      return addr.some(function (a) {
        if (a[0] === 'from') return lc(m.from).indexOf(a[1]) !== -1;
        return (lc(m.to) + ' ' + lc(m.cc)).indexOf(a[1]) !== -1;
      });
    });
    return function (m) { return tests.every(function (t) { return t(m); }); };
  }

  function b64url(s) {
    var bytes = new TextEncoder().encode(String(s));
    var bin = ''; for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function fromB64url(s) {
    var bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/'));
    var bytes = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  /*
   * messages: [{ id, threadId, date, from, to, cc, replyTo, subject, sent, unsub, attachments: [names],
   *              body, headers: [{name, value}] (extra), messageId, inReplyTo, references, auto }]
   * opts: { email, delay (ms per call), log (array of 'METHOD path'), failLabels }
   */
  function FakeBox(messages, opts) {
    this.opts = opts || {};
    this.messages = messages.slice().sort(function (a, b) { return b.date - a.date; });
    this.byId = {};
    var self = this;
    this.messages.forEach(function (m) { self.byId[m.id] = m; });
    this.sent = [];
    this.labels = [{ id: 'INBOX', name: 'INBOX' }];
    this.filters = [];
    this.calls = 0;
    this.fetch = this.fetch.bind(this);
  }

  function res(status, body) {
    return { ok: status >= 200 && status < 300, status: status, headers: { get: function () { return null; } }, json: function () { return Promise.resolve(body); } };
  }

  FakeBox.prototype.headersOf = function (m) {
    var h = [{ name: 'From', value: m.from }, { name: 'To', value: m.to || '' }, { name: 'Subject', value: m.subject || '' },
      { name: 'Date', value: new Date(m.date).toUTCString() }];
    if (m.cc) h.push({ name: 'Cc', value: m.cc });
    if (m.replyTo) h.push({ name: 'Reply-To', value: m.replyTo });
    if (m.unsub) h.push({ name: 'List-Unsubscribe', value: '<mailto:unsub@example.invalid>' });
    if (m.messageId) h.push({ name: 'Message-ID', value: m.messageId });
    if (m.inReplyTo) h.push({ name: 'In-Reply-To', value: m.inReplyTo });
    if (m.references) h.push({ name: 'References', value: m.references });
    if (m.auto) h.push({ name: 'Auto-Submitted', value: 'auto-replied' });
    return (m.headers || []).concat(h);
  };

  FakeBox.prototype.handle = function (method, url, body) {
    var u = new URL(url), path = u.pathname.replace(/^\/gmail\/v1\/users\/me\//, ''), p = u.searchParams, self = this;
    if (this.opts.log) this.opts.log.push(method + ' ' + path + (u.search ? u.search : ''));
    if (path === 'profile') return res(200, { emailAddress: this.opts.email, messagesTotal: this.messages.length });
    if (path === 'messages' && method === 'GET') {
      var match = compile(p.get('q') || '');
      var list = this.messages.filter(function (m) { return !m.chat && !m.draft && match(m); });
      var start = +(p.get('pageToken') || 0), size = Math.min(500, +(p.get('maxResults') || 100));
      var page = list.slice(start, start + size);
      return res(200, { messages: page.length ? page.map(function (m) { return { id: m.id, threadId: m.threadId || m.id }; }) : undefined,
        nextPageToken: start + size < list.length ? String(start + size) : undefined, resultSizeEstimate: list.length });
    }
    if (path === 'messages/send' && method === 'POST') {
      var b = JSON.parse(body);
      this.sent.push({ raw: fromB64url(b.raw), threadId: b.threadId || '' });
      return res(200, { id: 'sent-' + this.sent.length, threadId: b.threadId || 'new-' + this.sent.length });
    }
    var mm = path.match(/^messages\/([^/]+)$/);
    if (mm && method === 'GET') {
      var m = this.byId[decodeURIComponent(mm[1])];
      if (!m) return res(404, { error: { status: 'NOT_FOUND' } });
      var full = p.get('format') === 'full';
      var payload = { headers: this.headersOf(m) };
      if (full) {
        payload.mimeType = 'multipart/mixed';
        payload.parts = [{ mimeType: 'text/plain', filename: '', body: { data: b64url(m.body || '') } }]
          .concat((m.attachments || []).map(function (a) { return { mimeType: 'application/pdf', filename: a, body: { attachmentId: 'att' } }; }));
      }
      return res(200, { id: m.id, threadId: m.threadId || m.id, internalDate: String(m.date), labelIds: m.sent ? ['SENT'] : ['INBOX'], payload: payload });
    }
    if (/^labels/.test(path)) {
      if (this.opts.failLabels) return res(403, { error: { status: 'PERMISSION_DENIED', errors: [{ reason: 'insufficientPermissions' }] } });
      if (method === 'GET') return res(200, { labels: this.labels });
      var lb = { id: 'Label_' + (this.labels.length + 1), name: JSON.parse(body).name };
      this.labels.push(lb);
      return res(200, lb);
    }
    if (/^settings\/filters/.test(path)) {
      if (method === 'GET') return this.filters.length ? res(200, { filter: this.filters }) : res(204, null); // like Gmail: no body when there are none
      var f = Object.assign({ id: 'filter' + (this.filters.length + 1) }, JSON.parse(body));
      this.filters.push(f);
      return res(200, f);
    }
    return res(404, {});
  };

  FakeBox.prototype.fetch = function (url, init) {
    init = init || {};
    this.calls++;
    var out = this.handle(init.method || 'GET', url, init.body);
    var d = this.opts.delay || 0;
    return new Promise(function (r) { if (d) setTimeout(function () { r(out); }, d); else r(out); });
  };

  FakeBox.compile = compile;
  return FakeBox;
});
