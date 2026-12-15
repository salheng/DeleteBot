/*
 * Checks a Google sign-in token (ID token) on our server, so a summary can only go to the
 * address Google confirms. Uses Google's published keys and Web Crypto. No libraries.
 */
const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
export const GOOGLE_CERTS = 'https://www.googleapis.com/oauth2/v3/certs';

function b64urlToBytes(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function parsePart(s) { return JSON.parse(new TextDecoder().decode(b64urlToBytes(s))); }

let cache = { keys: null, until: 0 };
export function clearKeyCache() { cache = { keys: null, until: 0 }; }

async function keys(fetchFn, now) {
  if (cache.keys && now < cache.until) return cache.keys;
  const r = await fetchFn(GOOGLE_CERTS);
  if (!r.ok) throw new Error('certs ' + r.status);
  const j = await r.json();
  const m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  cache = { keys: j.keys || [], until: now + Math.min(+(m ? m[1] : 3600), 86400) * 1000 };
  return cache.keys;
}

// Returns the verified, lower-case email address, or throws.
export async function verifyGoogleIdToken(token, clientId, opts = {}) {
  const fetchFn = opts.fetch || fetch, now = opts.now || Date.now();
  if (!clientId) throw new Error('no client id');
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || token.length > 4096) throw new Error('bad token');
  const head = parsePart(parts[0]), claims = parsePart(parts[1]);
  if (head.alg !== 'RS256' || !head.kid) throw new Error('bad alg');
  const jwk = (await keys(fetchFn, now)).find(k => k.kid === head.kid);
  if (!jwk) throw new Error('unknown key');
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) throw new Error('bad signature');
  const t = Math.floor(now / 1000);
  if (!ISSUERS.includes(claims.iss)) throw new Error('bad issuer');
  if (claims.aud !== clientId) throw new Error('bad audience');
  if (!(claims.exp > t)) throw new Error('expired');
  if (claims.iat && claims.iat > t + 300) throw new Error('issued in the future');
  if (claims.email_verified !== true && claims.email_verified !== 'true') throw new Error('email not verified');
  const email = String(claims.email || '').toLowerCase();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) throw new Error('bad email');
  return email;
}
