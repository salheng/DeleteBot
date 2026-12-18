# DeleteBot

Static site. No build step, no backend, no storage. Brief: `~/Desktop/deletebot.txt`.

## Run it

    cd deletebot
    python3 -m http.server 8080 --bind 127.0.0.1
    open http://localhost:8080          # real page
    open "http://localhost:8080/?demo"  # demo with made-up companies

## Settings: `js/config.js`

| Setting | Default | |
|---|---|---|
| `GOOGLE_CLIENT_ID` | `''` | Paste your OAuth Web client ID. Authorised JavaScript origin: `http://localhost:8080`. |
| `SENDING_ENABLED` | `false` | Off: the whole journey runs and shows what would be sent. Nothing is sent and the send permission is never asked for. |
| `TEST_RECIPIENT` | `''` | If set, every email goes to this address instead of the company. Use it for the first real send test. |
| `LIMITED_MODE` | `false` | Asks for `gmail.metadata` only: full scan, no member numbers, no folder, no Check my replies. |
| `SCAN` / `PER_COMPANY` | `'fast'` / `20` | Fast: search Gmail per company on our list. `'full'` reads the newest `MAX_MESSAGES`. People can also tick the full scan on the start page. |
| `REVIEW_ADDRESS` | `''` | **Placeholder.** Our shared-replies address. Empty hides the "Help make DeleteBot better?" question. |
| `SERVICE_URL` | `''` | **Placeholder.** The summary and check-in service. Also replace `https://service.deletebot-placeholder.invalid` in the CSP in `index.html`. |
| `SUMMARY_DOMAIN` | `''` | **Placeholder.** Domain our summary is DKIM-signed with. Empty means the second visit uses Sent mail only. |

Google Cloud setup: create a project, enable the Gmail API, set the OAuth consent screen to Testing, add yourself as a test user, add scopes `gmail.readonly`, `gmail.send`, `gmail.labels` and `gmail.settings.basic`, then create a Web application client.

## Files

- `index.html`, `css/styles.css`: the demo's screens and CSS, plus the picker, sending, problem screens and footer.
- `js/lib.js`: grouping, matching, member numbers, email wording, MIME, the send queue. No DOM. Tested in Node.
- `js/gmail.js`: Gmail API (paging, limited parallel requests, retry on 429/5xx, body reading).
- `js/app.js`: first visit: screens, Google sign-in, share question, fast scan, references, DeleteBot folder, summary and check-in choices. The token is in memory only.
- `js/visit2.js`: second visit, "Check my replies": trusted summary or Sent-mail fallback, replies to +deletebot, sorting, follow-ups in the same thread, forwarding for people who share.
- `js/service.js`: the site's only call to our service (summary and check-ins). Sends the Google sign-in token and five fields per request.
- `service/`: Cloudflare Worker (not deployed). `src/service.js` logic, `src/jwt.js` checks Google's sign-in token, `src/ses.js` sends with Amazon SES, `src/store.js` D1, `schema.sql`, `wrangler.toml` (placeholders), `review-mailbox/cleanup.gs` the 7-day clean-up for the review mailbox.
- `js/demo.js`: made-up companies and a pretend inbox, used only with `?demo`.
- `data/companies.json`: 50 companies, 30 with a checked contact. See below.
- `privacy.html`, `terms.html`: drafts for legal review.
- `data/logos.json`: every company logo as a 72px WebP, in one file. Built by `tools/logos.js` from `logos/` (the source files, not served).

## Tests

    node --test tests/*.test.js        # 72 unit tests
    cd service && npm test             # 11 service tests (no install needed)
    # browser checks (needs playwright-core and a Chromium; edit EXE path in the file):
    node tests/browser/e2e.js          # BASE=http://localhost:8081/ to use another port

Demo: `?demo` for the first visit; press Check my replies in the demo for the second visit. `?demo=nosummary` shows the Sent-mail fallback.

## Company list

`privacyEmail` and `requestFormUrl` are only filled when we saw them on the company's own privacy page (`privacyPolicyUrl`, `checkedOn`). Endeavour's address was hidden by Cloudflare on the page; it was decoded from the page's own link. `domains` are sender domains for matching, not contacts, and weren't each verified.

20 companies are "found, but no contact yet", mostly because the site blocked our automated check or loaded by JavaScript only (Woolworths, BIG W, JB Hi-Fi, Officeworks, Qantas, Virgin, Jetstar, Optus, Flybuys and others). These need checking by hand in a browser. Search results suggest `privacy@woolworths.com.au`, but it isn't in the list because we couldn't see it on Woolworths' own page.

## Logos

140 of the 150 companies have a logo, from the DeleteBot research on Flashdrive (`DeleteBot-research-300-2026-12-15.zip`, `research/final300/logos`). Each company's `logo` in `companies.json` says where it came from (`source`, and `thirdParty` when it isn't the company's own site) and whether it needs a dark tile. The 10 without one show initials on a colour: AAMI, Amart, BCF, Catch, Dymocks, Event Cinemas, rebel, St.George, Supercheap Auto, Tripadvisor.

The page loads all logos in one file at the start, never one file per company: a request for `logos/kmart.png` would tell our server who the person deals with. To add or change one, put `<id>.png` or `<id>.svg` in `logos/`, set the company's `logo.file`, then:

    NODE_PATH=<folder with playwright-core> node tools/logos.js

## Security notes

- CSP allows only our files, `accounts.google.com/gsi`, `gmail.googleapis.com` and `oauth2.googleapis.com`. When hosted, also send it as a header, with `frame-ancestors 'none'`.
- Inbox text only reaches the page through `textContent`. Header values pass through `cleanHeader()` (no line breaks) and the recipient must pass `isEmail()`.
- No double sending: each company is sent at most once per page. Only emails Gmail clearly refused (4xx) can be retried; network errors and 5xx are marked "Not sure it went" and never resent.
- The token is revoked after sending, on Stop, on Disconnect, on errors and on "Wipe this page". The page says "access is gone" only when Google confirms it.
- No double sending: requests, follow-ups and forwards each go through a send queue keyed by reference. One follow-up per company per visit.
- After revoking, the page asks Google's tokeninfo whether the old token still works, and only then says "We checked".
- The summary is trusted only if the topmost `Authentication-Results` header is Gmail's (`mx.google.com;`) with `dkim=pass` for our exact domain, and From is our domain. Companies come from our list; links and addresses in the summary are never used.
- Our service never gets the Gmail token or email content. It accepts only the five fields per request, checked against our company IDs, and sends only to the address in a verified Google sign-in token. Logging is off in `wrangler.toml` and the code has no logging.

## Service: what it keeps

- `checkins`: email, date sent, which check-ins went, random unsubscribe code. Deleted after the day-30 email, on unsubscribe, or at 37 days at the latest.
- `send_counts`: daily rate limit keyed by an HMAC of day + email, deleted the next day.
- Amazon SES keeps no message content unless event publishing or archiving is turned on. Leave them off. It does keep sending metrics.

## After editing JS or CSS

Run `node tools/stamp.js`. It adds a content fingerprint to each script and stylesheet link (`js/app.js?v=3f9a1c2b`) so browsers load the new file. `tests/data.test.js` fails if a link is out of date.

## Hosting (Cloudflare Workers, static files)

`wrangler.jsonc` deploys the site as a Worker with static assets only (no server code) and turns on the `workers.dev` address. `.assetsignore` keeps everything that isn't the website (tests, `service/`, `tools/`, notes, local secrets) from being served. `_headers` adds security headers. Pushing to `main` redeploys. Add the live address to the Google OAuth client's Authorised JavaScript origins.
