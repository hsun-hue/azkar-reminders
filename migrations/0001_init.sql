-- each phone: a random id, the push address its browser gave it, and its language
CREATE TABLE IF NOT EXISTS subs (
  id       TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  p256dh   TEXT NOT NULL,
  auth     TEXT NOT NULL,
  lang     TEXT NOT NULL DEFAULT 'en',
  updated  INTEGER NOT NULL
);
-- its next reminders: when, and which prayer
CREATE TABLE IF NOT EXISTS due (
  sub TEXT NOT NULL,
  t   INTEGER NOT NULL,
  k   TEXT NOT NULL,
  PRIMARY KEY (sub, t, k)
);
CREATE INDEX IF NOT EXISTS due_t ON due (t);
-- this server's own push keys (made on first use)
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
