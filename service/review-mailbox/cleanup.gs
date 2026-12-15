/**
 * DeleteBot review mailbox: permanently delete every email older than 6 days, including from Bin and Spam.
 * Runs daily, so nothing is ever older than 7 days.
 *
 * Setup (in the review mailbox's own Google account, a Workspace mailbox used for nothing else):
 *  1. script.google.com > New project. Paste this file.
 *  2. Services (+) > add "Gmail API" (Advanced Gmail service). Permanent delete needs it.
 *  3. Run installTrigger() once and allow access (it asks for full Gmail access, which
 *     permanent delete needs).
 *  4. Run proof() after the first daily run. It shows that nothing older than 6 days is left anywhere,
 *     and that the deleted IDs are gone for good.
 *
 * Logs counts and IDs only, never senders, subjects or content.
 */
var MAX_AGE_DAYS = 6;
var QUERY = 'in:anywhere older_than:' + MAX_AGE_DAYS + 'd';

function listIds_(api, query) {
  var ids = [], token;
  do {
    var r = api.list('me', { q: query, includeSpamTrash: true, maxResults: 500, pageToken: token });
    (r.messages || []).forEach(function (m) { ids.push(m.id); });
    token = r.nextPageToken;
  } while (token);
  return ids;
}

// api: Gmail.Users.Messages (or a fake in tests). Returns what it deleted.
function cleanup_(api) {
  var ids = listIds_(api, QUERY);
  for (var i = 0; i < ids.length; i += 1000) {
    // batchDelete removes messages immediately and permanently. They don't go to the Bin.
    api.batchDelete({ ids: ids.slice(i, i + 1000) }, 'me');
  }
  return ids;
}

function dailyCleanup() {
  var ids = cleanup_(Gmail.Users.Messages);
  var props = PropertiesService.getScriptProperties();
  props.setProperty('lastRun', new Date().toISOString());
  props.setProperty('lastCount', String(ids.length));
  props.setProperty('lastSample', JSON.stringify(ids.slice(0, 5))); // IDs only, for proof()
  console.log('Deleted ' + ids.length + ' messages permanently.');
}

function proof_(api, sample) {
  var left = listIds_(api, QUERY).length;
  var gone = sample.map(function (id) {
    try { api.get('me', id, { format: 'minimal' }); return false; } catch (e) { return /not found|404/i.test(String(e)); }
  });
  return { olderThanLimitLeft: left, sampleChecked: sample.length, sampleAllGone: gone.every(Boolean) };
}

function proof() {
  var props = PropertiesService.getScriptProperties();
  var result = proof_(Gmail.Users.Messages, JSON.parse(props.getProperty('lastSample') || '[]'));
  result.lastRun = props.getProperty('lastRun');
  result.lastCount = props.getProperty('lastCount');
  console.log(JSON.stringify(result));
  return result;
}

function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'dailyCleanup') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('dailyCleanup').timeBased().everyDays(1).atHour(3).create();
}

if (typeof module !== 'undefined') module.exports = { cleanup_: cleanup_, proof_: proof_, QUERY: QUERY };
