# DeleteBot: what's left

Ticked as each one is built and tested. Order follows the brief.
Last run: 108 unit tests, 229 browser checks, all passing (`node --test tests/*.test.js`; browser: `NODE_PATH=<playwright>/node_modules node tests/browser/e2e.js`).

## 1. Browser tests (done)
- [x] Update e2e for the share card on the scan screen and the new scan
- [x] Scan: counter, tiles, Stop scan says how far it got, never "complete"
- [x] Forgotten businesses: defaults, editable address, no-address rows can't send
- [x] 500 companies stay smooth (CPU throttled, no long tasks)
- [x] No network request names a company; HIBP request is the fixed URL only
- [x] Summary sent only after access removal; right sections for all sent / some failed / none sent / check-ins off

## 2. Check my replies (second visit)
- [x] Find the summary by all three subject lines from our sending address (DKIM pass only)
- [x] Read it with DBSummary.parse; match by reference to Sent, then by name to our list
- [x] Businesses not on our list: taken from the Sent request
- [x] Bounces (mailer-daemon / postmaster with a DB ref): "check their website" or "couldn't reach it"
- [x] Share card on the check screen
- [x] Follow-up wording for forgotten businesses
- [x] Update summary (kind 'update') sent after access removal, keeping refs and dates
- [x] Notice on the home page (done) and check screen

## 3. Demo second visit
- [x] Rebuild on FakeBox: requests, replies, new-format summary, a fake summary, a bounce
- [x] `?demo=nosummary` fallback still works

## 4. Service
- [ ] `/v1/ticket`: Google ID token to a short signed ticket bound to the email
- [ ] `/v1/summary` takes the ticket, company IDs or plain names (80 chars, no links), finish list
- [ ] Renders with DBSummary (HTML + plain text); links only from companies.json
- [ ] Rate limits kept; nothing logged; tests updated

## 5. Limited mode
- [ ] Works with the new scan screen and forgotten businesses (headers only)

