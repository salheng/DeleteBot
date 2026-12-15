/*
 * Talks to our small service, only for the summary email and check-in reminders.
 * What goes to it: Google's signed sign-in token (to prove the email address, swapped for a short ticket),
 * the person's first name, and per request: the reference, the company ID from our list (or, for other
 * businesses, just the business name as plain text), the ask, the date and the status.
 * Never: the Gmail access token, email text, email addresses of businesses, member numbers or documents.
 */
(function () {
  'use strict';
  var CFG = window.DELETEBOT_CONFIG || {};
  var ITEM_KEYS = ['ref', 'companyId', 'name', 'ask', 'date', 'status'];

  function configured() { return !!CFG.SERVICE_URL; }

  // Keeps only the fields the service accepts, so nothing extra can slip through.
  function cleanItems(items) {
    return items.map(function (it) {
      var o = {};
      ITEM_KEYS.forEach(function (k) { if (it[k] != null && it[k] !== '') o[k] = String(it[k]); });
      return o;
    });
  }

  function post(path, body) {
    return fetch(CFG.SERVICE_URL.replace(/\/$/, '') + path, {
      method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || ('Service error ' + r.status)); e.status = r.status; throw e; }
        return j;
      });
    });
  }

  // Swaps Google's signed sign-in token for a short-lived ticket, so a long visit doesn't lose the summary.
  function ticket(idToken) { return post('/v1/ticket', { idToken: idToken }); }

  // payload: from the site's summaryPayload(). opts: { summary, checkins }.
  function summary(ticketValue, payload, opts) {
    return post('/v1/summary', {
      ticket: ticketValue,
      kind: payload.kind === 'update' ? 'update' : 'first',
      firstName: String(payload.firstName || '').slice(0, 40),
      items: cleanItems(payload.items),
      finish: (payload.finish || []).map(function (f) { return { companyId: String(f.companyId || ''), ask: f.ask === 'strip' ? 'strip' : 'delete' }; }),
      folder: !!payload.folder, accessRemoved: !!payload.accessRemoved,
      summary: !!opts.summary, checkins: !!opts.checkins
    });
  }

  window.DBService = { configured: configured, ticket: ticket, summary: summary, cleanItems: cleanItems };
})();
