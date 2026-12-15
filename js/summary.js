/*
 * The DeleteBot summary email: built from the template, and read back on the next visit.
 * Shared by our service (which sends it) and the site (which reads it). No DOM.
 *
 * Nothing is hidden in the email. The next visit reads the same visible tables a person sees:
 *   Business | Sent | Reference
 *   Harbour Lane Real Estate | 14 Dec 2026 | DB-7K2Q9
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DBSummary = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SUBJECT_SENT = 'Your data deletion requests have been sent';
  var SUBJECT_NONE = 'Your data deletion requests didn’t send';
  var SUBJECT_UPDATE = 'Your DeleteBot update';
  var SUBJECTS = [SUBJECT_SENT, SUBJECT_NONE, SUBJECT_UPDATE];
  var PERMISSIONS_URL = 'https://myaccount.google.com/permissions';
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var REF_RE = /^DB-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{5}$/;
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  // Section headings, for both kinds of email. key -> [one, many]
  var HEAD = {
    delete: ['DELETE EVERYTHING', 'DELETE EVERYTHING'],
    strip: ['KEEP MY ACCOUNT, DELETE THE EXTRAS', 'KEEP MY ACCOUNT, DELETE THE EXTRAS'],
    finish: ['FINISH THIS ONE YOURSELF', 'FINISH THESE YOURSELF'],
    failed: ['THIS ONE DIDN’T SEND', 'THESE DIDN’T SEND'],
    unsure: ['WE’RE NOT SURE THIS ONE SENT', 'WE’RE NOT SURE THESE SENT'],
    deleted: ['DELETED', 'DELETED'],
    needs: ['NEEDS SOMETHING', 'NEEDS SOMETHING'],
    refused: ['REFUSED', 'REFUSED'],
    noreply: ['NO REPLY YET', 'NO REPLY YET']
  };
  var TABLE_HEAD = 'Business | Sent | Reference';

  function shortDate(iso) { var p = iso.split('-'); return +p[2] + ' ' + MONTHS[+p[1] - 1] + ' ' + p[0]; }
  function dayMonth(iso) { var p = iso.split('-'); return +p[2] + ' ' + MONTHS_LONG[+p[1] - 1]; }
  function isoFromShort(s) {
    var m = String(s).match(/^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/);
    if (!m) return '';
    var mo = MONTHS.indexOf(m[2]);
    if (mo < 0) return '';
    return m[3] + '-' + String(mo + 1).padStart(2, '0') + '-' + String(+m[1]).padStart(2, '0');
  }
  function addDays(iso, n) { var d = new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5); return d.toISOString().slice(0, 10); }

  // Business names are plain text: no pipes, no line breaks, no links, at most 80 characters.
  function cleanName(s) {
    return String(s == null ? '' : s).replace(/[\r\n\u2028\u2029|<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  }
  function looksLikeLink(s) { return /@|:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|au|io|co|info|biz|me)\b/i.test(s); }

  function plural(n, one, many) { return n === 1 ? one : many; }

  /*
   * data: {
   *   kind: 'first' | 'update', firstName,
   *   items: [{ name, ref, date (YYYY-MM-DD), ask: strip|delete, status: sent|failed|unsure|deleted|needs|refused|noreply, tip? }],
   *     tip: { kind: 'form'|'account', url, signIn, paste, tested }
   *   finish: [{ name, kind: 'form'|'account', url, signIn, paste }],
   *   folder: bool, accessRemoved: bool, checkins: bool, checkinFrom: YYYY-MM-DD, siteUrl
   * }
   * Returns { subject, blocks, text }. blocks are for the HTML layout; text is the plain-text version.
   */
  function build(data) {
    var items = data.items || [], finish = data.finish || [];
    var sent = items.filter(function (i) { return i.status === 'sent'; });
    var blocks = [];
    var name = cleanName(data.firstName).split(' ')[0];
    var subject;
    blocks.push({ p: 'Hi' + (name ? ' ' + name : '') + ',' });

    if (data.kind === 'update') {
      subject = SUBJECT_UPDATE;
      blocks.push({ p: 'Here’s where your requests are up to.' });
      ['deleted', 'needs', 'refused', 'noreply'].forEach(function (k) {
        var rows = items.filter(function (i) { return i.status === k; });
        if (rows.length) blocks.push({ head: HEAD[k][rows.length === 1 ? 0 : 1], table: rows });
      });
    } else {
      subject = sent.length ? SUBJECT_SENT : SUBJECT_NONE;
      if (sent.length) blocks.push({ p: 'Nice work. You just asked ' + sent.length + ' ' + plural(sent.length, 'business', 'businesses') + ' to delete your data.' });
      else blocks.push({ p: 'None of your requests were sent. The emails didn’t go through, so no businesses have been asked yet. Try again next time you visit DeleteBot.' });
      ['delete', 'strip'].forEach(function (k) {
        var rows = sent.filter(function (i) { return i.ask === k; });
        if (rows.length) blocks.push({ head: HEAD[k][0], table: rows });
      });
      if (finish.length) blocks.push({ head: HEAD.finish[finish.length === 1 ? 0 : 1], finish: finish });
      var failed = items.filter(function (i) { return i.status === 'failed'; });
      if (failed.length) blocks.push({ head: HEAD.failed[failed.length === 1 ? 0 : 1], lines: failed.map(function (i) { return cleanName(i.name) + ': the email didn’t go through. Try again next time you visit DeleteBot.'; }) });
      var unsure = items.filter(function (i) { return i.status === 'unsure'; });
      if (unsure.length) blocks.push({ head: HEAD.unsure[unsure.length === 1 ? 0 : 1], lines: unsure.map(function (i) { return cleanName(i.name) + ': we’re not sure the email went through. Check your Gmail Sent folder.'; }) });
    }

    var next = [];
    if (data.kind !== 'update' && !sent.length) {
      // Nothing went: no next steps about replies.
    } else {
      next.push(data.folder ?
        'Replies go to the DeleteBot folder in your Gmail, not your inbox. Check it this week, as some businesses may set a deadline to confirm.' :
        'Replies will come to your inbox. Check it this week, as some businesses may set a deadline to confirm.');
      next.push('If someone asks for ID, don’t send it straight away. Ask if they can confirm it’s you another way.');
      next.push('Some businesses may have to keep certain records by law. We asked them to tell you what they’re keeping and why.');
      if (data.checkins && DATE_RE.test(String(data.checkinFrom || ''))) next.push('We’ll check in on ' + dayMonth(addDays(data.checkinFrom, 7)) + ' and ' + dayMonth(addDays(data.checkinFrom, 30)) + '.');
    }
    if (next.length) blocks.push({ head: 'WHAT HAPPENS NEXT', bullets: next });
    blocks.push({ button: 'Check my replies', url: checkUrl(data.siteUrl) });
    if (data.accessRemoved) blocks.push({ p: 'We’ve removed our access to your Gmail, and we don’t keep this list. Save this email, because DeleteBot uses it to find your requests next time.' });
    else blocks.push({ p: 'We couldn’t remove our Gmail access. Remove it here:', link: PERMISSIONS_URL },
      { p: 'We don’t keep this list. Save this email, because DeleteBot uses it to find your requests next time.' });
    blocks.push({ p: 'Your data. Your call.\nDeleteBot' });
    return { subject: subject, blocks: blocks, text: toText(blocks), count: sent.length };
  }

  function checkUrl(site) { site = String(site || ''); return site + (site.indexOf('?') === -1 ? '?' : '&') + 'check'; }

  function tipText(i) {
    var t = i.tip;
    var what = t.kind === 'account' ? 'a way to delete your data in your account' : 'a delete form';
    return 'Tip: ' + cleanName(i.name) + ' also has ' + what + ', which ' + (t.tested ? 'is' : 'may be') + ' faster';
  }
  function finishText(f) {
    return cleanName(f.name) + ' only takes requests through ' + (f.kind === 'account' ? 'your account' : 'a form');
  }
  var SIGN_IN = 'You’ll need to sign in.';

  function toText(blocks) {
    var out = [];
    blocks.forEach(function (b) {
      if (b.p) out.push(b.p + (b.link ? ' ' + b.link : ''));
      if (b.head) {
        var lines = [b.head];
        if (b.table) {
          lines.push(TABLE_HEAD);
          b.table.forEach(function (i) {
            lines.push(cleanName(i.name) + ' | ' + shortDate(i.date) + ' | ' + i.ref);
            if (i.tip) {
              lines.push('  ' + tipText(i) + ': ' + i.tip.url + (i.tip.signIn ? ' ' + SIGN_IN : ''));
              if (i.tip.paste) lines.push('  Paste this: "' + i.tip.paste + '"');
            }
          });
        }
        if (b.finish) b.finish.forEach(function (f) {
          lines.push(finishText(f) + ': ' + f.url + (f.signIn ? ' ' + SIGN_IN : ''));
          if (f.paste) lines.push('Paste this: "' + f.paste + '"');
        });
        if (b.lines) b.lines.forEach(function (l) { lines.push(l); });
        if (b.bullets) b.bullets.forEach(function (l) { lines.push('- ' + l); });
        out.push(lines.join('\n'));
      }
      if (b.button) out.push(b.button + ': ' + b.url);
    });
    return out.join('\n\n') + '\n';
  }

  /*
   * Reads the tables back. Returns { kind, items: [{ name, date, ref, section }], failed: [name] } or null.
   * Never returns links or addresses: the caller matches names and references to its own list and Sent mail.
   */
  var SECTION_OF = {};
  Object.keys(HEAD).forEach(function (k) { SECTION_OF[HEAD[k][0]] = k; SECTION_OF[HEAD[k][1]] = k; });
  function parse(text) {
    var lines = String(text || '').replace(/\r/g, '').split('\n');
    var section = '', items = [], failed = [], seen = {};
    lines.forEach(function (raw) {
      var line = raw.trim();
      if (SECTION_OF[line]) { section = SECTION_OF[line]; return; }
      if (line === 'WHAT HAPPENS NEXT') { section = ''; return; }
      if (!section) return;
      if (section === 'failed') { var f = line.match(/^(.{1,80}): the email didn.t go through/); if (f) failed.push(cleanName(f[1])); return; }
      var m = line.match(/^(.{1,80}) \| (\d{1,2} [A-Z][a-z]{2} \d{4}) \| (DB-[A-Z0-9]{5})$/);
      if (!m || !REF_RE.test(m[3]) || seen[m[3]]) return;
      var date = isoFromShort(m[2]);
      if (!date) return;
      seen[m[3]] = true;
      items.push({ name: cleanName(m[1]), date: date, ref: m[3], section: section });
    });
    if (!items.length && !failed.length) return null;
    return { items: items, failed: failed };
  }

  var PASTE = {
    delete: 'Please close my account and delete all personal information you don\u2019t legally need to keep.',
    strip: 'Please delete any personal information you no longer need, and stop sending me marketing. I want to keep my account open.'
  };
  function routeOf(c) {
    var f = c.fasterRoute;
    if (!f || !f.url || !f.checkedOn || !/^https:\/\//.test(f.url)) return null;
    return { kind: f.type === 'in account' ? 'account' : 'form', url: f.url, signIn: !!f.signInNeeded, paste: f.pasteText || '', tested: f.tested === true };
  }

  /*
   * Turns what the site sends (company IDs from our list, or plain names for other businesses)
   * into the template's data. Links only ever come from our own company list.
   * p: { kind, firstName, items: [{ ref, companyId | name, ask, date, status }], finish: [{ companyId, ask }],
   *      folder, accessRemoved, checkins }
   */
  function fromPayload(p, companies, siteUrl) {
    var byId = {};
    (companies || []).forEach(function (c) { byId[c.id] = c; });
    var items = (p.items || []).map(function (it) {
      var c = it.companyId ? byId[it.companyId] : null;
      return { name: c ? c.name : cleanName(it.name), ref: it.ref, date: it.date, ask: it.ask === 'strip' ? 'strip' : 'delete',
        status: it.status, tip: c && it.status === 'sent' ? routeOf(c) : null };
    });
    var finish = (p.finish || []).map(function (f) {
      var c = byId[f.companyId];
      if (!c) return null;
      var r = routeOf(c);
      var url = c.requestFormUrl || (r && r.url);
      if (!url || !/^https:\/\//.test(url)) return null;
      return { name: c.name, kind: !c.requestFormUrl && r ? r.kind : 'form', url: url, signIn: !!(r && r.signIn), paste: (r && r.paste) || PASTE[f.ask === 'strip' ? 'strip' : 'delete'] };
    }).filter(Boolean);
    var first = items.map(function (i) { return i.date; }).sort()[0];
    return build({ kind: p.kind, firstName: p.firstName, items: items, finish: finish, folder: !!p.folder, accessRemoved: !!p.accessRemoved,
      checkins: !!p.checkins, checkinFrom: first, siteUrl: siteUrl });
  }

  return { build: build, parse: parse, fromPayload: fromPayload, routeOf: routeOf, PASTE: PASTE, SUBJECTS: SUBJECTS, SUBJECT_SENT: SUBJECT_SENT, SUBJECT_NONE: SUBJECT_NONE, SUBJECT_UPDATE: SUBJECT_UPDATE,
    cleanName: cleanName, looksLikeLink: looksLikeLink, shortDate: shortDate, isoFromShort: isoFromShort, addDays: addDays, checkUrl: checkUrl,
    tipText: tipText, finishText: finishText, SIGN_IN: SIGN_IN, PERMISSIONS_URL: PERMISSIONS_URL, TABLE_HEAD: TABLE_HEAD };
});
