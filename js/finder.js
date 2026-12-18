/*
 * DeleteBot finder: works out who the person has dealt with, from email headers.
 * Simple word rules only. No AI. No DOM. Tested in Node.
 *
 *  - senderKey / partyKeys: one key per business (base domain) or per person (full address on shared domains)
 *  - addRecord: builds a picture of each sender from the few emails we read
 *  - judge: person or business, what type of business, and the suggested choice
 *  - pickAddress: which address to write to, from the person's own emails
 *  - draftForgotten: wording for agents, brokers, employers, recruiters and others
 *  - breaches: Have I Been Pwned and our own au-breaches.json, matched by domain
 *  - tile: initials and a colour for businesses with no logo
 *
 * THE GROUPS AND THE WORDING ARE OUR OWN JUDGEMENT, NOT LEGAL ADVICE. They need a lawyer's check.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./lib.js'));
  else root.DBFind = factory(root.DB);
})(typeof self !== 'undefined' ? self : this, function (DB) {
  'use strict';

  var DAY = 864e5, YEAR = 365 * DAY;

  /* ---------- Who is a sender ---------- */

  // Domains many unrelated people share. Group these by full address, never by domain.
  var SHARED = ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'hotmail.com.au', 'live.com', 'live.com.au', 'msn.com',
    'yahoo.com', 'yahoo.com.au', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'bigpond.com', 'bigpond.net.au',
    'bigpond.com.au', 'optusnet.com.au', 'iinet.net.au', 'internode.on.net', 'tpg.com.au', 'westnet.com.au', 'dodo.com.au',
    'protonmail.com', 'proton.me', 'pm.me', 'fastmail.com', 'fastmail.fm', 'zoho.com', 'gmx.com', 'mail.com', 'hey.com',
    'tutanota.com', 'yandex.com', 'qq.com', '163.com', 'netspace.net.au', 'ozemail.com.au', 'people.net.au', 'adam.com.au'];
  function isShared(domain) {
    domain = String(domain || '').toLowerCase();
    return SHARED.indexOf(domain) !== -1 || SHARED.indexOf(DB.baseDomain(domain)) !== -1;
  }

  // Help desks and shops hosted on someone else's web address: the business is the part in front
  // ("parcelhelp.zendesk.com"), so each one is its own sender rather than all of them being "Zendesk".
  var HOSTED = ['zendesk.com', 'freshdesk.com', 'myshopify.com'];
  function orgDomain(domain) {
    domain = String(domain || '').toLowerCase();
    var base = DB.baseDomain(domain);
    if (HOSTED.indexOf(base) === -1 || domain === base) return base;
    return domain.split('.').slice(-(base.split('.').length + 1)).join('.');
  }

  function parseList(header) {
    var out = [];
    String(header || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).forEach(function (part) {
      var f = DB.parseFrom(part);
      if (f && f.email) out.push(f);
    });
    return out;
  }

  // { key, domain, email, name, shared }
  function senderKey(addr) {
    if (!addr || !addr.email) return null;
    var domain = addr.domain || addr.email.split('@')[1];
    var shared = isShared(domain);
    return { key: shared ? addr.email.toLowerCase() : orgDomain(domain), domain: domain, email: addr.email.toLowerCase(), name: addr.name || '', shared: shared };
  }

  // The other party in an email: the sender of mail we received, or the recipients of mail we sent.
  function partyKeys(rec, user) {
    var me = String(user.email || '').toLowerCase();
    var myBase = me && !isShared(me.split('@')[1]) ? DB.baseDomain(me.split('@')[1]) : '';
    var list = rec.sent ? parseList(rec.to).concat(parseList(rec.cc)) : [DB.parseFrom(rec.from)].filter(Boolean);
    var out = [], seen = {};
    list.forEach(function (a) {
      var k = senderKey(a);
      if (!k || seen[k.key]) return;
      if (k.email === me || DB.plusAddress(k.email) === DB.plusAddress(me)) return; // to or from themselves
      if (myBase && k.key === myBase) return; // their own work domain
      seen[k.key] = true;
      out.push(k);
    });
    return out;
  }

  // Gmail search that finds every email to or from this sender.
  // hosts: other web addresses we've actually seen them use (like e.kmart.com.au), in case Gmail
  // doesn't match those under the main one.
  function queryFor(key, hosts) {
    var clean = function (x) { return String(x).replace(/[^a-z0-9@._+-]/gi, ''); };
    var k = clean(key);
    if (!/[a-z0-9]/i.test(k)) return '';
    var terms = [k].concat((hosts || []).map(clean).filter(function (h) { return h && h !== k && /[a-z0-9]/i.test(h); }));
    return '(' + terms.map(function (t) { return 'from:' + t + ' OR to:' + t; }).join(' OR ') + ') -in:chats -in:drafts';
  }
  // The other web addresses seen for a business, at most four. None for shared providers like Gmail.
  function hostsOf(s) {
    if (!s || s.shared) return [];
    var out = [];
    Object.keys(s.addresses || {}).forEach(function (a) {
      var h = a.split('@')[1];
      if (h && h !== s.key && out.indexOf(h) === -1) out.push(h);
    });
    return out.slice(0, 4);
  }
  // Bulk mail: has an unsubscribe link, never written to, and nothing says what kind of business it is.
  // Reading more of it wouldn't change anything, so the scan skips its extra reads.
  function isBulk(s) {
    if (!s || !s.unsub) return false;
    var wrote = Object.keys(s.addresses || {}).some(function (a) { return s.addresses[a].sentTo > 0; });
    return !wrote && !typeOf(s);
  }

  /* ---------- Building a picture of each sender ---------- */

  var NOREPLY = /^(no-?reply|do-?not-?reply|donotreply|noreply-.*|.*-noreply|mailer-daemon|postmaster|bounces?([+.-].*)?|notifications?|notify|alerts?|newsletters?|news|marketing|promo(tions)?|updates|automated|system|auto-?confirm|nobody)$/i;
  var ROLE = /^(info|admin|office|enquiries|enquiry|inquiries|hello|contact|reception|privacy|rentals|leasing|property(management)?|pm|accounts|hr|careers|recruitment|jobs|bookings|reservations|frontdesk|team|mail|sales|support|service|customerservice|help|general|studio|clinic|practice)$/i;
  // Anywhere in the name, not only the whole name: "au_htl_noreply", "noreplysf", "footlocker+autoreply".
  var DEAD_LOCAL = /no.?reply|do.?not.?reply|auto.?reply|autoresponder|bounce|mailer.?daemon|postmaster|spamproc|unsubscribe|^abuse$/i;
  var PLACEHOLDER = ['invalidemail.com', 'example.com', 'example.org', 'example.net', 'invalid.invalid', 'localhost', 'test.com'];
  function isNoReply(email) {
    var parts = String(email || '').toLowerCase().split('@'), local = parts[0], host = parts[1] || '';
    return NOREPLY.test(local) || DEAD_LOCAL.test(local) || /(^|\.)fbl\./.test(host) || PLACEHOLDER.indexOf(DB.baseDomain(host)) !== -1;
  }
  var ROLE_MORE = /^(consultants?|recruiters?|applications?|hiring|contactus|customersupport|customercare|customers|connect|talent|resumes|admissions|enrolments|enquire|feedback|members|membership|people|peopleandculture|legal|compliance|dpo|dataprotection|.*privacy.*)$/i;
  function isRole(email) {
    var l = String(email || '').split('@')[0].replace(/[._-]/g, '').replace(/\d{1,2}$/, ''); // reception2@ is still reception
    return ROLE.test(l) || ROLE_MORE.test(l);
  }
  function isPrivacyAddress(email) { return /privacy|dataprotection|^dpo$/i.test(String(email || '').split('@')[0]); }

  /*
   * An address a computer made for one email: a tracking code, a relay or a ticket number.
   * "reply-fec51770706d037f-272_html-49146308@...", "82d5aeae-ef03-45cd-857f-...@", "recruitment-627@", "ticketbooth+l23w24@".
   * Nobody reads these, and many stop working within days.
   */
  function isMachine(email) {
    var local = String(email || '').split('@')[0].toLowerCase();
    if (!local) return false;
    if (local.indexOf('+') !== -1 || local.length > 40) return true;
    if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/.test(local)) return true;
    if ((local.match(/\d/g) || []).length >= 6) return true;
    return local.split(/[._-]/).some(function (seg) {
      var d = (seg.match(/\d/g) || []).length;
      return /^\d{3,}$/.test(seg) || (seg.length >= 10 && d >= 2 && seg.length - d >= 3);
    });
  }

  /*
   * Software other businesses use to email you. The business that holds your details is their customer
   * (Wesfarmers, not LiveHire), so a request sent to these addresses reaches nobody who can act on it.
   * Keys are base domains, or longer host endings where only part of a company's mail is a platform.
   */
  var PLATFORMS = {
    'pageuppeople.com': ['PageUp', 'recruiting'], 'smartrecruiters.com': ['SmartRecruiters', 'recruiting'], 'smartrecruiters.app': ['SmartRecruiters', 'recruiting'],
    'livehire.com': ['LiveHire', 'recruiting'], 'icims.com': ['iCIMS', 'recruiting'], 'applytojob.com': ['JazzHR', 'recruiting'], 'recruitee.com': ['Recruitee', 'recruiting'],
    'yello.co': ['Yello', 'recruiting'], 'indeedemail.com': ['Indeed', 'recruiting'], 'idibu.com': ['idibu', 'recruiting'], 'martianlogic.com': ['Martian Logic', 'recruiting'],
    'myrecruitmentplus.com': ['MyRecruitment+', 'recruiting'], 'turborecruit.com.au': ['TurboRecruit', 'recruiting'], 'cvreceived.com': ['', 'recruiting'],
    'nga.net.au': ['NGA.NET', 'recruiting'], 'myworkday.com': ['Workday', 'recruiting'], 'myworkdayjobs.com': ['Workday', 'recruiting'],
    'greenhouse.io': ['Greenhouse', 'recruiting'], 'greenhouse-mail.io': ['Greenhouse', 'recruiting'], 'lever.co': ['Lever', 'recruiting'], 'jobvite.com': ['Jobvite', 'recruiting'],
    'successfactors.com': ['SAP SuccessFactors', 'recruiting'], 'successfactors.eu': ['SAP SuccessFactors', 'recruiting'], 'taleo.net': ['Taleo', 'recruiting'],
    'workable.com': ['Workable', 'recruiting'], 'workablemail.com': ['Workable', 'recruiting'], 'teamtailor.com': ['Teamtailor', 'recruiting'], 'breezy.hr': ['Breezy', 'recruiting'],
    'jobadder.com': ['JobAdder', 'recruiting'], 'bamboohr.com': ['BambooHR', 'recruiting'], 'expr3ss.com': ['Expr3ss!', 'recruiting'],
    'cloud.oracle.com': ['Oracle Cloud', 'recruiting'], 'atsmail.employmenthero.com': ['Employment Hero', 'recruiting'],
    'preceda.com.au': ['Preceda', 'payroll'], 'tanda.co': ['Tanda', 'payroll'],
    'vcita.com': ['vcita', 'booking'], 'gymdesk.com': ['Gymdesk', 'booking'], 'sevenrooms.com': ['SevenRooms', 'booking'], 'eventsairmail.com': ['EventsAir', 'booking'], 'events2email.com': ['', 'booking'],
    'marusurvey.com': ['Maru', 'survey'], 'inguest.com': ['InGuest', 'survey'], 'surveymonkeyuser.com': ['SurveyMonkey', 'survey'], 'qualtrics-survey.com': ['Qualtrics', 'survey'], 'qemailserver.com': ['Qualtrics', 'survey'],
    'en25.com': ['Oracle Eloqua', 'mailing'], 'rnmk.com': ['', 'mailing'], 'mcsv.net': ['Mailchimp', 'mailing'], 'rsgsv.net': ['Mailchimp', 'mailing'], 'mailchimpapp.net': ['Mailchimp', 'mailing'],
    'sendgrid.net': ['SendGrid', 'mailing'], 'amazonses.com': ['Amazon SES', 'mailing'], 'mailgun.org': ['Mailgun', 'mailing'], 'createsend.com': ['Campaign Monitor', 'mailing'],
    'cmail19.com': ['Campaign Monitor', 'mailing'], 'cmail20.com': ['Campaign Monitor', 'mailing'], 'klaviyomail.com': ['Klaviyo', 'mailing'], 'hubspotemail.net': ['HubSpot', 'mailing'],
    'sparkpostmail.com': ['SparkPost', 'mailing'], 'mandrillapp.com': ['Mandrill', 'mailing'], 'exacttarget.com': ['Salesforce Marketing Cloud', 'mailing'],
    'proxyvote.com': ['ProxyVote', 'voting']
  };
  var PLATFORM_KIND = { recruiting: 'recruiting software', payroll: 'payroll or roster software', booking: 'booking software', survey: 'a survey service', mailing: 'a mailing service', voting: 'a shareholder voting service' };
  // { name, kind, words } or null. host: anything after the @.
  function platformOf(host) {
    host = String(host || '').toLowerCase();
    var hit = PLATFORMS[DB.baseDomain(host)];
    if (!hit) Object.keys(PLATFORMS).forEach(function (k) { if (!hit && (host === k || host.slice(-k.length - 1) === '.' + k)) hit = PLATFORMS[k]; });
    return hit ? { name: hit[0], kind: hit[1], words: PLATFORM_KIND[hit[1]] } : null;
  }

  // "email.hays.com", "news.torrens.edu.au": hosts set up to send mail, not to receive it.
  var MAILHOST = /^(e|em|email|e-mail|emails|mail|mailer|m|news|newsletter|campaigns?|announce|message|messages|reply|return|notify|mkt|marketing|comms|go|click|t|mailsd|nextstep)\d*$/;
  function isMailHost(host) {
    host = String(host || '').toLowerCase();
    var base = DB.baseDomain(host);
    if (host === base) return false;
    return host.slice(0, -base.length - 1).split('.').some(function (l) { return MAILHOST.test(l); });
  }

  var DOC_RULES = [
    ['ID copies', /licen[cs]e|passport|\bid\b|identification|medicare|birth.?cert|proof.?of.?(id|identity)|photo.?id|selfie/i],
    ['Payslips', /pay.?slip|payslip|pay.?advice|pay.?stub|payg|income.?statement|payment.?summary|group.?cert/i],
    ['Bank statements', /bank.?statement|statement|transaction.?history|savings/i],
    ['Tax returns', /tax.?return|notice.?of.?assessment|\bnoa\b/i],
    ['Resume', /resume|r[eé]sum[eé]|\bcv\b|curriculum/i],
    ['References', /reference|referee/i],
    ['Visa details', /\bvisa\b|vevo|immi/i],
    ['Police check', /police.?check|criminal.?history|wwcc|working.?with.?children/i],
    ['Rental ledger', /rent(al)?.?ledger|tenant.?ledger|rental.?history/i]
  ];
  function docsIn(name) {
    var n = String(name || '');
    return DOC_RULES.filter(function (r) { return r[1].test(n); }).map(function (r) { return r[0]; });
  }

  function blank(k) {
    return { key: k.key, domain: k.domain, shared: k.shared, names: {}, addresses: {}, reads: 0, count: 0, sentCount: 0,
      first: 0, last: 0, lastSent: 0, subjects: [], attachments: [], docs: {}, unsub: 0, tags: {} };
  }

  // Adds one email we read to the sender picture. senders: { key: record }. Returns the keys touched.
  function addRecord(senders, rec, user) {
    var keys = partyKeys(rec, user);
    keys.forEach(function (k) {
      var s = senders[k.key] || (senders[k.key] = blank(k));
      s.reads++;
      if (k.name) s.names[k.name] = (s.names[k.name] || 0) + 1;
      var a = s.addresses[k.email] || (s.addresses[k.email] = { received: 0, sentTo: 0, replyTo: 0 });
      if (rec.sent) { a.sentTo++; s.lastSent = Math.max(s.lastSent, rec.date || 0); } else { a.received++; if (rec.listUnsubscribe) a.bulk = (a.bulk || 0) + 1; }
      if (rec.date) a.last = Math.max(a.last || 0, rec.date);
      // Other addresses at the same business on this email (Cc, Reply-To): real addresses they use.
      [['from', 'received'], ['to', rec.sent ? 'sentTo' : 'received'], ['cc', rec.sent ? 'sentTo' : 'received'], ['replyTo', 'replyTo']].forEach(function (f) {
        parseList(rec[f[0]]).forEach(function (r) {
          var rk = senderKey(r);
          if (!rk || rk.key !== k.key || rk.email === k.email) return;
          (s.addresses[rk.email] || (s.addresses[rk.email] = { received: 0, sentTo: 0, replyTo: 0 }))[f[1]]++;
        });
      });
      if (rec.date) { s.first = s.first ? Math.min(s.first, rec.date) : rec.date; s.last = Math.max(s.last, rec.date); }
      if (rec.subject && s.subjects.length < 40) s.subjects.push({ s: DB.cleanHeader(rec.subject).slice(0, 200), date: rec.date || 0, sent: !!rec.sent });
      if (rec.listUnsubscribe) s.unsub++;
      (rec.tags || []).forEach(function (t) { s.tags[t] = true; });
      if (rec.sent) (rec.attachments || []).forEach(function (name) {
        name = DB.cleanHeader(name).slice(0, 120);
        if (!name || s.attachments.some(function (x) { return x.name === name && x.date === rec.date; })) return;
        s.attachments.push({ name: name, date: rec.date || 0 });
        docsIn(name).forEach(function (d) { if (!s.docs[d] || s.docs[d] > rec.date) s.docs[d] = rec.date || 0; });
      });
    });
    return keys.map(function (k) { return k.key; });
  }

  function topName(s) {
    var best = '', n = 0;
    Object.keys(s.names).forEach(function (k) { if (s.names[k] > n) { best = k; n = s.names[k]; } });
    return best;
  }

  // "smithrealty.com.au" -> "Smithrealty". Never shows a domain, so it can't become a link.
  function nameFromDomain(domain) {
    var label = orgDomain(domain).split('.')[0].replace(/[-_]+/g, ' ');
    return label.replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); }) || 'Unknown';
  }
  // A display name for a business. Strips anything that looks like a link or an address.
  function nameFitsDomain(name, domain) {
    var sq = String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
    var first = orgDomain(domain).split('.')[0];
    var tokens = first.split('-').filter(function (t) { return t.length >= 4; });
    var base = first.replace(/-/g, '');
    if (!sq) return false;
    var initials = String(name).split(/\s+/).map(function (w) { return w.charAt(0).toLowerCase(); }).join('');
    return tokens.some(function (t) { return sq.indexOf(t) !== -1; }) || (sq.length >= 4 && base.indexOf(sq) !== -1) ||
      (initials.length >= 2 && base === initials);
  }
  function displayName(s) {
    var n = DB.cleanHeader(topName(s)).replace(/["<>]/g, '').replace(/\s*\(.*?\)\s*/g, ' ').trim();
    if (!n || /@|https?:|www\.|\b[a-z0-9-]+\.(com|net|org|au|io|co)\b/i.test(n) || /^(no.?reply|info|admin|team|hello)$/i.test(n)) {
      n = s.shared ? DB.cleanHeader(topName(s)).replace(/@.*/, '') || 'Unknown' : nameFromDomain(s.domain);
    } else if (!s.shared && !nameFitsDomain(n, s.domain)) {
      // Probably a staff member's name ("Ken Lee"): use the business's web address instead.
      n = nameFromDomain(s.domain);
    }
    return n.slice(0, 80);
  }

  /* ---------- What kind of business ---------- */

  // name: words in the sender's name or web address. subj: words in subjects.
  // group A: finished, suggest delete. B: may need some, strip. C: law or ongoing need, skip.
  // kind picks the email wording. docs: what this type often asks for ("may hold").
  var TYPES = [
    { id: 'rental', label: 'Real estate agent', group: 'A', kind: 'rental',
      name: ['realty', 'real estate', 'realestate', 'property', 'properties', 'estate agents', 'property management', 'rentals', 'leasing', 'ray white', 'lj hooker', 'harcourts', 'mcgrath', 'belle property', 'first national', 'raine horne', 'barry plant', 'jellis craig', 'century 21', 'professionals', 'stone real estate', '2apply', 'snug', 'tenantapp', 'ignite', 'inspectrealestate', 'rent.com.au'],
      subj: ['rental application', 'tenancy application', 'application for the property', 'rental property', 'open for inspection', 'inspection', 'lease', 'tenancy', 'bond', 'rent', 'tenant', 'property manager', 'vacate', 'entry condition'],
      docs: ['ID copies', 'Payslips', 'Bank statements', 'References', 'Rental ledger'] },
    { id: 'property-sales', label: 'Property sales', group: 'C', kind: 'general',
      name: [], subj: ['contract of sale', 'auction', 'appraisal', 'vendor', 'section 32', 'sale of', 'sold', 'settlement date', 'offer on'],
      docs: ['ID copies', 'Contracts'] },
    { id: 'job', label: 'Recruiter or job application', group: 'A', kind: 'recruiter',
      name: ['recruit', 'recruitment', 'recruiting', 'talent', 'staffing', 'personnel', 'careers', 'seek', 'jora', 'indeed', 'hays', 'randstad', 'adecco', 'hudson', 'michael page', 'robert walters', 'people2people', 'chandler macleod', 'workday', 'smartrecruiters', 'greenhouse', 'lever', 'pageup', 'livehire', 'jobadder', 'bullhorn'],
      subj: ['your application', 'application received', 'application for', 'job application', 'interview', 'resume', 'cv', 'candidate', 'shortlist', 'position', 'role', 'vacancy', 'job alert', 'unsuccessful', 'assessment centre', 'reference check'],
      docs: ['Resume', 'ID copies', 'Visa details', 'Police check', 'References'] },
    { id: 'employer', label: 'Employer', group: 'B', kind: 'employer',
      name: ['payroll', 'employment hero', 'keypay', 'deputy', 'tanda', 'xero me', 'myob'],
      subj: ['payslip', 'pay slip', 'pay advice', 'payroll', 'timesheet', 'roster', 'leave request', 'annual leave', 'onboarding', 'induction', 'letter of offer', 'offer of employment', 'employment contract', 'payment summary', 'income statement', 'first day', 'welcome aboard', 'resignation', 'separation certificate'],
      docs: ['ID copies', 'Bank details', 'Tax file number declaration', 'Super details', 'Employee records'] },
    { id: 'broker', label: 'Mortgage broker or loan quote', group: 'A', kind: 'broker',
      name: ['broker', 'brokers', 'mortgage', 'mortgages', 'home loans', 'homeloans', 'lending', 'loans', 'finance', 'aussie', 'mortgage choice', 'loan market', 'lendi', 'smartline', 'yellow brick road', 'plenti', 'wisr', 'harmoney', 'money3', 'nowfinance'],
      subj: ['pre-approval', 'preapproval', 'pre approval', 'loan application', 'home loan', 'car loan', 'personal loan', 'conditional approval', 'borrowing capacity', 'borrowing power', 'fact find', 'loan quote', 'finance application', 'supporting documents'],
      docs: ['ID copies', 'Payslips', 'Bank statements', 'Tax returns'] },
    { id: 'hotel', label: 'Hotel or short stay', group: 'A', kind: 'general',
      name: ['hotel', 'hotels', 'resort', 'motel', 'lodge', 'hostel', 'suites', 'serviced apartments', 'airbnb', 'stayz', 'booking.com', 'expedia', 'agoda', 'wotif', 'accor', 'marriott', 'hilton', 'ihg', 'hyatt', 'novotel', 'ibis', 'mercure', 'quest', 'oaks', 'meriton', 'holiday inn', 'big4', 'discovery parks'],
      subj: ['booking confirmation', 'reservation', 'your stay', 'check-in', 'check in', 'your booking', 'pre-arrival', 'guest registration'],
      docs: ['ID copies', 'Card details', 'Selfie or photo'] },
    { id: 'hire', label: 'Car or equipment hire', group: 'A', kind: 'general',
      name: ['car hire', 'car rental', 'carhire', 'carrental', 'van hire', 'vehicle hire', 'equipment hire', 'hertz', 'avis', 'budget', 'europcar', 'thrifty', 'sixt', 'east coast car', 'redspot', 'bayswater', 'jucy', 'britz', 'apollo', 'goget', 'carnextdoor', 'uber carshare', 'neuron', 'lime', 'beam', 'kennards', 'coates', 'evee', 'turo'],
      subj: ['rental agreement', 'hire agreement', 'your rental', 'pick-up', 'pickup', 'vehicle return', 'trip receipt', 'your trip', 'damage'],
      docs: ['ID copies', 'Card details', 'Selfie or photo', 'Trip history'] },
    { id: 'travel', label: 'Travel agent, tour or cruise', group: 'A', kind: 'general',
      name: ['travel', 'tours', 'cruise', 'cruises', 'flight centre', 'flightcentre', 'helloworld', 'intrepid', 'contiki', 'trafalgar', 'carnival', 'royal caribbean', 'p&o', 'topdeck', 'g adventures', 'student universe', 'webjet', 'travel associates'],
      subj: ['itinerary', 'e-ticket', 'eticket', 'travel documents', 'passport details', 'tour booking', 'cruise booking', 'your trip', 'booking reference'],
      docs: ['Passport details', 'Date of birth', 'Health details', 'Card details'] },
    { id: 'insurance-quote', label: 'Insurance quote', group: 'A', kind: 'general',
      name: ['insurance', 'insure', 'compare the market', 'comparethemarket', 'iselect', 'canstar', 'finder'],
      subj: ['your quote', 'quote reference', 'quote number', 'insurance quote', 'retrieve your quote'],
      docs: ['Address', 'Health details', 'Driving history'] },
    { id: 'test-drive', label: 'Car test drive', group: 'A', kind: 'general',
      name: ['motors', 'motor group', 'dealership', 'autos', 'toyota', 'mazda', 'hyundai', 'kia', 'ford', 'holden', 'honda', 'nissan', 'subaru', 'volkswagen', 'bmw', 'mercedes', 'audi', 'tesla', 'byd', 'mg motor', 'polestar', 'volvo', 'lexus', 'mitsubishi', 'isuzu'],
      subj: ['test drive', 'your enquiry', 'vehicle enquiry'],
      docs: ['ID copies', 'Contact details'] },
    { id: 'migration', label: 'Visa or migration agent', group: 'A', kind: 'general',
      name: ['migration', 'immigration', 'visa', 'visas', 'migrate', 'migration agent'],
      subj: ['visa application', 'subclass', 'bridging visa', 'skills assessment', 'immi account', 'visa grant', 'nomination'],
      docs: ['Passport details', 'Family records', 'Financial records'] },
    { id: 'events', label: 'Event or competition', group: 'A', kind: 'general',
      name: ['festival', 'events', 'competition', 'giveaway', 'marathon', 'fun run', 'triathlon', 'parkrun'],
      subj: ['registration confirmed', 'entry confirmation', 'race pack', 'you\'re entered', 'you are entered', 'competition entry', 'your entry'],
      docs: ['Date of birth', 'Address', 'Emergency contact'] },
    { id: 'education', label: 'School, childcare or course', group: 'B', kind: 'general',
      name: ['school', 'college', 'university', 'uni', 'tafe', 'academy', 'institute', 'childcare', 'early learning', 'kindergarten', 'kinder', 'preschool', 'montessori', 'education', 'learning', 'oshc'],
      subj: ['enrolment', 'enrollment', 'enrol', 'semester', 'timetable', 'graduation', 'transcript', 'report card', 'excursion', 'tuition'],
      docs: ['ID copies', 'Date of birth', 'Family details', 'Results'] },
    { id: 'club', label: 'Gym, sports club or pub', group: 'B', kind: 'general',
      name: ['gym', 'fitness', 'anytime fitness', 'f45', 'crossfit', 'pilates', 'yoga', 'rsl', 'leagues club', 'bowls club', 'golf club', 'sports club', 'football club', 'tavern', 'snap fitness', 'jetts', 'goodlife', 'fitness first', 'plus fitness'],
      subj: ['membership', 'class booking', 'your visit', 'direct debit'],
      docs: ['Date of birth', 'Card or bank details', 'Photo'] },
    { id: 'apps', label: 'Dating, marketplace or gig app', group: 'B', kind: 'general',
      name: ['tinder', 'bumble', 'hinge', 'rsvp', 'eharmony', 'gumtree', 'airtasker', 'fiverr', 'upwork', 'hipages', 'etsy', 'depop', 'carousell', 'doordash', 'deliveroo', 'menulog', 'uber eats', 'didi', 'ola'],
      subj: ['your match', 'new message from', 'your listing', 'payout'],
      docs: ['Photos', 'Messages', 'ID copies'] },
    { id: 'age-check', label: 'Online age check', group: 'B', kind: 'general',
      name: ['yoti', 'age verification', 'ageverify'], subj: ['verify your age', 'age verification', 'age check'],
      docs: ['ID copies', 'Selfie or photo'] },
    { id: 'utility', label: 'Phone, internet or utility', group: 'B', kind: 'general',
      name: ['energy', 'power', 'electric', 'electricity', 'gas', 'water', 'origin', 'agl', 'alinta', 'red energy', 'powershop', 'momentum', 'simply energy', 'lumo', 'dodo', 'tpg', 'iinet', 'aussie broadband', 'belong', 'vodafone', 'boost', 'amaysim', 'internet', 'nbn', 'mobile', 'telco'],
      subj: ['your bill', 'bill is ready', 'connection', 'move in', 'direct debit'],
      docs: ['ID copies', 'Billing history'] },
    { id: 'charity', label: 'Charity', group: 'B', kind: 'general',
      name: ['foundation', 'charity', 'donate', 'red cross', 'unicef', 'world vision', 'oxfam', 'rspca', 'cancer council', 'salvation army', 'vinnies', 'smith family', 'amnesty', 'greenpeace', 'wwf', 'msf'],
      subj: ['donation', 'thank you for your gift', 'tax receipt', 'your gift'],
      docs: ['Card or bank details', 'Address'] },
    { id: 'medical', label: 'Doctor, dentist or clinic', group: 'C', kind: 'general',
      name: ['medical', 'clinic', 'dental', 'dentist', 'doctor', 'doctors', 'physio', 'physiotherapy', 'chiro', 'chiropractic', 'psychology', 'psychologist', 'hospital', 'pathology', 'radiology', 'imaging', 'pharmacy', 'optometrist', 'specialist', 'surgery', 'healthcare', 'hotdoc', 'healthengine', 'podiatry', 'osteo', 'skin cancer'],
      subj: ['appointment', 'your results', 'referral', 'test results', 'consultation'],
      docs: ['Health records', 'Medicare details'] },
    { id: 'finance', label: 'Bank, super or crypto', group: 'C', kind: 'general',
      name: ['bank', 'banking', 'credit union', 'superannuation', 'super fund', 'crypto', 'coinspot', 'swyftx', 'binance', 'coinbase', 'independent reserve', 'kraken', 'commsec', 'stake', 'raiz', 'spaceship', 'pearler', 'selfwealth', 'australiansuper', 'hostplus', 'rest super', 'unisuper', 'aware super', 'cbus', 'hesta'],
      subj: ['account statement', 'annual statement', 'member statement', 'deposit', 'withdrawal'],
      docs: ['ID copies', 'Account records'] },
    { id: 'professional', label: 'Lawyer or accountant', group: 'C', kind: 'general',
      name: ['lawyers', 'legal', 'solicitor', 'solicitors', 'law firm', 'conveyancing', 'conveyancer', 'accountant', 'accountants', 'accounting', 'tax agent', 'h&r block', 'bookkeeping', 'chartered', 'cpa', 'advisory', 'financial planning', 'financial planner'],
      subj: ['tax return', 'engagement letter', 'matter', 'conveyance', 'invoice for professional'],
      docs: ['ID copies', 'Financial records', 'Tax records'] },
    { id: 'betting', label: 'Betting', group: 'C', kind: 'general',
      name: ['sportsbet', 'ladbrokes', 'pointsbet', 'neds', 'bet365', 'unibet', 'betfair', 'tab', 'tabcorp', 'lottery', 'lotto', 'thelott', 'keno', 'bluebet', 'palmerbet', 'betr'],
      subj: ['deposit', 'withdrawal', 'your bet', 'bet slip'],
      docs: ['ID copies', 'Betting history'] },
    { id: 'government', label: 'Government', group: 'C', kind: 'general',
      name: ['mygov', 'ato', 'centrelink', 'service nsw', 'service victoria', 'vicroads', 'council', 'department', 'transport for nsw', 'medicare'],
      subj: [], docs: ['Government records'] }
  ];
  var TYPE_BY_ID = {};
  TYPES.forEach(function (t) { TYPE_BY_ID[t.id] = t; });

  function wordRe(w) {
    return new RegExp('(^|[^a-z0-9])' + w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[ ._-]?') + '($|[^a-z0-9])');
  }
  var RE_CACHE = {};
  function hasWord(text, w) { var re = RE_CACHE[w] || (RE_CACHE[w] = wordRe(w)); return re.test(text); }

  // Business-identity text: names, plus domain labels split on dots and dashes.
  function nameText(s) {
    return (Object.keys(s.names).join(' | ') + ' | ' + String(s.domain).replace(/\./g, ' ') + ' | ' + (s.shared ? String(s.key).split('@')[0].replace(/[._-]+/g, ' ') : '')).toLowerCase();
  }
  function subjText(s) { return s.subjects.map(function (x) { return x.s; }).join(' | ').toLowerCase(); }
  function squash(t) { return t.replace(/[^a-z0-9]/g, ''); }

  function typeOf(s) {
    var nt = nameText(s), st = subjText(s), flat = squash(String(s.domain) + ' ' + (s.shared ? s.key : ''));
    if (/\.gov(\.au)?$/.test(s.domain) && !s.shared) return { type: TYPE_BY_ID.government, score: 9 };
    var best = null, second = 0;
    TYPES.forEach(function (t) {
      var score = 0;
      t.name.forEach(function (w) {
        if (hasWord(nt, w)) score += 3;
        else if (w.length >= 6 && flat.indexOf(squash(w)) !== -1) score += 3; // "raywhiterealty.com.au"
      });
      t.subj.forEach(function (w) { if (hasWord(st, w)) score += 1; });
      if (score > 0 && (!best || score > best.score)) { second = best ? best.score : 0; best = { type: t, score: score }; }
      else if (best && score > second) second = score;
    });
    if (!best || best.score < 2) return null;
    // Employers are mostly seen through subjects. Payslips beat a weak name match.
    var emp = TYPES.filter(function (t) { return t.id === 'employer'; })[0];
    var empSubj = emp.subj.filter(function (w) { return hasWord(st, w); }).length;
    if (empSubj >= 2 && best.type.id !== 'employer' && best.type.group !== 'C') return { type: emp, score: empSubj };
    // Real estate agent emailing about a sale, not a rental.
    if (best.type.id === 'rental' && TYPE_BY_ID['property-sales'].subj.filter(function (w) { return hasWord(st, w); }).length >= 2 &&
      !hasWord(st, 'rental application') && !hasWord(st, 'tenancy')) return { type: TYPE_BY_ID['property-sales'], score: best.score };
    if (second && second === best.score && best.score < 4) return null; // a tie on weak signals isn't clear
    return best;
  }

  // Did it go ahead (approved, got the job, loan settled), or was it turned down?
  var WENT_AHEAD = {
    rental: ['lease agreement', 'tenancy agreement', 'application approved', 'approved', 'routine inspection', 'rent receipt', 'rent increase', 'bond lodg', 'entry condition', 'welcome to your new home', 'keys', 'vacate', 'final inspection', 'lease renewal'],
    job: ['letter of offer', 'offer of employment', 'employment contract', 'welcome aboard', 'first day', 'onboarding', 'induction', 'congratulations'],
    broker: ['settlement', 'settled', 'unconditional approval', 'formal approval', 'loan contract', 'loan documents', 'unconditionally approved'],
    'insurance-quote': ['policy schedule', 'certificate of insurance', 'renewal', 'your policy', 'policy number', 'welcome to'],
    employer: []
  };
  var TURNED_DOWN = ['unsuccessful', 'not been successful', 'not successful', 'declined', 'regret to', 'another applicant', 'has been leased', 'no longer available', 'not proceed', 'not progressing', 'other candidates', 'position has been filled'];

  function statusOf(s, type) {
    var st = subjText(s);
    var ahead = (WENT_AHEAD[type.id] || []).some(function (w) { return hasWord(st, w); });
    var down = TURNED_DOWN.some(function (w) { return hasWord(st, w); });
    return { ahead: ahead && !down, down: down };
  }

  // Signs a person is a real person, not a business: a shared domain with no business signs.
  function personLike(s) {
    if (!s.shared) return false;
    var lt = s.key.split('@')[0];
    return !s.unsub && !typeOf(s) && !/\d{3,}|info|admin|office|enquir|sales|shop|store|studio|realty|plumb|electric|build|clean|garden|photo|design|cafe|salon|beauty|nails|tutor|music|cater|events|motors|repairs|services|consult|group|co\b|pty|ltd/i.test(lt + ' ' + Object.keys(s.names).join(' '));
  }

  var STATE_REASON = {
    finished: 'Looks finished: no contact for over a year.',
    turnedDown: 'Looks finished: it didn\u2019t go ahead, and there\u2019s been no contact for over a year.',
    recent: 'You\u2019ve been in touch in the last 12 months, so we\u2019ve left it alone.',
    active: 'This still looks active, so we\u2019ve left it alone.',
    ended: 'Looks like this has ended. They may need to keep some records, so we suggest stripping it back.',
    current: 'This looks current, so we\u2019ve left it alone.',
    law: 'They may have to keep these records by law.',
    mayKeep: 'They may need to keep some records, so we suggest stripping it back.',
    notsure: 'We\u2019re not sure what this is. Choose only if you know them.',
    person: 'Looks like a person, not a business.'
  };

  /*
   * Person or business, type and suggested choice.
   * Returns { kind: 'person'|'business'|'notsure'|'newsletter', type, group, choice, reason, docs:[{label, found, date}] }
   */
  function judge(s, now) {
    now = now || Date.now();
    var quiet = s.last && now - s.last > YEAR;
    var interacted = s.sentCount > 0 || Object.keys(s.addresses).some(function (a) { return s.addresses[a].sentTo > 0; }) || Object.keys(s.tags).length > 0;
    if (personLike(s)) return { kind: 'person', choice: null, reason: STATE_REASON.person, docs: [] };
    var t = typeOf(s);
    var found = Object.keys(s.docs);
    if (!t) {
      if (s.shared || interacted || found.length) return { kind: 'notsure', choice: null, reason: STATE_REASON.notsure, docs: docList(null, s) };
      return { kind: 'newsletter', choice: null, reason: '', docs: [] };
    }
    var type = t.type, st = statusOf(s, type), choice, reason;
    if (s.shared && t.score < 4) return { kind: 'notsure', type: type, choice: null, reason: STATE_REASON.notsure, docs: docList(type, s) };
    if (type.group === 'C') { choice = 'skip'; reason = STATE_REASON.law; }
    else if (type.id === 'employer' || (type.id === 'job' && st.ahead)) {
      choice = quiet ? 'strip' : 'skip'; reason = quiet ? STATE_REASON.ended : STATE_REASON.current;
    } else if (type.group === 'A') {
      if (st.ahead) { choice = quiet ? 'strip' : 'skip'; reason = quiet ? STATE_REASON.ended : STATE_REASON.current; }
      else if (quiet) { choice = 'delete'; reason = st.down ? STATE_REASON.turnedDown : STATE_REASON.finished; }
      else { choice = 'skip'; reason = STATE_REASON.recent; }
    } else {
      choice = quiet ? 'strip' : 'skip'; reason = quiet ? STATE_REASON.mayKeep : STATE_REASON.recent;
    }
    // Agents, brokers and clinics you're still dealing with: leave alone.
    if (!quiet && choice !== 'skip') { choice = 'skip'; reason = STATE_REASON.recent; }
    return { kind: 'business', type: type, group: type.group, wentAhead: st.ahead, turnedDown: st.down, choice: choice, reason: reason, docs: docList(type, s) };
  }

  // Documents we found proof of (sent as attachments) first, then what this type "may hold".
  function docList(type, s) {
    var out = [];
    Object.keys(s.docs).forEach(function (d) { out.push({ label: d, found: true, date: s.docs[d] }); });
    ((type && type.docs) || []).forEach(function (d) { if (!s.docs[d]) out.push({ label: d, found: false }); });
    return out;
  }

  /* ---------- What we found, in words ---------- */

  function monthYear(ms) { return new Date(ms).toLocaleDateString('en-AU', { month: 'long', year: 'numeric' }); }
  function year(ms) { return new Date(ms).getFullYear(); }

  // "You sent 3 attachments in March 2016, including 'drivers licence.pdf'."
  function evidence(s) {
    var att = s.attachments.slice().sort(function (a, b) { return a.date - b.date; });
    if (att.length) {
      var withDoc = att.filter(function (a) { return docsIn(a.name).length; });
      var pick = (withDoc[0] || att[0]);
      var span = year(att[0].date) === year(att[att.length - 1].date) ? 'in ' + monthYear(att[0].date) : 'between ' + year(att[0].date) + ' and ' + year(att[att.length - 1].date);
      return 'You sent ' + DB.plural(att.length, 'attachment', 'attachments') + ' ' + span + ', including \u2018' + pick.name + '\u2019.';
    }
    if (!s.first) return '';
    var y1 = year(s.first), y2 = year(s.last);
    return 'Emails ' + (y1 === y2 ? 'in ' + y1 : 'from ' + y1 + ' to ' + y2) + '.';
  }

  // One short live line about a real find, for the loading screen. '' if nothing worth saying.
  var FIND_LINES = { rental: 'a rental application', job: 'a job application', employer: 'payslips from an old job', broker: 'a loan application',
    hotel: 'a hotel booking', hire: 'a car hire', travel: 'a travel booking', 'insurance-quote': 'an insurance quote', 'test-drive': 'a test drive',
    migration: 'a visa application', events: 'an event entry', education: 'an enrolment' };
  var FIND_DOCS = { 'ID copies': 'ID', 'Payslips': 'payslips', 'Bank statements': 'bank statements', 'Resume': 'a resume', 'Tax returns': 'tax returns',
    'References': 'references', 'Visa details': 'visa documents', 'Police check': 'a police check', 'Rental ledger': 'a rental ledger' };
  function findLine(s, type) {
    if (!type || !FIND_LINES[type.id] || !s.first) return '';
    var docs = Object.keys(s.docs);
    if (docs.length) return 'Found ' + (FIND_DOCS[docs[0]] || 'documents') + ' you sent with ' + FIND_LINES[type.id] + ' in ' + year(s.docs[docs[0]] || s.first);
    return 'Found ' + FIND_LINES[type.id] + ' from ' + year(s.first);
  }

  /* ---------- Who to write to ---------- */

  // An address the person actually dealt with. Shared role addresses before staff. Never no-reply. Never guessed.
  function pickAddress(s) {
    var list = Object.keys(s.addresses).filter(function (a) { return DB.isEmail(a) && !isNoReply(a); });
    if (!list.length) return '';
    function score(a) {
      var x = s.addresses[a];
      return (x.sentTo ? 100 + Math.min(x.sentTo, 20) : 0) + (isRole(a) ? 50 : 0) + (x.replyTo ? 20 : 0) + Math.min(x.received, 20);
    }
    // Prefer a role address; among role and staff, prefer ones they wrote to.
    var roles = list.filter(isRole);
    var pool = roles.length ? roles : list;
    return pool.sort(function (a, b) { return score(b) - score(a); })[0];
  }

  /*
   * Can we write to this business, and where? Runs before anything is offered for sending.
   *   ready   : an address a person reads. Offered as usual.
   *   check   : might work. Shown with the reason and never selected for the person.
   *   blocked : can't work (no-reply, tracking address, another company's software). Never sent.
   * grade: P = privacy contact confirmed on their own page (data/contacts.json), A = the person wrote to it,
   *        B = it sent ordinary (not bulk) mail, C = it only ever sent bulk mail.
   * dir: { baseDomain: { name, privacyEmail, requestFormUrl } } from data/contacts.json. Optional.
   */
  var STALE = 2 * YEAR;
  function contactFor(s, now, dir) {
    now = now || Date.now();
    function out(status, email, grade, reason, more) {
      var o = { status: status, email: email || '', grade: grade || '', reason: reason };
      Object.keys(more || {}).forEach(function (k) { o[k] = more[k]; });
      return o;
    }
    if (!s) return out('blocked', '', '', 'No address found.');
    var known = dir && !s.shared ? dir[s.key] : null;
    if (known && known.privacyEmail && DB.isEmail(known.privacyEmail)) {
      return out('ready', known.privacyEmail, 'P', 'Their privacy address, from their own privacy page.', { known: known.name || '' });
    }
    var form = known && known.requestFormUrl ? known.requestFormUrl : '';
    var all = Object.keys(s.addresses || {}).filter(function (a) { return DB.isEmail(a); });

    if (s.shared) {
      var px = s.addresses[s.key];
      if (px && px.sentTo > 0 && !isNoReply(s.key)) return out('check', s.key, 'A', 'A personal mailbox, not a business address. Only send if you know who reads it.');
      return out('blocked', '', '', 'A personal mailbox you never wrote to.');
    }
    var plat = platformOf(s.domain) || (all.length && all.every(function (a) { return platformOf(a.split('@')[1]); }) ? platformOf(all[0].split('@')[1]) : null);
    if (plat) {
      return out('blocked', '', '', 'This came from ' + (plat.name ? plat.name + ', ' : '') + plat.words + ' that another business used to email you. ' +
        'The business itself holds your details, so write to them instead.', { platform: plat.name || plat.words });
    }
    var live = all.filter(function (a) { return !isNoReply(a) && !isMachine(a) && !platformOf(a.split('@')[1]); });
    if (!live.length) {
      return out('blocked', '', '', form ? 'They take privacy requests through a web form, not by email.' :
        all.length ? 'They only wrote from automatic addresses that nobody reads.' : 'No address found.', form ? { form: form } : null);
    }
    function gradeOf(a) {
      var x = s.addresses[a];
      if (x.sentTo > 0) return 'A';
      return x.received - (x.bulk || 0) > 0 || (x.replyTo > 0 && !s.unsub) ? 'B' : 'C';
    }
    function score(a) {
      var x = s.addresses[a];
      return (isPrivacyAddress(a) ? 400 : 0) + 'CBA'.indexOf(gradeOf(a)) * 100 + (isRole(a) ? 60 : 0) + (isMailHost(a.split('@')[1]) ? -80 : 0) +
        Math.min(x.sentTo, 20) + Math.min(x.received, 10) / 10;
    }
    var best = live.slice().sort(function (a, b) { return score(b) - score(a) || (a < b ? -1 : 1); })[0];
    var g = gradeOf(best), x = s.addresses[best], seen = x.last || s.last || 0;
    var more = { seen: seen };
    if (form) more.form = form;
    if (/\.gov(\.au)?$/.test(s.domain)) return out('check', best, g, 'A government agency. They handle privacy requests through their own process.', more);
    if (isPrivacyAddress(best)) return out('ready', best, g, 'Their privacy address, as it appeared in your emails.', more);
    if (g === 'C') return out('check', best, g, 'This address only ever sent you bulk mail, so a reply to it may not be read.', more);
    if (isMailHost(best.split('@')[1]) && g !== 'A') return out('check', best, g, 'This address is set up for sending mail, so a reply to it may not be read.', more);
    if (isRole(best)) return out('ready', best, g, g === 'A' ? 'A shared mailbox you have written to.' : 'A shared mailbox at this business.', more);
    if (g === 'A' && seen && now - seen < STALE) return out('ready', best, g, 'An address you have written to.', more);
    return out('check', best, g, 'Not a general or privacy mailbox' + (seen ? ', last seen in ' + year(seen) : '') + '. The person may have left, or it may not reach the right team.', more);
  }

  /*
   * The same business under two web addresses (hays.com and hays.co.jp, primerecruit.com.au and .net.au).
   * items: [{ key, domain, contact, last }]. Returns { key: keeperKey } for every item that isn't the one to keep.
   */
  function duplicates(items) {
    var groups = {}, outMap = {};
    var rank = { ready: 2, check: 1, blocked: 0 };
    items.forEach(function (it) {
      var label = orgDomain(it.domain).split('.')[0];
      if (label.length < 4) return;
      (groups[label] = groups[label] || []).push(it);
    });
    Object.keys(groups).forEach(function (label) {
      var g = groups[label];
      if (g.length < 2) return;
      g.sort(function (a, b) {
        return (rank[b.contact.status] - rank[a.contact.status]) || ('CBAP'.indexOf(b.contact.grade || 'C') - 'CBAP'.indexOf(a.contact.grade || 'C')) || ((b.last || 0) - (a.last || 0));
      });
      g.slice(1).forEach(function (it) { outMap[it.key] = g[0].key; });
    });
    return outMap;
  }

  /* ---------- Email wording for forgotten businesses ---------- */
  // LAWYER CHECK NEEDED. Polite requests only. No claim that anyone is breaking the law.

  function period(s) {
    if (!s.first) return 'a while ago';
    var y1 = year(s.first), y2 = year(s.last || s.first);
    if (y1 === y2) return 'around ' + monthYear(s.first);
    return 'between ' + y1 + ' and ' + y2;
  }
  function listWords(items) {
    items = items.map(function (x) { return x.charAt(0).toLowerCase() + x.slice(1); });
    if (items.length <= 1) return items.join('');
    return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
  }
  var DOC_WORDS = { 'ID copies': 'copies of my ID', 'Payslips': 'payslips', 'Bank statements': 'bank statements', 'References': 'references',
    'Resume': 'my resume', 'Rental ledger': 'rental ledgers', 'Visa details': 'visa documents', 'Police check': 'police checks',
    'Tax returns': 'tax returns', 'Passport details': 'passport details', 'Card details': 'saved card details', 'Selfie or photo': 'photos of me' };

  function docsPhrase(docs) {
    var words = docs.map(function (d) { return DOC_WORDS[d.label] || d.label.toLowerCase(); });
    return words.filter(function (w, i) { return words.indexOf(w) === i; }).slice(0, 6);
  }

  // kind: rental | broker | employer | recruiter | general. choice: delete | strip.
  function draftForgotten(s, judged, choice, user, opts) {
    opts = opts || {};
    var name = DB.cleanHeader(user.name) || '[Your name]', email = DB.cleanHeader(user.email) || '[your email address]';
    var biz = opts.name || displayName(s);
    var when = period(s);
    var kind = (judged.type && judged.type.kind) || 'general';
    var docs = docsPhrase(judged.docs || []);
    var docsLine = docs.length ? listWords(docs) : 'any documents I gave you';
    var intro = {
      rental: 'I contacted you ' + when + ' about renting a property, using this email address, ' + email + '. As part of that, you may have received documents from me, such as ' + docsLine + '.',
      broker: 'I contacted you ' + when + ' about a loan, using this email address, ' + email + '. As part of that, you may have received documents from me, such as ' + docsLine + '.',
      employer: 'I worked for you ' + when + ', and we emailed using this address, ' + email + '. You may still hold records about me, such as ' + docsLine + '.',
      recruiter: 'I contacted you ' + when + ' about a job, using this email address, ' + email + '. As part of that, you may have received documents from me, such as ' + docsLine + '.',
      general: 'We dealt with each other ' + when + ', using this email address, ' + email + '. You may hold personal information about me' + (docs.length ? ', such as ' + docsLine : '') + '.'
    }[kind];
    var ask = choice === 'strip' ?
      'Please delete any of my personal information you no longer need' + (docs.length ? ', including ' + docsLine : '') + '.' :
      'Please delete all of my personal information' + (docs.length ? ', including ' + docsLine : '') + '.';
    var keep = kind === 'employer' ?
      'I understand you may need to keep some employment records for a set time. If so, please tell me what you\u2019re keeping, why, and until when, and delete the rest.' :
      'If you need to keep anything for a set time, please tell me what you\u2019re keeping, why, and until when, and delete the rest.';
    return 'Hi ' + biz + ',\n\n' + intro + '\n\n' + ask +
      ' This includes copies in email inboxes, shared drives and any files saved on computers.' +
      '\n\nIf you used another service to handle my details, such as an application, payroll or customer system, please ask them to delete my details too.' +
      '\n\n' + keep +
      '\n\nIf you have any questions, please ask them all in one reply. If this isn\u2019t enough to find my details, please tell me what you need.' +
      '\n\nWhen it\u2019s done, please confirm what you deleted.' +
      '\n\nThanks,\n' + name;
  }

  /* ---------- Breach notes ---------- */

  var SKIP_FLAGS = ['IsFabricated', 'IsSpamList', 'IsMalware', 'IsStealerLog', 'IsRetired', 'IsSensitive'];

  // hibp: Have I Been Pwned's public list. au: our own au-breaches.json entries. Returns { domain: [breach] }.
  function breachIndex(hibp, au) {
    var idx = {};
    function add(domain, b) {
      domain = DB.baseDomain(String(domain || '').toLowerCase().replace(/^www\./, ''));
      if (!domain || domain.indexOf('.') === -1) return;
      (idx[domain] = idx[domain] || []).push(b);
    }
    (hibp || []).forEach(function (b) {
      if (!b || b.IsVerified !== true || SKIP_FLAGS.some(function (f) { return b[f] === true; })) return;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.BreachDate || ''))) return;
      add(b.Domain, { name: String(b.Title || b.Name || ''), date: b.BreachDate, classes: (b.DataClasses || []).map(String).slice(0, 12),
        url: 'https://haveibeenpwned.com/Breach/' + encodeURIComponent(String(b.Name || '')), source: 'Have I Been Pwned' });
    });
    (au || []).forEach(function (e) {
      if (!e || !/^\d{4}-\d{2}-\d{2}$/.test(String(e.breachDate || '')) || !/^https:\/\//.test(String(e.officialNotice || ''))) return;
      (e.domains || []).forEach(function (d) {
        add(d, { name: String(e.company || ''), date: e.breachDate, classes: (e.dataTypes || []).map(String).slice(0, 12), url: e.officialNotice, source: 'Official notice' });
      });
    });
    Object.keys(idx).forEach(function (d) {
      // The same breach can appear in both lists: keep one per date.
      var seen = {};
      idx[d] = idx[d].filter(function (b) { if (seen[b.date]) return false; seen[b.date] = true; return true; })
        .sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    });
    return idx;
  }

  // Exact match on any of the company's domains. Never on name. null when there's no clear match.
  function breachFor(domains, idx) {
    if (!idx) return null;
    var all = [], seen = {};
    (domains || []).forEach(function (d) {
      var key = DB.baseDomain(String(d || '').toLowerCase());
      if (isShared(key)) return;
      (idx[key] || []).forEach(function (b) { if (!seen[b.date + b.name]) { seen[b.date + b.name] = true; all.push(b); } });
    });
    if (!all.length) return null;
    all.sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    var latest = all[0];
    var label = 'Breached in ' + latest.date.slice(0, 4) + (all.length > 1 ? ' (and ' + (all.length - 1) + ' earlier)' : '');
    return { label: label, latest: latest, earlier: all.length - 1 };
  }

  /* ---------- Tiles for businesses with no logo ---------- */

  // Pairs of background and text colour, all at least 4.5:1 contrast.
  var TILE_COLOURS = [['#1f3a5f', '#ffffff'], ['#7a2e3a', '#ffffff'], ['#2f5d3a', '#ffffff'], ['#5b3f8c', '#ffffff'], ['#8a4b0f', '#ffffff'],
    ['#0f5e66', '#ffffff'], ['#3c3c3c', '#ffffff'], ['#ffe14d', '#111111'], ['#d9e8ff', '#0d2a52'], ['#ffd9cf', '#5a1a0a'],
    ['#dff3e4', '#173d22'], ['#efe2ff', '#3b1e66']];
  function hash(s) { var h = 2166136261; for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function tile(name) {
    var words = String(name || '?').replace(/[^A-Za-z0-9& ]+/g, ' ').trim().split(/\s+/).filter(function (w) { return !/^(the|and|&|of|pty|ltd|limited|group|au|australia)$/i.test(w); });
    var initials = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
    var c = TILE_COLOURS[hash(String(name).toLowerCase()) % TILE_COLOURS.length];
    return { initials: initials, bg: c[0], fg: c[1], index: hash(String(name).toLowerCase()) % TILE_COLOURS.length };
  }

  /* ---------- Gmail searches that find interesting emails early ---------- */

  var SIGNALS = [
    { tag: 'docs-sent', max: 300, q: 'in:sent has:attachment filename:(licence OR license OR passport OR payslip OR "pay slip" OR statement OR resume OR cv OR visa OR "police check" OR "tax return" OR reference OR medicare OR id)' },
    { tag: 'sent-attach', max: 300, q: 'in:sent has:attachment subject:(application OR rental OR tenancy OR lease OR resume OR job OR loan OR "pre-approval" OR payslip OR documents OR enrolment)' },
    { tag: 'activity', max: 600, q: 'subject:("rental application" OR "tenancy application" OR tenancy OR lease OR bond OR "routine inspection" OR "pre-approval" OR preapproval OR payslip OR "pay slip" OR resume OR interview OR enrolment OR enrollment OR "your application" OR "booking confirmation" OR reservation OR "your stay" OR itinerary OR "test drive" OR "visa application" OR "your quote") -in:chats' }
  ];

  return {
    SHARED: SHARED, isShared: isShared, parseList: parseList, senderKey: senderKey, partyKeys: partyKeys, queryFor: queryFor, hostsOf: hostsOf, isBulk: isBulk,
    isNoReply: isNoReply, isRole: isRole, docsIn: docsIn, addRecord: addRecord, displayName: displayName, nameFromDomain: nameFromDomain,
    TYPES: TYPES, TYPE_BY_ID: TYPE_BY_ID, typeOf: typeOf, statusOf: statusOf, personLike: personLike, judge: judge,
    evidence: evidence, findLine: findLine, pickAddress: pickAddress, contactFor: contactFor, duplicates: duplicates, isMachine: isMachine, platformOf: platformOf, isMailHost: isMailHost, isPrivacyAddress: isPrivacyAddress, draftForgotten: draftForgotten, period: period,
    breachIndex: breachIndex, breachFor: breachFor, tile: tile, SIGNALS: SIGNALS, STATE_REASON: STATE_REASON
  };
});
