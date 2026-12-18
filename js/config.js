/*
 * DeleteBot settings. This is the only file you should need to edit.
 */
window.DELETEBOT_CONFIG = Object.freeze({
  // >>> Paste your Google OAuth "Web application" client ID here. <<<
  // Authorised JavaScript origin must include http://localhost:8080
  GOOGLE_CLIENT_ID: '407528760650-d1o0gqhore6ear4ob8bobconr9dodkfm.apps.googleusercontent.com',

  // >>> Paste your Microsoft app's "Application (client) ID" here, for Outlook. <<<
  // Register it in Microsoft Entra: "Accounts in any organizational directory and personal
  // Microsoft accounts", platform "Single-page application", redirect URI
  // http://localhost:8080/ms-done.html. Delegated permissions: User.Read, Mail.Read, Mail.Send.
  MICROSOFT_CLIENT_ID: '',
  // Most Outlook emails to list (newest first). Listing is cheap: 1,000 per request.
  MAX_OUTLOOK_MESSAGES: 1000000,

  // On: emails are really sent, from the person's own mailbox, to each company's privacy address.
  // Off: the whole journey runs and shows what would have been sent, but nothing is sent.
  SENDING_ENABLED: true,

  // For testing: if set, EVERY email goes here instead of the company.
  // 'self' = the address you sign in with (its +deletebot form, so it lands in the DeleteBot folder).
  // '' = emails go to the real companies.
  TEST_RECIPIENT: '',

  // The most emails one run will send. A burst from one mailbox, with bounces coming back, gets accounts limited.
  MAX_EMAILS_PER_RUN: 25,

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
