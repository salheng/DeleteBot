/*
 * Sends one raw email with Amazon SES (API v2), signed with AWS Signature Version 4.
 * SES doesn't keep message content unless event publishing or archiving is set up. Don't set them up.
 */
const enc = new TextEncoder();
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}
async function sha256hex(data) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(data)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
const hex = a => [...a].map(b => b.toString(16).padStart(2, '0')).join('');

export async function signedRequest({ region, accessKeyId, secretAccessKey, host, path, body, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8), service = 'ses';
  const payloadHash = await sha256hex(body);
  const canonHeaders = 'content-type:application/json\nhost:' + host + '\nx-amz-date:' + amzDate + '\n';
  const signed = 'content-type;host;x-amz-date';
  const canon = ['POST', path, '', canonHeaders, signed, payloadHash].join('\n');
  const scope = day + '/' + region + '/' + service + '/aws4_request';
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256hex(canon)].join('\n');
  let k = await hmac('AWS4' + secretAccessKey, day);
  k = await hmac(k, region); k = await hmac(k, service); k = await hmac(k, 'aws4_request');
  const sig = hex(await hmac(k, toSign));
  return {
    'Content-Type': 'application/json', 'X-Amz-Date': amzDate,
    Authorization: 'AWS4-HMAC-SHA256 Credential=' + accessKeyId + '/' + scope + ', SignedHeaders=' + signed + ', Signature=' + sig
  };
}

export function sesMailer(env, fetchFn = fetch) {
  return async function send({ from, to, raw }) {
    const host = 'email.' + env.SES_REGION + '.amazonaws.com', path = '/v2/email/outbound-emails';
    const bytes = new TextEncoder().encode(raw);
    let bin = ''; for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const body = JSON.stringify({ FromEmailAddress: from, Destination: { ToAddresses: [to] }, Content: { Raw: { Data: btoa(bin) } } });
    const headers = await signedRequest({ region: env.SES_REGION, accessKeyId: env.SES_ACCESS_KEY_ID, secretAccessKey: env.SES_SECRET_ACCESS_KEY, host, path, body });
    const r = await fetchFn('https://' + host + path, { method: 'POST', headers, body });
    if (!r.ok) throw new Error('ses ' + r.status); // status only: never the message
    return true;
  };
}
