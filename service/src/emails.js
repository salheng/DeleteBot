// Our three emails: summary, 7-day check-in, 30-day check-in. Plain text plus a fixed HTML layout.
import DB from '../../js/lib.js';
import { escHtml } from './mime.js';

const WRAP = (inner) => '<!DOCTYPE html><html lang="en-AU"><body style="margin:0;background:#eef1f0;font-family:Arial,Helvetica,sans-serif;color:#111">' +
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">' +
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border:1px solid #d6dcda;border-radius:8px">' +
  '<tr><td style="padding:24px">' + inner + '</td></tr></table></td></tr></table></body></html>';
const ASK = { strip: 'Strip it back', delete: 'Delete everything', guest: 'Delete everything (guest checkout)' };
const STATUS = { sent: 'Sent', failed: 'Not sent', unsure: 'Not sure it went' };

// items are already checked. Names come from our own company list.
export function summaryEmail(items, companies, siteUrl) {
  const s = DB.formatSummary(items, companies);
  const byId = Object.fromEntries(companies.map(c => [c.id, c]));
  const rows = items.map(it => '<tr><td style="padding:10px 0;border-top:1px solid #e3e7e5"><strong>' + escHtml(byId[it.companyId].name) + '</strong><br>' +
    '<span style="color:#444;font-size:14px">' + escHtml(ASK[it.ask]) + ' &middot; ' + escHtml(it.date) + ' &middot; ' + escHtml(it.ref) + ' &middot; ' + escHtml(STATUS[it.status]) + '</span></td></tr>').join('');
  const html = WRAP('<h1 style="font-size:22px;margin:0 0 12px">' + escHtml(s.subject) + '</h1>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' + rows + '</table>' +
    '<p style="font-size:15px;line-height:1.5">Replies go to your DeleteBot folder in Gmail. To check them, go to DeleteBot and press Check my replies.</p>' +
    '<p><a href="' + escHtml(siteUrl) + '" style="display:inline-block;background:#111;color:#fff;padding:12px 18px;border-radius:6px;text-decoration:none;font-weight:bold">Go to DeleteBot</a></p>' +
    '<pre style="font-size:11px;color:#666;white-space:pre-wrap">' + escHtml(s.text.slice(s.text.indexOf('--- DeleteBot list v1 ---'))) + '</pre>');
  return { subject: s.subject, text: s.text, html, count: s.count };
}

export function checkinEmail(day, siteUrl, unsubUrl) {
  const subject = day === 7 ? 'It’s been a week. Have the companies replied?' : 'It’s been 30 days since your DeleteBot requests';
  const lead = day === 7 ? 'A week ago you asked some companies to delete your data. Some may have replied, and some set a deadline to confirm.' :
    'It’s been 30 days since you asked companies to delete your data. If a company hasn’t replied, you can chase them up, and DeleteBot explains how to complain to the privacy regulator.';
  const link = siteUrl + (siteUrl.includes('?') ? '&' : '?') + 'check';
  const text = lead + '\n\nCheck my replies: ' + link + '\n\n' + (day === 30 ? 'This is our last email. We’ve now deleted your email address from our list.\n\n' : '') +
    'Stop these emails: ' + unsubUrl + '\n';
  const html = WRAP('<p style="font-size:16px;line-height:1.5;margin-top:0">' + escHtml(lead) + '</p>' +
    '<p><a href="' + escHtml(link) + '" style="display:inline-block;background:#111;color:#fff;padding:12px 18px;border-radius:6px;text-decoration:none;font-weight:bold">Check my replies</a></p>' +
    (day === 30 ? '<p style="font-size:14px;color:#444">This is our last email. We’ve now deleted your email address from our list.</p>' : '') +
    '<p style="font-size:13px;color:#555"><a href="' + escHtml(unsubUrl) + '" style="color:#555">Stop these emails</a></p>');
  return { subject, text, html };
}
