/*
 * DEMO MODE ONLY. Every company, person, address and number here is invented.
 * Used when the page is opened with ?demo. It runs the real matching and
 * email code against a pretend inbox. Nothing is sent and Google is never contacted.
 */
(function () {
  'use strict';
  var DAY = 864e5, now = Date.now();
  var USER = { name: 'Alex Nguyen', email: 'alex.nguyen@example.com' };

  function co(id, name, type, opts) {
    return Object.assign({
      id: id, name: name, type: type, domains: [id + '.example'],
      privacyEmail: 'privacy@' + id + '.example', privacyPolicyUrl: 'https://' + id + '.example/privacy',
      checkedOn: null, deletePageUrl: null, requestFormUrl: null, requestMethod: 'email',
      sensitive: false, warning: '', demo: true
    }, opts);
  }

  var COMPANIES = [
    co('perkpile', 'PerkPile Rewards', 'Loyalty program', { warning: 'You could miss birthday offers and personalised deals.' }),
    co('harvestlane', 'Harvest Lane Grocers', 'Supermarket', { warning: "You'll need to enter your card again next time you order online." }),
    co('boltshed', 'Boltshed Hardware', 'Hardware store', { warning: 'Save any receipts you need for returns or warranty first.' }),
    co('loopline', 'Loopline Mobile', 'Phone and internet', { warning: "Check your bill payment method first so your service isn't interrupted." }),
    co('skyhop', 'Skyhop Airways', 'Airline', { warning: "Wait until after any trip you've already booked." }),
    co('threadhouse', 'Threadhouse Social', 'Online fashion', { warning: 'Closing the account loses any store credit.' }),
    co('marlowefinch', 'Marlowe & Finch', 'Department store', { warning: 'Closing the account loses any points or store credit.' }),
    co('ironyard', 'Ironyard Gym', 'Gym', { warning: 'Make sure your membership is cancelled first, or billing may continue.' }),
    co('sliceparade', 'Slice Parade Pizza', 'Food delivery', { warning: 'Closing the account loses any vouchers.' }),
    co('voltcave', 'Voltcave Electronics', 'Electronics store', { warning: 'Save any receipts you need for warranty first.' }),
    co('deskdot', 'Desk & Dot', 'Office supplies', { warning: 'Save any receipts you need for tax first.' }),
    co('ticketmoth', 'Ticketmoth', 'Event tickets', { warning: "Wait until after any event you've already booked." }),
    co('formfold', 'Formfold Tickets', 'Event tickets', { privacyEmail: null, requestMethod: 'web form', requestFormUrl: 'https://formfold.example/privacy-request', warning: "Wait until after any event you've already booked." }),
    co('banksia', 'Banksia Mutual Bank', 'Bank', { sensitive: true, warning: 'Banks must keep many records by law, and you need this account.' }),
    co('carewell', 'Carewell Health Cover', 'Health insurer', { sensitive: true, warning: 'Deleting details could affect your cover or claims.' }),
    co('quillpost', 'Quillpost Stationery', 'Online shop', { privacyEmail: null, privacyPolicyUrl: '' }),
    co('nimbuscinema', 'Nimbus Cinemas', 'Cinemas', { privacyEmail: null, privacyPolicyUrl: '' })
  ];

  // [company id, emails, days since last, kind, member number, saved card]
  var PLAN = [
    ['perkpile', 214, 7, 'account', 'PP 0000 1234', false],
    ['harvestlane', 131, 2, 'account', null, true],
    ['boltshed', 38, 30, 'account', null, false],
    ['loopline', 76, 7, 'account', 'LM 0000 5678', false],
    ['skyhop', 94, 21, 'account', 'SH 0000 9012', true],
    ['threadhouse', 167, 900, 'account', null, true],
    ['marlowefinch', 92, 1300, 'account', null, false],
    ['ironyard', 61, 1700, 'account', 'IY 0000 3456', false],
    ['sliceparade', 203, 700, 'account', null, true],
    ['voltcave', 4, 2000, 'guest', null, false],
    ['deskdot', 6, 1200, 'guest', null, false],
    ['ticketmoth', 9, 800, 'guest', null, false],
    ['formfold', 5, 400, 'guest', null, false],
    ['banksia', 340, 1, 'account', null, false],
    ['carewell', 57, 30, 'account', null, false],
    ['quillpost', 22, 300, 'account', null, false],
    ['nimbuscinema', 40, 60, 'account', null, false]
  ];
  var OTHERS = [['Fernbrook Weekly', 'fernbrook.example', 60], ['Saltmarsh Surf Club', 'saltmarsh.example', 33], ['Goodweather Yoga', 'goodweather.example', 18]];
  var FRIENDS = ['"Sam Nguyen" <sam.nguyen@gmail.com>', '"Priya" <priya.r@outlook.com>'];

  // The second visit's pretend mailbox. ?demo=nosummary hides the summary, to show the Sent-mail fallback.
  var SUMMARY_DOMAIN = 'deletebot.example';

  // [company id or forgotten key, ask, days ago, status in summary, reply kind]
  var REQUESTS = [
    ['perkpile', 'strip', 20, 'sent', 'deleted'],
    ['harvestlane', 'delete', 20, 'sent', 'needs-id'],
    ['skyhop', 'strip', 20, 'sent', 'auto'],
    ['threadhouse', 'delete', 35, 'sent', 'refused'],
    ['sliceparade', 'delete', 35, 'sent', 'unclear'],
    ['loopline', 'strip', 20, 'sent', 'inbox-only'],
    ['voltcave', 'guest', 3, 'sent', 'none'],
    ['ironyard', 'delete', 20, 'failed', 'none'],
    ['harbourview', 'delete', 20, 'sent', 'bounce'],
    ['stepstone', 'delete', 20, 'sent', 'none']
  ];
  // Businesses not on our list, emailed at the address from the person's own emails.
  var FORGOTTEN = {
    harbourview: { name: 'Harbourview Realty', email: 'rentals@harbourview-realty.example' },
    stepstone: { name: 'Stepstone Recruitment', email: 'consultant@stepstone-recruit.example' }
  };
  var REPLY_TEXT = {
    deleted: 'Hi Alex,\n\nThanks for your request. We have deleted the personal information we no longer need, and you have been unsubscribed from marketing. Your account remains open.\n\nKind regards,\nPrivacy team',
    'needs-id': 'Hi Alex,\n\nBefore we can action your request, please provide a copy of your driver licence or passport so we can verify your identity.\n\nPrivacy team\n\nOn Tue, someone wrote:\n> please close my account',
    auto: 'Thank you for contacting us. This is an automated response to confirm we have received your email. We aim to respond within 30 days.',
    refused: 'Hi Alex,\n\nUnfortunately we are unable to delete your information, as we are required by law to retain it.\n\nPrivacy team',
    unclear: 'Hi Alex,\n\nThanks for getting in touch. Your email has been passed to the relevant team.\n\nCustomer care',
    'inbox-only': 'Hi Alex,\n\nWe have deleted the personal information we no longer need, as you asked.\n\nLoopline Privacy'
  };

  function secondBox() {
    var noSummary = /[?&]demo=nosummary\b/.test(location.search);
    var plus = DB.plusAddress(USER.email), me = '"' + USER.name + '" <' + USER.email + '>';
    var msgs = [], n = 0, items = [], rnd = 0;
    function put(o) { o.id = 'v2-' + (n++); msgs.push(Object.assign({ cc: '', attachments: [], body: '' }, o)); }
    REQUESTS.forEach(function (q) {
      var f = FORGOTTEN[q[0]];
      var c = f ? { id: q[0], name: f.name, privacyEmail: f.email, domains: [f.email.split('@')[1]] } : COMPANIES.filter(function (x) { return x.id === q[0]; })[0];
      var ref = DB.makeRef(function (k) { var a = new Uint8Array(k); for (var i = 0; i < k; i++) a[i] = (rnd = (rnd * 31 + 7 + c.id.charCodeAt(i % c.id.length)) % 251); return a; });
      var when = now - q[2] * DAY, date = new Date(when).toISOString().slice(0, 10);
      items.push({ name: c.name, ref: ref, date: date, ask: q[1] === 'strip' ? 'strip' : 'delete', status: q[3] });
      if (q[3] === 'failed') return;
      var tid = 'thread-' + c.id, sentId = '<' + ref.toLowerCase() + '@mail.gmail.example>';
      var subject = DB.subjectFor(q[1] === 'strip' ? 'strip' : 'delete', q[1] === 'guest', ref, !!f);
      put({ sent: true, threadId: tid, date: when, from: me, to: c.privacyEmail, replyTo: q[0] === 'perkpile' ? plus + ', replies@deletebot.example' : plus,
        subject: subject, messageId: sentId, body: f ? 'Hi ' + c.name + ',\n\nPlease delete the personal information you hold about me.\n\nThanks,\nAlex Nguyen' : '(your request)' });
      var kind = q[4];
      if (kind === 'none') return;
      if (kind === 'bounce') {
        put({ threadId: tid, date: when + 600000, from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.example>', to: USER.email,
          subject: 'Delivery Status Notification (Failure)', body: 'Your message wasn’t delivered to ' + c.privacyEmail + ' because the address couldn’t be found.\n\nSubject: ' + subject });
        return;
      }
      put({
        threadId: kind === 'unclear' ? 'other-thread-' + c.id : tid, date: when + 4 * DAY, from: '"' + c.name + ' Privacy" <' + c.privacyEmail + '>',
        to: kind === 'inbox-only' ? USER.email : plus, subject: 'RE: ' + DB.subjectFor(q[1] === 'strip' ? 'strip' : 'delete', q[1] === 'guest', kind === 'unclear' ? '' : ref),
        messageId: '<reply-' + c.id + '@' + c.domains[0] + '>', inReplyTo: sentId, references: sentId, body: REPLY_TEXT[kind], auto: kind === 'auto'
      });
    });
    var ours = '"DeleteBot" <summary@' + SUMMARY_DOMAIN + '>';
    if (!noSummary) {
      var sum = window.DBSummary.build({ kind: 'first', firstName: 'Alex', items: items, folder: true, accessRemoved: true, siteUrl: location.origin + location.pathname });
      put({ threadId: 't-sum', date: now - 20 * DAY + 60000, from: ours, to: USER.email, subject: sum.subject, messageId: '<s1@' + SUMMARY_DOMAIN + '>',
        headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@' + SUMMARY_DOMAIN + ' header.s=s1; spf=pass; dmarc=pass' }], body: sum.text });
    }
    // A fake "summary": newer, looks like ours, but Gmail's own check (the top one) says the signature failed.
    var fake = window.DBSummary.build({ kind: 'first', firstName: 'Alex', items: [{ name: 'Banksia Mutual Bank', ref: 'DB-AAAAA', date: new Date(now - DAY).toISOString().slice(0, 10), ask: 'delete', status: 'sent' }], folder: true, accessRemoved: true, siteUrl: 'https://phish.example/' });
    put({ threadId: 't-fake', date: now - DAY, from: ours, to: USER.email, subject: fake.subject, messageId: '<fake@phish.example>',
      headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=fail header.i=@' + SUMMARY_DOMAIN + '; spf=fail smtp.mailfrom=phish.example' },
        { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@' + SUMMARY_DOMAIN }], body: fake.text });
    return msgs;
  }

  /* ----- First visit: a pretend mailbox that the real Gmail code scans (through FakeBox) ----- */

  function firstBox() {
    var me = '"' + USER.name + '" <' + USER.email + '>', msgs = [], n = 0;
    var at = function (iso) { return Date.parse(iso + 'T10:00:00Z'); };
    function add(m) { msgs.push(Object.assign({ id: 'f' + (n++), to: me, cc: '', subject: '', body: '', attachments: [] }, m)); }
    function recv(from, subject, date, extra) { add(Object.assign({ from: from, subject: subject, date: date }, extra)); }
    function sent(to, subject, date, extra) { add(Object.assign({ from: me, to: to, subject: subject, date: date, sent: true }, extra)); }
    PLAN.forEach(function (p) {
      var c = COMPANIES.filter(function (x) { return x.id === p[0]; })[0];
      var from = '"' + c.name + '" <hello@mail.' + c.domains[0] + '>';
      var count = Math.min(p[1], 40);
      for (var i = 0; i < count; i++) {
        var subject, unsub = false;
        if (p[3] === 'guest') subject = i % 2 ? 'Your order has shipped' : 'Order confirmation #' + (4000 + i);
        else if (i === count - 1) subject = 'Welcome to ' + c.name;
        else if (i % 7 === 0) subject = 'Your receipt from ' + c.name;
        else { subject = 'This week at ' + c.name; unsub = true; }
        var body = 'Hi ' + USER.name.split(' ')[0] + ',\n\n' + subject + '.\n';
        if (p[4]) body += '\nYour member number: ' + p[4] + '\n';
        if (p[5]) body += '\nPaid with Visa ending 4242\n';
        recv(from, subject, now - (p[2] + i * 9) * DAY, { unsub: unsub, body: body });
      }
    });
    // Businesses you may have forgotten. All invented.
    recv('Harbourview Realty <rentals@harbourview-realty.example>', 'Open for inspection: 12 Gull St', at('2016-03-02'));
    sent('Harbourview Realty <rentals@harbourview-realty.example>', 'Rental application - 12 Gull St', at('2016-03-04'), { attachments: ['drivers licence.pdf', 'payslip feb.pdf', 'bank statement.pdf'] });
    recv('Mia Tran <mia.tran@harbourview-realty.example>', 'Your rental application was unsuccessful', at('2016-03-11'));
    recv('Ken Lee <ken.lee@brightline-mortgages.example>', 'Pre-approval: documents needed', at('2018-06-01'), { cc: 'Brightline Admin <admin@brightline-mortgages.example>' });
    sent('Ken Lee <ken.lee@brightline-mortgages.example>', 'Re: Pre-approval: documents needed', at('2018-06-03'), { cc: 'admin@brightline-mortgages.example', attachments: ['payslips.pdf', 'bank statements 2018.pdf', 'passport.pdf'] });
    recv('Ken Lee <ken.lee@brightline-mortgages.example>', 'Your pre-approval', at('2018-06-20'));
    for (var i = 0; i < 20; i++) recv('Copperleaf Payroll <payroll@copperleaf.example>', 'Your payslip for period ' + (i + 1), at('2014-07-01') + i * 30 * DAY);
    recv('Copperleaf HR <hr@copperleaf.example>', 'Separation certificate', at('2016-07-15'));
    recv('Stepstone Recruitment <consultant@stepstone-recruit.example>', 'Your application for Junior Analyst', at('2015-02-10'));
    sent('Stepstone Recruitment <consultant@stepstone-recruit.example>', 'Resume for Junior Analyst role', at('2015-02-11'), { attachments: ['Alex Nguyen resume.pdf'] });
    recv('Stepstone Recruitment <consultant@stepstone-recruit.example>', 'Junior Analyst: unsuccessful', at('2015-03-05'));
    recv('Seaspray Hotel <reservations@seaspray-hotel.example>', 'Booking confirmation', at('2019-01-03'));
    recv('Seaspray Hotel <reservations@seaspray-hotel.example>', 'Your stay is coming up', at('2019-01-10'));
    for (var j = 0; j < 8; j++) recv('Northpoint Property <pm@northpoint-property.example>', 'Rent receipt', now - (10 + j * 30) * DAY);
    for (var k = 0; k < 4; k++) recv('Wattle Medical Clinic <reception@wattle-medical.example>', 'Appointment reminder', now - (30 + k * 90) * DAY);
    OTHERS.forEach(function (o) {
      for (var i = 0; i < o[2]; i++) recv('"' + o[0] + '" <news@' + o[1] + '>', 'News from ' + o[0], now - i * 14 * DAY, { unsub: true });
    });
    FRIENDS.forEach(function (f, x) {
      for (var i = 0; i < 12; i++) recv(f, 'Catch up?', now - (i * 11 + x) * DAY);
      sent(f, 'Re: Catch up?', now - (x + 2) * DAY);
    });
    return msgs;
  }

  // HIBP-shaped, all invented, so the breach notes can be tried.
  var BREACHES = [
    { Name: 'Threadhouse', Title: 'Threadhouse Social', Domain: 'threadhouse.example', BreachDate: '2024-05-02', DataClasses: ['Email addresses', 'Names', 'Phone numbers'], IsVerified: true },
    { Name: 'Threadhouse2019', Title: 'Threadhouse Social', Domain: 'threadhouse.example', BreachDate: '2019-08-12', DataClasses: ['Email addresses', 'Passwords'], IsVerified: true },
    { Name: 'Seaspray', Title: 'Seaspray Hotel', Domain: 'seaspray-hotel.example', BreachDate: '2022-11-20', DataClasses: ['Email addresses', 'Names', 'Dates of birth'], IsVerified: true },
    { Name: 'FakeList', Title: 'Spam list', Domain: 'perkpile.example', BreachDate: '2023-01-01', DataClasses: ['Email addresses'], IsVerified: true, IsSpamList: true }
  ];

  var boxes = {};
  function gmail(which) {
    var box = boxes[which] = new window.FakeBox(which === 'first' ? firstBox() : secondBox(), { email: USER.email, delay: which === 'first' ? 15 : 5 });
    var client = new window.GmailClient({ getToken: function () { return 'demo'; }, fetch: box.fetch, concurrency: 6, rate: 60 });
    client.box = box;
    return client;
  }

  window.DEMO = { USER: USER, COMPANIES: COMPANIES, SUMMARY_DOMAIN: SUMMARY_DOMAIN, BREACHES: BREACHES, gmail: gmail, boxes: boxes };
})();