## 5b. From the first real scan (15 Dec, ~63,000 emails)
- [x] One unreadable email or rejected search no longer stops the scan; on a real error every reader stops and the message says what Gmail reported
- [x] Signal reads run alongside the sender sweep, so the count moves from the start
- [ ] Job platforms (Greenhouse, Lever, SmartRecruiters, Workday, JobAdder) send for employers: group by the employer named in the email, not the platform
- [ ] Better names where the domain is short or an initialism (Vic, Imc, Rnmk, Syr, Uiowa): prefer the sender's display name
- [x] Clean up while scanning: our 50 Australian companies are checked first, then "Start cleaning up"; the full sweep continues and new finds are added at the bottom without moving anything
- [x] First real timing (15 Dec, ~63,000 emails): "Start cleaning up" at 1:30, full scan ~15 min
- [x] Sped up: first step reads ~6 emails per company with 8 readers (was up to 40 with 3); full sweep uses 8 readers (was 4)
- [x] Bulk senders (unsubscribe link, never written to, no known type) skip the newest/oldest reads: test mailbox 3,144 -> 2,143 calls
- [x] Searches include subdomains seen (e.kmart.com.au); "missed" count shows if any search still misses
- [x] Scan details panel (counts and times only, with Copy)
- [x] Script and style links carry a content fingerprint so browsers never mix old and new code (run `node tools/stamp.js` after edits; a test fails if you forget)
- [x] Second real run (15 Dec, 62,999 emails): step 1 15 s (was 90 s); step 2 951 s for only 3,033 requests (~3/s) because 42 slow-downs halved the speed and it never recovered. 812 senders, 318 bulk, 0 missed searches.
- [x] Speed now climbs back after slow-downs (+3/s per 10 accepted requests, up to the limit); panel shows Gmail's reasons and the slowest speed
- [x] Third real run (15 Dec): step 2 519 s, 255 slow-downs (all rateLimitExceeded), averaged ~6 requests/s
- [x] Bursts of complaints count once; speed settles under a learned ceiling that edges up after clean runs
- [x] Step 1: 150 companies (100 AU, 50 global; the 100 new ones have no checked contact yet), 4 reads per company, member-number lookups in parallel
- [x] Quick rules (6), sticky scan bar with loading circle, rows as "They keep / Ask them to delete / They may keep by law" tag lines
- [x] Fourth real run (15 Dec): step 1 191 s (150 companies, ~900 requests), step 2 654 s; learned ceiling sank to 6/s and made it slower than run 3. Every run averages ~5-6 requests/s after the first burst.
- [x] Ceiling removed (back to run 3's halve-and-recover, bursts count once); Gmail's "Retry after" time is honoured; panel shows time paused and Gmail's message
- [x] Step 1: 2 account + 2 order emails, 2 full emails for member numbers; list opens after the first 40 companies or 20 s, the rest are added at the bottom
- [x] Fifth real run (15 Dec): 609 s total (step 1 96 s, step 2 512 s), 3,740 requests, 184 s paused. Gmail's message: quota "Units per minute per user" ('Total Query Cost'). Speed is capped by that quota, so only fewer requests help.
- [x] Sender first/last dates from message ids, used only after ids match real dates (40+ checked, 97%+ within 2 days). Could save up to ~980 reads on the real mailbox.
- [ ] Sixth run: send the panel. Target 5 minutes.
- [x] Quota checked: 6,000 units per minute per user (was 15,000). 6,000 is the most allowed without a billing account.
- [x] Speed test at ?bench: measures units per header read, small search and big search (about 4 minutes, counts only)
- [x] Speed test 1: header reads about 19 units each; searches about 6 (never refused). Reads are the cost: ~2,435 reads x 19 + 1,305 searches x 6 = ~54,000 units = ~9 min at 6,000/min.
- [x] Step 1: 3 emails per company + 1 account + 1 order email (was up to 8 reads). Panel splits step 2 reads by purpose and estimates units.
- [ ] Speed test 2 (?bench again): which read types are cheaper (From only, minimal, whole thread)
- [ ] Next scan: send the panel (shows whether message-id dating kicked in)
- [ ] Decide: link a billing account to ask for a higher quota (your call)
- [ ] Check privacy contacts for the 100 new companies on their own sites

## 6. Smaller gaps
- [x] Bounced address: let the person change it next visit
- [ ] "Finish these yourself" in the summary email (server side)

## 7. Docs
- [ ] README and privacy page: HIBP, forgotten businesses, ticket, what each provider keeps

## 8. Seeding script
- [ ] Loads made-up emails into a test Gmail with gmail.insert (written, not run)

## 9. Other email providers
- [x] Outlook scan through Microsoft Graph, in the browser: Microsoft sign-in in a pop-up (code + PKCE, no secret, no refresh token), token in memory only
- [x] Permissions: User.Read and Mail.Read at sign-in, Mail.Send only when the person presses Send
- [x] Lists the mailbox once (1,000 per request) and answers the scan's searches from that list; unsubscribe header checked once per sending address; attachment names only for sent emails with attachments; a few full emails per company for member numbers
- [x] Sending through Graph, with the same no-double-sending queue
- [x] Microsoft can't revoke tokens: the page drops its copy, says it runs out on its own (within 90 minutes) and links to account.microsoft.com/privacy/app-access and myapplications.microsoft.com
- [x] Yahoo, iCloud and others: no scan (IMAP-only, would need a relay server that sees email content). The picker has "Send them with": Gmail, Outlook.com, Yahoo Mail or My email app, guessed from the address
- [x] Unit tests (tests/outlook.test.js) and browser checks (tests/browser/outlook-e2e.js) with a pretend Graph
- [ ] Outlook DeleteBot folder: make it with mail folders and an inbox rule
- [ ] Summary and check-ins on Outlook: the service needs a Microsoft ID token path (it only checks Google's now)
- [ ] Check my replies on Outlook: the summary trust check relies on Gmail's Authentication-Results header
- [ ] Test on a real Outlook.com mailbox and a real Microsoft 365 work or school mailbox
- [ ] Microsoft publisher verification

## 10. One-go emails from each company's own policy (18 Dec)
- [x] Read all 150 privacy policies with an automated reader: 70 read, 80 blocked (403/429/bot checks/JS-only). Record: research/policies-2026-12-18.json
- [x] 15 new confirmed contacts (Woolworths, Zip, Gumtree, Linkt, Red Energy, MECCA, Macquarie, Up, IKEA, Dropbox, Netflix, Strava, Airbnb, Snapchat, PlayStation) and 9 request forms (LinkedIn, Snapchat, Pinterest, Disney+, Dropbox, Tinder, Hinge, Steam, PlayStation): 51 of 150 could then be contacted (was 30)
- [x] Playbook per company: linked programs on the same record (never sister companies on our list), what it says it keeps by law, how it confirms identity
- [x] Email adds: linked programs, "keep only what the law requires", treat this email as your form request (email + form companies), confirm it's me by a code or link to this address, not ID documents
- [x] 5 delete-it-yourself links (Spotify, Dropbox, Strava, Snapchat, LinkedIn), not tried by us, so the site says "may be faster"
- [x] Tests: 7 new unit tests (every email under 2,000 characters as a mail link, no em dashes, no ID words)
- [x] Second pass: Ray White, Nintendo, Nike addresses; BIG W and Boost Mobile from their group policies; carsales and Microsoft forms; Snug, Australia Post, ING confirmed word for word. 57 of 150 can now be contacted
- [x] CommBank: myprivacyrequest@cba.com.au is for UK and EEA residents only, so it was removed. CommBank now shows as "no contact yet"
- [ ] Check by hand in a browser (sites refuse automated readers): about 65 companies, listed in research/policies-2026-12-18.json ("blocked": true, not in round2)
- [ ] One look each to confirm (address seen only in a summary, past the reader's limit): Cotton On, Country Road, Aussie Broadband, Spotify, Discord, Pinterest, Zoom, Samsung, Bumble, Canva, Booking.com (round2.stillSummaryOnly)
- [ ] Super Retail Group (rebel, Supercheap Auto, BCF): the privacy email on superretailgroup.com.au/privacy is hidden by Cloudflare; read it in a browser
- [ ] Lawyer check of the new lines (keeps by law, verification, form wording)

## 11. Smaller fixes found while testing on prod (18 Dec)
- [x] DeleteBot folder failed on the live site: Gmail answers the filter list with 204 and no body when an account has no filters yet, and we read that as an error. Fixed; the pretend Gmail in the tests now does the same. The dialog also shows Gmail's reason and the step
- [ ] Flaky unit test: "with Gmail-style ids, dates come from the ids once proven" fails about 1 run in 5

## 12. Real sending (18 Dec)
- [x] TEST_RECIPIENT is '' so emails go to the companies' privacy addresses (45 companies have one)
- [x] Email rewritten: request first, a "My details" block (name, account email, member number), one sentence listing what to delete, brand named in the body (BIG W shares Woolworths' mailbox, Boost shares Telstra's). Plain ASCII, no links, longest 1,037 characters
- [x] Body sent as quoted-printable, not base64 (spam filters score base64 plain text as disguised)
- [ ] Lawyer or privacy group to read the wording before public launch (brief, section 6)
- [ ] First real replies: note what companies ask for in playbook.usuallyAsksFor

## 13. Address checks before sending (18 Dec)
The first real run sent 180 emails; about 48 went to addresses nobody reads (no-reply, tracking codes, other companies' software, two personal Gmail boxes).
- [x] `DBFind.contactFor`: every found business is ready, check (shown with the reason, never selected for the person) or blocked
- [x] Blocks no-reply anywhere in the name, tracking and relay addresses, placeholder domains, and about 60 platform domains (recruiting, survey, mailing, booking software)
- [x] Check, not selected: staff addresses not written to in 2 years, bulk-only senders, mail-sending hosts, government, personal mailboxes
- [x] Same business under two web addresses is offered once
- [x] At most 25 emails per run (`MAX_EMAILS_PER_RUN`)
- [x] `data/contacts.json`: 26 privacy contacts read on the organisations' own pages (recruiters, universities, lenders). Built by `tools/build-contacts.js` from `research/contacts-2026-12-18.json`
- [ ] 19 of the 52 researched pages block automated reading and need a look in a browser; 3 are held back (reasons in the research file)
- [ ] Past bounces: search the mailbox for delivery failures before sending, and read new ones in Check my replies
- [ ] Platform rows: name the real business ("Wesfarmers, via LiveHire") and look it up
- [ ] Businesses that only take a web form: show the form link on the row
- [ ] Open directory (datarequests.org, CC0, 3,090 companies) is Europe-focused: 4 of 179 organisations in the run. Useful as leads for hand-checks, not for sending

## Waiting on you
- [ ] Microsoft app registration (Entra) and its client ID for MICROSOFT_CLIENT_ID
- [ ] Test Outlook accounts: one Outlook.com or Hotmail, one Microsoft 365 work or school
- [ ] Review address, domain, sending address, DNS, test Gmail accounts
- [ ] Approve costs: Amazon SES (about US$0.10 per 1,000 emails), Cloudflare (likely free; paid plan US$5/month)
- [ ] Time a scan on a real inbox
- [ ] Hand-check fasterRoute links and Australian breach notices (official sources only)
- [ ] Lawyer check of the forgotten-business wording
- [ ] OK to start the no-Gmail version
