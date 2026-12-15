// Cloudflare Worker entry. Wires the service to D1, SES and Google's sign-in check.
import companies from '../../data/companies.json';
import { createService } from './service.js';
import { d1Store } from './store.js';
import { sesMailer } from './ses.js';
import { verifyGoogleIdToken } from './jwt.js';

function make(env) {
  return createService({
    companies: companies.companies,
    store: d1Store(env.DB),
    send: sesMailer(env),
    verify: token => verifyGoogleIdToken(token, env.GOOGLE_CLIENT_ID),
    cfg: { siteOrigin: env.SITE_ORIGIN, siteUrl: env.SITE_URL, serviceUrl: env.SERVICE_URL, from: env.SUMMARY_FROM, hmacKey: env.COUNTER_KEY, dailyLimit: 5 }
  });
}

export default {
  fetch(req, env) { return make(env).fetch(req); },
  async scheduled(event, env, ctx) { ctx.waitUntil(make(env).daily()); }
};
