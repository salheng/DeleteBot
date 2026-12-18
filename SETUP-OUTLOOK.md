# Setting up Outlook for DeleteBot

Do these in order. Tell Claude when you finish each step, or if a screen doesn't match.

## 1. Remove the spare Google secret (2 minutes)

`~/Desktop/accdelete/deletebot/config.js` (the project folder, not `js/config.js`) holds your Google client secret. DeleteBot doesn't use it.

- Not needed anywhere else: delete the file.
- If it might have been shared: also delete the secret in Google Cloud console → APIs & Services → Credentials → your OAuth client. The client ID keeps working.

## 2. Register DeleteBot with Microsoft (about 10 minutes)

1. Go to **entra.microsoft.com** and sign in.
   - Use your SyncPay work account if SyncPay uses Microsoft 365. Publisher verification (step 7) needs a work account, and moving the app later means a new client ID.
   - Only a personal Outlook.com account? Microsoft may say you need a "tenant". The free Azure sign-up at azure.microsoft.com creates one (it asks for a card to confirm who you are; registering an app is free).
2. **Applications** → **App registrations** → **New registration**.
3. Fill in:
   - Name: `DeleteBot`
   - Supported account types: **Accounts in any organizational directory (Any Microsoft Entra ID tenant, Multitenant) and personal Microsoft accounts**
   - Redirect URI: platform **Single-page application (SPA)** (not "Web"), `http://localhost:8080/ms-done.html`
4. Press **Register**.
5. Copy the **Application (client) ID** from the overview page. It isn't secret. Send it to Claude.
6. **API permissions** → **Add a permission** → **Microsoft Graph** → **Delegated permissions** → tick **Mail.Read** and **Mail.Send** → **Add permissions**. `User.Read` is usually already there.
   - Don't press "Grant admin consent".
7. Don't create a client secret or certificate.

## 3. Test mailbox

- Best: a fresh Outlook.com account with some real shop emails in it.
- Also fine: your own Outlook mailbox (read-only while sending is off).
- If you have a Microsoft 365 work account, test that too.
- Microsoft has no test-user list and no 100-user cap. People see an "unverified" note until step 7.

## 4. First real scan, sending off

1. Start the site:
   ```
   cd ~/Desktop/accdelete/deletebot
   python3 -m http.server 8080 --bind 127.0.0.1
   ```
2. Open **http://localhost:8080** (`localhost`, not `127.0.0.1`).
3. **Connect Outlook**, sign in, allow reading email.
4. When the scan ends, note: how long it took and roughly how many emails; whether the companies look right; open **Scan details** at the bottom and press **Copy** (counts only).
5. **Start cleaning up** → **Review and send**. It should say "Show what would be sent". Nothing is sent.
6. Press **Disconnect Outlook** and check the message reads well.
7. Send Claude the timing, the scan details text and anything that looked wrong.

## 5. First real send, to yourself only

1. Give Claude a test address you control (ideally a different mailbox). Claude sets `TEST_RECIPIENT` to it and `SENDING_ENABLED: true` in `js/config.js` (or you edit those two lines).
2. Reload, scan, keep 2 or 3 companies, press **Send**, allow sending.
3. Check:
   - the emails arrive at the test address, with a `[DB-XXXXX]` reference in the subject and the right text;
   - they're in the scanned account's **Sent Items**;
   - **replying to one goes back to the scanned account** (Microsoft doesn't document Reply-To handling, so this matters);
   - the done screen explains the 90-minute key and its links work.
4. Claude sets `SENDING_ENABLED` back to `false`.

## 6. Picker links (5 minutes)

1. **Use Yahoo, iCloud or something else? Pick companies yourself**.
2. Enter a Yahoo address, pick a company, go to the end.
3. While signed in to Yahoo, press **Open in Yahoo Mail**: are the address, subject and text filled in?
4. Repeat with an Outlook.com and a Gmail address if you can.
5. Tell Claude which links worked.

## 7. Before going public

1. Live address: in Entra → your app → **Authentication** → Single-page application → **Add URI** → `https://<live address>/ms-done.html` (keep the `.html`). Also add the live address to Google's Authorised JavaScript origins. Pushing to `main` redeploys, so check with Claude first.
2. Publisher verification (so work and school accounts aren't blocked):
   - join the free **Microsoft AI Cloud Partner Program** to get a partner ID;
   - set a **publisher domain** you own (e.g. `syncpay.au`) under **Branding & properties**, and prove you own it;
   - enter the partner ID under **Publisher verification**, signed in with your work account.
3. Have a lawyer or privacy group read the email wording and the privacy page.
