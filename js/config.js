/*
 * DeleteBot settings. This is the only file you should need to edit.
 */
window.DELETEBOT_CONFIG = Object.freeze({
  // >>> Paste your Google OAuth "Web application" client ID here. <<<
  // Authorised JavaScript origin must include http://localhost:8080
  GOOGLE_CLIENT_ID: '407528760650-d1o0gqhore6ear4ob8bobconr9dodkfm.apps.googleusercontent.com',

  // Keep this false. With it off, the whole journey runs and shows what
  // would have been sent, but nothing is sent. Turn it on yourself.
  SENDING_ENABLED: false,

  // For testing with sending on: if set, EVERY email goes to this address
  // instead of the company. Use an address you control.
  TEST_RECIPIENT: '',

  // Limited mode: Gmail's "metadata" permission only. DeleteBot reads senders, subjects
  // and dates, never what's inside, and can't search. So: full scan only, no member
  // numbers, no DeleteBot folder, and no "Check my replies". First visit only.
  LIMITED_MODE: false,

  // The scan has two steps. First, the companies on our list: one search each, then a few of their
  // emails (newest, oldest, newest account and order emails). Then every other sender in the background.
  // Emails read per company in the first step. Gmail's own count gives the total.
  PER_COMPANY: 3,

  // >>> PLACEHOLDER. Our team's address for shared replies. Leave '' to hide the
  // "Help make DeleteBot better?" question. Never a personal address.
  REVIEW_ADDRESS: '',

  // >>> PLACEHOLDER. Our small service for the summary and check-in emails, e.g.
  // 'https://api.example.com'. Leave '' until it exists. Also add it to the
  // Content-Security-Policy connect-src in index.html.
  SERVICE_URL: '',
  // >>> PLACEHOLDER. The domain our summary emails are sent and DKIM-signed from,
  // e.g. 'deletebot.example'. Used to trust the summary on the next visit.
  SUMMARY_DOMAIN: '',

  // How many of the most recent emails to look at.
  MAX_MESSAGES: 10000,
  // Full emails opened per matched company, to look for a member number.
  BODIES_PER_COMPANY: 2,
  // Requests to Gmail at the same time, and the most per second across all of them.
  CONCURRENCY: 8,
  REQUESTS_PER_SECOND: 35
});
