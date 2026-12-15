-- The only data the service keeps.
-- checkins: one row per person who said yes to check-ins. Deleted after the day-30 email,
-- straight away on unsubscribe, and never kept past 37 days.
CREATE TABLE IF NOT EXISTS checkins (
  code    TEXT PRIMARY KEY,   -- random unsubscribe code
  email   TEXT NOT NULL,      -- confirmed by Google's sign-in token
  sent_on TEXT NOT NULL,      -- YYYY-MM-DD the requests were sent
  sent7   INTEGER NOT NULL DEFAULT 0,
  sent30  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS checkins_email ON checkins (email);
-- send_counts: rate limit for summaries. key is an HMAC of day + email with a secret key,
-- so it can't be turned back into an address. Rows older than today are deleted daily.
CREATE TABLE IF NOT EXISTS send_counts (
  key TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  n   INTEGER NOT NULL
);
