/*
 * Microsoft sign-in for DeleteBot, in a pop-up. Authorisation code with PKCE, as Microsoft requires for
 * browser apps. No client secret, no refresh token (we never ask for offline_access), nothing stored.
 *
 * The pop-up comes back to ms-done.html on our own site, a blank page with no script. This page
 * reads the code from the pop-up's address, closes it, and swaps the code for an access token.
 * The token is returned to the caller and kept in memory only.
 *
 * Microsoft has no way for an app to cancel an access token early. It stops working on its own
 * (within 60 to 90 minutes). The app tells people this plainly and links to where they can
 * remove DeleteBot from their Microsoft account.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MsLogin = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0/';
  var PERMISSIONS_PERSONAL = 'https://account.microsoft.com/privacy/app-access';
  var PERMISSIONS_WORK = 'https://myapplications.microsoft.com';

  function b64url(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function random(n) { var b = new Uint8Array(n); crypto.getRandomValues(b); return b64url(b); }
  function challengeFor(verifier) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)).then(function (h) { return b64url(new Uint8Array(h)); });
  }
  function fail(type, message, detail) { var e = new Error(message || type); e.type = type; e.detail = detail || ''; return e; }

  // Plain-English reason for an error Microsoft sent back. Never shows Microsoft's own text to people.
  function explain(code, description) {
    var d = String(description || '');
    if (/AADSTS(90094|90095|50105|53003)/.test(d) || /admin/i.test(d)) return 'admin';
    if (code === 'access_denied' || /AADSTS65004|consent/i.test(d)) return 'denied';
    if (code === 'interaction_required' || code === 'login_required') return 'denied';
    return 'other';
  }

  function redirectUri() { return new URL('ms-done.html', location.href.split(/[?#]/)[0]).href; }

  /*
   * opts: { clientId, scopes: 'Mail.Read User.Read', loginHint, selectAccount }
   * Must be called straight from a button press, so the browser allows the pop-up.
   * Resolves { accessToken, expiresIn, scope }. Rejects with err.type:
   *  busy (a sign-in is already open; nothing to show), popup_blocked, popup_closed, denied, admin, state, token, timeout, other
   */
  var inFlight = null;
  function signIn(opts) {
    if (inFlight) { var busy = fail('busy'); busy.message = ''; return Promise.reject(busy); } // nothing to tell people
    var popup = window.open('', 'deletebot-microsoft', 'width=520,height=680,menubar=no,toolbar=no');
    if (!popup) return Promise.reject(fail('popup_blocked'));
    try { popup.document.title = 'Microsoft sign-in'; } catch (e) { /* fine */ }
    var verifier = random(48), state = random(24), redirect = redirectUri();
    var flow = challengeFor(verifier).then(function (challenge) {
      // The answer comes back in the address's # part: browsers never send that to a server, so the code
      // stays out of every server log, and it survives a redirect (e.g. /ms-done.html to /ms-done).
      var q = new URLSearchParams({
        client_id: opts.clientId, response_type: 'code', redirect_uri: redirect, response_mode: 'fragment',
        scope: opts.scopes, state: state, code_challenge: challenge, code_challenge_method: 'S256'
      });
      if (opts.loginHint) q.set('login_hint', opts.loginHint);
      if (opts.selectAccount) q.set('prompt', 'select_account');
      popup.location.href = AUTHORITY + 'authorize?' + q.toString();
      return waitForRedirect(popup, redirect);
    }).then(function (params) {
      if (params.get('state') !== state) throw fail('state', 'The sign-in reply didn’t match. Nothing was shared.');
      if (params.get('error')) {
        var why = explain(params.get('error'), params.get('error_description'));
        throw fail(why, '', params.get('error'));
      }
      var code = params.get('code');
      if (!code) throw fail('other');
      return fetch(AUTHORITY + 'token', {
        method: 'POST', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: opts.clientId, grant_type: 'authorization_code', code: code, redirect_uri: redirect, code_verifier: verifier, scope: opts.scopes }).toString()
      }).catch(function () { throw fail('token', 'We couldn’t reach Microsoft.'); });
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok || !body.access_token) throw fail(explain(body.error, body.error_description) === 'admin' ? 'admin' : 'token', '', body.error);
        // Keep only what we need. Anything else Microsoft sent (ID token, refresh token) is dropped here.
        return { accessToken: body.access_token, expiresIn: +body.expires_in || 3600, scope: String(body.scope || '') };
      });
    }, function (err) { try { if (!popup.closed) popup.close(); } catch (e) { /* fine */ } throw err; });
    inFlight = flow;
    var done = function () { if (inFlight === flow) inFlight = null; };
    flow.then(done, done);
    return flow;
  }

  // Is this address our blank return page? Same site and path, with or without '.html'
  // (some hosts redirect /ms-done.html to /ms-done).
  function isReturn(href, redirect) {
    var u, r;
    try { u = new URL(href); r = new URL(redirect); } catch (e) { return false; }
    if (u.origin !== r.origin) return false;
    var bare = r.pathname.replace(/\.html$/, '');
    return u.pathname === r.pathname || u.pathname === bare || u.pathname === bare + '/';
  }
  // The answer from the return address: the # part (fragment mode), or the ? part as a fallback.
  function answerFrom(href) {
    var u = new URL(href);
    var hash = new URLSearchParams(u.hash.replace(/^#/, ''));
    return hash.has('state') || hash.has('code') || hash.has('error') ? hash : u.searchParams;
  }

  // Polls until the pop-up is back on our own site (readable), then takes the answer from its address.
  function waitForRedirect(popup, redirect) {
    return new Promise(function (resolve, reject) {
      var started = Date.now();
      var timer = setInterval(function () {
        try {
          if (popup.closed) { clearInterval(timer); return reject(fail('popup_closed')); }
          if (Date.now() - started > 10 * 60000) { clearInterval(timer); try { popup.close(); } catch (e) { /* fine */ } return reject(fail('timeout')); }
          var href = '';
          try { href = popup.location.href; } catch (e) { return; } // still on Microsoft's site
          if (!href || !isReturn(href, redirect)) return;
          clearInterval(timer);
          var params = answerFrom(href);
          try { popup.location.replace('about:blank'); popup.close(); } catch (e) { /* fine */ }
          resolve(params);
        } catch (e) { clearInterval(timer); reject(fail('other')); }
      }, 150);
    });
  }

  function hasScope(granted, name) {
    return String(granted || '').split(/\s+/).some(function (s) { return s.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase() === name.toLowerCase(); });
  }

  return {
    signIn: signIn, hasScope: hasScope, explain: explain, redirectUri: redirectUri, isReturn: isReturn, answerFrom: answerFrom,
    PERMISSIONS_PERSONAL: PERMISSIONS_PERSONAL, PERMISSIONS_WORK: PERMISSIONS_WORK
  };
});
