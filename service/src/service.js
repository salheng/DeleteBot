/*
 * DeleteBot service. Only three jobs: the summary email, check-in emails, unsubscribe.
 * Never receives the Gmail access token or email content. Never logs the company list.
 * Keeps only check-in records (email, date sent, which check-ins went, random code) and a
 * daily send counter keyed by an HMAC of the address, deleted the next day.
 *
 * deps: { companies, store, send, verify, now, randomCode, cfg }
 *   cfg: { siteOrigin, siteUrl, serviceUrl, from, hmacKey, dailyLimit }
 */
import DB from '../../js/lib.js';
import { buildMime, escHtml } from './mime.js';
import { summaryEmail, checkinEmail } from './emails.js';

const MAX_BODY = 16 * 1024, MAX_ITEMS = 100, DAY = 864e5;
const KEYS = ['ref', 'companyId', 'ask', 'date', 'status'];

export function isoDay(ms) { return new Date(ms).toISOString().slice(0, 10); }

async function hmacHex(key, data) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
export function randomCode() {
  const a = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const CODE_RE = /^[A-Za-z0-9_-]{24}$/;

// Exactly the five fields, matching the summary format and our own company IDs. Anything else is refused.
export function checkItems(items, companies) {
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) return null;
  const clean = [], seen = new Set();
  for (const it of items) {
    if (!it || typeof it !== 'object' || Object.keys(it).some(k => !KEYS.includes(k))) return null;
    const o = {}; for (const k of KEYS) o[k] = typeof it[k] === 'string' ? it[k] : '';
    if (seen.has(o.ref)) return null;
    seen.add(o.ref); clean.push(o);
  }
  const parsed = DB.parseSummary(DB.formatSummary(clean, companies).text, companies);
  return parsed && parsed.length === clean.length ? parsed : null;
}

export function createService(d) {
  const cfg = d.cfg, now = () => (d.now ? d.now() : Date.now());
  const cors = {
    'Access-Control-Allow-Origin': cfg.siteOrigin, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400', Vary: 'Origin'
  };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
  const page = (status, title, inner) => new Response('<!DOCTYPE html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' + escHtml(title) +
    '</title></head><body style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:40px auto;padding:0 16px;line-height:1.5"><h1>' + escHtml(title) + '</h1>' + inner + '</body></html>',
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'", 'Referrer-Policy': 'no-referrer' } });

  async function summary(req) {
    if (req.headers.get('Origin') !== cfg.siteOrigin) return json(403, { error: 'Not allowed' });
    if (!/^application\/json\b/.test(req.headers.get('Content-Type') || '')) return json(415, { error: 'JSON only' });
    const raw = await req.text();
    if (raw.length > MAX_BODY) return json(413, { error: 'Too big' });
    let body; try { body = JSON.parse(raw); } catch { return json(400, { error: 'Bad request' }); }
    const wantSummary = body.summary === true, wantCheckins = body.checkins === true;
    if (!wantSummary && !wantCheckins) return json(400, { error: 'Nothing to do' });
    const items = checkItems(body.items, d.companies);
    if (!items) return json(400, { error: 'Bad list' });
    let email;
    try { email = await d.verify(body.idToken); } catch { return json(401, { error: 'Sign-in not confirmed' }); }

    const day = isoDay(now()), key = await hmacHex(cfg.hmacKey, day + ':' + email);
    const count = await d.store.bump(key, day);
    if (count > (cfg.dailyLimit || 5)) return json(429, { error: 'Too many today' });

    if (wantSummary) {
      const m = summaryEmail(items, d.companies, cfg.siteUrl);
      await d.send({ from: cfg.from, to: email, raw: buildMime({ from: 'DeleteBot <' + cfg.from + '>', to: email, subject: m.subject, text: m.text, html: m.html }) });
    }
    if (wantCheckins) {
      const sentOn = items.map(i => i.date).sort()[0];
      await d.store.addCheckin({ email, sentOn: sentOn > day ? day : sentOn, code: (d.randomCode || randomCode)() });
    }
    return json(200, { ok: true });
  }

  async function unsubscribe(req, code) {
    if (!CODE_RE.test(code)) return page(404, 'Link not found', '<p>This link isn’t valid.</p>');
    if (req.method === 'POST') {
      await d.store.deleteByCode(code);
      return page(200, 'You’re unsubscribed', '<p>We’ve deleted your email address from our check-in list. You won’t hear from us again.</p>');
    }
    // GET only shows a button, so link scanners can't unsubscribe people by visiting it.
    return page(200, 'Stop DeleteBot check-ins?', '<form method="post"><button style="font-size:16px;padding:10px 16px">Stop the emails and delete my address</button></form>');
  }

  async function fetchHandler(req) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (url.pathname === '/v1/summary' && req.method === 'POST') {
      try { return await summary(req); } catch { return json(500, { error: 'Something went wrong' }); }
    }
    const m = url.pathname.match(/^\/u\/([^/]+)$/);
    if (m && (req.method === 'GET' || req.method === 'POST')) return unsubscribe(req, m[1]);
    return new Response('Not found', { status: 404 });
  }

  // Daily: day-7 and day-30 check-ins, delete after day 30, clear yesterday's counters.
  async function daily() {
    const t = now(), today = isoDay(t);
    const out = { day7: 0, day30: 0, deleted: 0, failed: 0 };
    for (const r of await d.store.listCheckins()) {
      const age = Math.floor((Date.parse(today) - Date.parse(r.sentOn)) / DAY);
      const unsub = cfg.serviceUrl + '/u/' + r.code;
      const which = age >= 30 && !r.sent30 ? 30 : age >= 7 && !r.sent7 ? 7 : 0;
      if (which) {
        const m = checkinEmail(which, cfg.siteUrl, unsub);
        try {
          await d.send({ from: cfg.from, to: r.email, raw: buildMime({ from: 'DeleteBot <' + cfg.from + '>', to: r.email, subject: m.subject, text: m.text, html: m.html,
            headers: { 'List-Unsubscribe': '<' + unsub + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }) });
          if (which === 7) { await d.store.markSent7(r.code); out.day7++; }
          else { await d.store.deleteByCode(r.code); out.day30++; out.deleted++; continue; }
        } catch { out.failed++; }
      }
      // Never keep a record past 37 days, even if the last email kept failing.
      if (age >= 37) { await d.store.deleteByCode(r.code); out.deleted++; }
    }
    await d.store.clearCountersBefore(today);
    return out; // counts only
  }

  return { fetch: fetchHandler, daily };
}
