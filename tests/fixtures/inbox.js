// A made-up mailbox for tests: planted old businesses, current ones, friends, and lots of newsletters.
// Every name, address and business here is invented.
const DAY = 864e5;

function buildInbox(now, opts = {}) {
  const user = { name: 'Alex Nguyen', email: 'alex@example.com' };
  const me = '"Alex Nguyen" <alex@example.com>';
  const msgs = [];
  let n = 0;
  const at = iso => Date.parse(iso + 'T10:00:00Z');
  function add(m) { msgs.push(Object.assign({ id: 'm' + (n++), to: me, cc: '', subject: '', body: '', attachments: [] }, m)); }
  function recv(from, subject, date, extra) { add(Object.assign({ from, subject, date }, extra)); }
  function sent(to, subject, date, extra) { add(Object.assign({ from: me, to, subject, date, sent: true }, extra)); }

  // On our list
  for (let i = 0; i < 30; i++) recv('Kmart <news@e.kmart.com.au>', i === 29 ? 'Welcome to Kmart' : 'Big sale', now - (3 + i * 5) * DAY, { unsub: i !== 29, body: 'Your member number: KM 1234 5678' });
  for (let i = 0; i < 5; i++) recv('Coles <orders@coles.com.au>', 'Your order has shipped', now - (900 + i) * DAY, { body: 'Paid with Visa ending 4242' });
  recv('Telstra <noreply@telstra.com>', 'Your bill', now - 4 * DAY, { body: 'Account number: 4111 1111 1111 1111' });

  // 1. Rental application, March 2016, turned down. Licence, payslip and bank statement sent.
  recv('Harbourside Realty <rentals@harbourside-realty.com.au>', 'Open for inspection: 12 Smith St', at('2016-03-02'));
  sent('Harbourside Realty <rentals@harbourside-realty.com.au>', 'Rental application - 12 Smith St', at('2016-03-04'), { attachments: ['drivers licence.pdf', 'payslip feb.pdf', 'bank statement.pdf'] });
  recv('Harbourside Realty <rentals@harbourside-realty.com.au>', 'Rental application received - 12 Smith St', at('2016-03-04'));
  recv('Jess Tran <jess.tran@harbourside-realty.com.au>', 'Your rental application was unsuccessful', at('2016-03-11'));

  // 2. Mortgage broker, 2018, didn't go ahead.
  recv('Sam Lee <sam.lee@clearpath-mortgages.com.au>', 'Pre-approval: documents needed', at('2018-06-01'), { cc: 'Clearpath Admin <admin@clearpath-mortgages.com.au>' });
  sent('Sam Lee <sam.lee@clearpath-mortgages.com.au>', 'Re: Pre-approval: documents needed', at('2018-06-03'), { cc: 'admin@clearpath-mortgages.com.au', attachments: ['payslips.pdf', 'bank statements 2018.pdf', 'passport.pdf'] });
  recv('Sam Lee <sam.lee@clearpath-mortgages.com.au>', 'Your pre-approval', at('2018-06-20'));

  // 3. Old employer: payslips 2014 to 2016.
  for (let i = 0; i < 24; i++) recv('Brightworks Payroll <payroll@brightworks.com.au>', 'Your payslip for period ' + (i + 1), at('2014-07-01') + i * 30 * DAY);
  sent('Jane Park <jane.park@brightworks.com.au>', 'Leave request', at('2015-09-01'));
  recv('Brightworks HR <hr@brightworks.com.au>', 'Separation certificate', at('2016-07-15'));

  // 4. Recruiter, 2015, unsuccessful. Resume sent.
  recv('Talentbridge Recruitment <consultant@talentbridge.com.au>', 'Your application for Junior Analyst', at('2015-02-10'));
  sent('Talentbridge Recruitment <consultant@talentbridge.com.au>', 'Resume for Junior Analyst role', at('2015-02-11'), { attachments: ['Alex Nguyen resume.pdf'] });
  recv('Talentbridge Recruitment <consultant@talentbridge.com.au>', 'Interview: Junior Analyst', at('2015-02-20'));
  recv('Talentbridge Recruitment <consultant@talentbridge.com.au>', 'Junior Analyst: unsuccessful', at('2015-03-05'));

  // 5. Past hotel stay, 2019.
  recv('Seabreeze Hotel <reservations@seabreezehotel.com.au>', 'Booking confirmation', at('2019-01-03'));
  recv('Seabreeze Hotel <reservations@seabreezehotel.com.au>', 'Your stay is coming up', at('2019-01-10'));

  // 6. Current landlord (agent): rent receipts and a routine inspection this year.
  for (let i = 0; i < 12; i++) recv('Northgate Property <pm@northgateproperty.com.au>', 'Rent receipt', now - (10 + i * 30) * DAY);
  recv('Northgate Property <pm@northgateproperty.com.au>', 'Routine inspection notice', now - 20 * DAY);

  // 7. Doctor
  for (let i = 0; i < 6; i++) recv('Parkview Medical Clinic <reception@parkviewmedical.com.au>', 'Appointment reminder', now - (30 + i * 90) * DAY);

  // 8. A rental application turned down two years ago (for the default-choice check).
  sent('Oakfield Realty <leasing@oakfieldrealty.com.au>', 'Rental application for Unit 4', now - 800 * DAY, { attachments: ['licence.jpg'] });
  recv('Oakfield Realty <leasing@oakfieldrealty.com.au>', 'Rental application unsuccessful', now - 790 * DAY);

  // People: never businesses
  for (let i = 0; i < 6; i++) recv('Sam Nguyen <sam.nguyen@gmail.com>', 'Lunch?', now - (i * 40 + 1) * DAY);
  sent('Sam Nguyen <sam.nguyen@gmail.com>', 'Re: Lunch?', now - 2 * DAY);
  recv('Priya <priya.r@outlook.com>', 'Photos from the weekend', now - 100 * DAY);

  // A small business on Gmail: not sure.
  recv("Joe's Plumbing <joesplumbing.services@gmail.com>", 'Quote for hot water system', now - 600 * DAY);
  sent("Joe's Plumbing <joesplumbing.services@gmail.com>", 'Re: Quote for hot water system', now - 599 * DAY);

  // A no-reply only business
  recv('Swiftpark <no-reply@swiftpark.com.au>', 'Your parking receipt', now - 1500 * DAY);

  // Chats and drafts must be ignored.
  add({ from: me, to: me, subject: 'draft', date: now - DAY, draft: true });

  // Noise: many newsletter senders.
  const senders = opts.newsletters == null ? 300 : opts.newsletters;
  const per = opts.perNewsletter || 10;
  for (let s = 0; s < senders; s++) for (let i = 0; i < per; i++) recv('Shop ' + s + ' <news@mail.shop' + s + '-store.com.au>', 'Deals this week', now - (s + i * 37) * DAY, { unsub: true });

  return { user, messages: msgs };
}

module.exports = { buildInbox, DAY };
