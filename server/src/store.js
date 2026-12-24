import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { classify, hasTeamView, SELF_WINDOW, TEAM_RESULT } from './classify.js';
import { DEVICE_PREFIX, deviceName, hotSigns } from './hot.js';

export const OWNER = 'owner';

/**
 * Every entry that would cover an address: the address itself, its domain, and each domain above that.
 * Looking these up avoids reading whole lists for each email sent.
 */
function neverTrackEntries(email) {
  const parts = email.slice(email.lastIndexOf('@') + 1).split('.');
  return [email, ...parts.slice(0, -1).map((_, i) => `@${parts.slice(i).join('.')}`)];
}
const DAY = 86_400_000;
const TEMPORARY_PASSWORD = 3 * DAY;
const ACTIVE_DAYS = 7; // Someone is active if they sent a tracked email this recently.
const VERSION_WINDOW = 7 * DAY; // Ignores sign-ins that haven't been used recently.
const SEEN_EVERY = 3_600_000; // The extension checks in every minute, so only save that once an hour.
const PAGE_SIZE = 300;
const RESULTS_VERSION = 2; // Raise this whenever classify.js changes, so saved results are worked out again.
const MAX_EVENTS = 500;
const UNDO_WINDOW = 120_000;
const ALERT_WINDOW = 4 * DAY; // Covers a long weekend. A longer window makes every check read more rows.
const REPEAT_GAP = 5 * 60_000; // Mail apps can load an image several times, so bursts count as one alert.
const NOTIFY_DELAY = 35_000; // Longer than the self-view window, so own views are known first.
const DUE_AT = `CASE WHEN sent_at IS NOT NULL AND reminder_days > 0 AND replied_at IS NULL
  AND reminder_dismissed_at IS NULL THEN sent_at + reminder_days * ${DAY} END`;
const MAX_VIEWS = 500;
const MAX_NEVER_TRACK = 500;
const SESSION_LENGTH = { web: 30 * DAY, extension: 180 * DAY };
const MAX_FAILURES = 10;
const FAILURE_WINDOW = 15 * 60_000;
const newToken = () => randomBytes(16).toString('base64url');
const newKey = () => randomBytes(32).toString('base64url');
// Sign-in tokens are long and random, so a plain SHA-256 hash is enough. Passwords use scrypt instead.
const hashKey = (key) => createHash('sha256').update(key).digest('hex');

/**
 * `db` is a small wrapper with exec, prepare, transaction and close. Node and Cloudflare each
 * provide one, so both share every account and privacy rule below.
 */
export function createStore(db, ownerLogin, now = Date.now, { timeZone = 'UTC' } = {}) {
  const calendar = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' });
  // The owner's sign-in comes from the server settings and is never saved in the database.
  const owner = { email: ownerLogin.email.trim().toLowerCase(), password: ownerLogin.password.trim() };
  const { transaction } = db;

  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
        key_hash TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        pixel_token TEXT NOT NULL UNIQUE,
        recipient TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        sent_at INTEGER,
        replied_at INTEGER,
        muted INTEGER NOT NULL DEFAULT 0,
        reminder_days INTEGER NOT NULL DEFAULT 3,
        reminder_dismissed_at INTEGER
      );
      -- Links outlive their message: they are already in someone's inbox and must keep working.
      CREATE TABLE IF NOT EXISTS links (
        token TEXT PRIMARY KEY,
        message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        url TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('open', 'click')),
        link_token TEXT,
        at INTEGER NOT NULL,
        client TEXT NOT NULL,
        own INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS self_views (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_message ON events(message_id, at);
      CREATE INDEX IF NOT EXISTS self_views_message ON self_views(message_id, at);
      CREATE INDEX IF NOT EXISTS links_message ON links(message_id);
    `);

    const columns = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));

    // Databases from the access key version: all old keys stop working. `key_hash` is no longer used.
    const userColumns = columns('users');
    if (!userColumns.has('email')) {
      db.exec(`
        ALTER TABLE users ADD COLUMN email TEXT;
        ALTER TABLE users ADD COLUMN password_hash TEXT;
        ALTER TABLE users ADD COLUMN must_change INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE users ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE users ADD COLUMN failures_until INTEGER NOT NULL DEFAULT 0;
        UPDATE users SET key_hash = 'unused:' || id;
      `);
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users(email);
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('web', 'extension')),
        expires_at INTEGER NOT NULL,
        binding TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    `);

    // Temporary passwords are often shared in messages, so they expire. Existing ones get the full time from now.
    if (!columns('users').has('temporary_until')) {
      db.exec('ALTER TABLE users ADD COLUMN temporary_until INTEGER');
      db.prepare('UPDATE users SET temporary_until = ? WHERE must_change = 1').run(now() + TEMPORARY_PASSWORD);
    }
    // Each person chooses whether teammates' views count in their own results. Changes don't send alerts about old activity.
    if (!columns('users').has('ignore_team')) {
      db.exec(`ALTER TABLE users ADD COLUMN ignore_team INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE users ADD COLUMN ignore_team_at INTEGER NOT NULL DEFAULT 0`);
    }
    // Saved for each sign-in, because someone's Chrome profiles can have different versions.
    // `seen_at` is empty until that sign-in is used, and the version is empty for extensions before 0.8.
    if (!columns('sessions').has('seen_at')) {
      db.exec('ALTER TABLE sessions ADD COLUMN version TEXT; ALTER TABLE sessions ADD COLUMN seen_at INTEGER');
    }
    // When someone finished or skipped the walkthrough. People already using Sentlight don't need it,
    // so this runs before a new owner account is added below.
    if (!columns('users').has('welcomed_at')) {
      db.exec('ALTER TABLE users ADD COLUMN welcomed_at INTEGER');
      db.prepare('UPDATE users SET welcomed_at = ? WHERE must_change = 0').run(now());
    }

    const saved = db.prepare('SELECT * FROM users WHERE id = ?').get(OWNER);
    if (!saved) {
      db.prepare("INSERT INTO users (id, name, role, key_hash, created_at, must_change) VALUES (?, 'Owner', 'admin', ?, ?, 0)")
        .run(OWNER, `unused:${OWNER}`, now());
    } else if (saved.role !== 'admin' || !saved.active || saved.must_change) {
      db.prepare("UPDATE users SET role = 'admin', active = 1, must_change = 0 WHERE id = ?").run(OWNER);
    }

    // Databases from the single-person version: existing history belongs to the owner.
    const messageColumns = columns('messages');
    if (!messageColumns.has('user_id')) {
      db.exec('ALTER TABLE messages ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE');
      db.prepare('UPDATE messages SET user_id = ?').run(OWNER);
    }
    // `revision` changes whenever an account's email data does, so routine checks can stop early.
    if (!columns('users').has('revision')) {
      db.exec('ALTER TABLE users ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
    }
    // Set when the extension noticed the reply. `reply_ignored` is set if its owner then says there wasn't one.
    if (!messageColumns.has('reply_detected')) {
      db.exec(`ALTER TABLE messages ADD COLUMN reply_detected INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE messages ADD COLUMN reply_ignored INTEGER NOT NULL DEFAULT 0`);
    }
    // Marks views by teammates. It doesn't record which teammate.
    if (!columns('self_views').has('team')) db.exec('ALTER TABLE self_views ADD COLUMN team INTEGER NOT NULL DEFAULT 0');
    // Addresses and domains that are never tracked. The team's shared list has no user.
    db.exec(`
      CREATE TABLE IF NOT EXISTS never_track (
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        entry TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS never_track_entry ON never_track(coalesce(user_id, ''), entry);
      CREATE INDEX IF NOT EXISTS never_track_user ON never_track(user_id);
    `);
    if (!messageColumns.has('due_at')) {
      db.exec('ALTER TABLE messages ADD COLUMN due_at INTEGER');
      db.exec('ALTER TABLE messages ADD COLUMN touched_at INTEGER');
      db.exec(`UPDATE messages SET due_at = ${DUE_AT},
        touched_at = (SELECT max(at) FROM events WHERE message_id = messages.id)`);
    }
    // Group emails keep every recipient here as JSON. It's empty for emails to one person.
    if (!messageColumns.has('recipients')) db.exec('ALTER TABLE messages ADD COLUMN recipients TEXT');
    // When someone chose an alert for every open. Empty means only the first open.
    if (!messageColumns.has('every_since')) db.exec('ALTER TABLE messages ADD COLUMN every_since INTEGER');
    // Each email's classified activity, as JSON. Cleared whenever that activity changes, then saved when next read.
    // Without it, every refresh would reread every open, click, link and view.
    if (!messageColumns.has('results')) db.exec('ALTER TABLE messages ADD COLUMN results TEXT');
    // For spotting forwards. `device` is a short code that only means something within one email, never the
    // reader's browser details. `country` is a two-letter code from Cloudflare. Both are empty when unknown.
    if (!columns('events').has('device')) {
      db.exec('ALTER TABLE events ADD COLUMN device TEXT; ALTER TABLE events ADD COLUMN country TEXT');
    }
    // For the admin activity view. Kept apart from email data, so admins never need to read any.
    if (!columns('users').has('tracked_at')) {
      db.exec(`ALTER TABLE users ADD COLUMN tracked_at INTEGER;
        ALTER TABLE users ADD COLUMN extension_at INTEGER;
        UPDATE users SET tracked_at = (SELECT max(sent_at) FROM messages WHERE user_id = users.id)`);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS messages_user ON messages(user_id, sent_at);
      CREATE INDEX IF NOT EXISTS messages_due ON messages(user_id, due_at);
      CREATE INDEX IF NOT EXISTS messages_touched ON messages(user_id, touched_at);
    `);
  });

  const q = {
    // Private: every one of these requires the account ID.
    insert: db.prepare(`INSERT INTO messages (user_id, id, pixel_token, recipient, recipients, subject, created_at, reminder_days, every_since)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    byId: db.prepare('SELECT * FROM messages WHERE user_id = ? AND id = ?'),
    byPixel: db.prepare('SELECT * FROM messages WHERE user_id = ? AND pixel_token = ?'),
    byLink: db.prepare(`SELECT m.* FROM messages m JOIN links l ON l.message_id = m.id
      WHERE m.user_id = ? AND l.token = ?`),
    latest: db.prepare(`SELECT * FROM messages WHERE user_id = ? AND sent_at IS NOT NULL
      ORDER BY sent_at DESC, id DESC LIMIT ?`),
    older: db.prepare(`SELECT * FROM messages WHERE user_id = ? AND sent_at <= ? AND (sent_at < ? OR id < ?)
      ORDER BY sent_at DESC, id DESC LIMIT ?`),
    remove: db.prepare('DELETE FROM messages WHERE user_id = ? AND id = ? RETURNING id'),
    setDue: db.prepare(`UPDATE messages SET due_at = ${DUE_AT} WHERE user_id = ? AND id = ?`),
    recentDue: db.prepare('SELECT * FROM messages WHERE user_id = ? AND due_at > ? AND due_at <= ?'),
    recentTouched: db.prepare('SELECT * FROM messages WHERE user_id = ? AND touched_at > ?'),
    nextDue: db.prepare('SELECT min(due_at) AS at FROM messages WHERE user_id = ? AND due_at > ?'),

    // Public: used when a recipient loads an image or follows a link. Inactive accounts record nothing.
    activePixel: db.prepare(`SELECT m.id, m.user_id FROM messages m JOIN users u ON u.id = m.user_id
      WHERE m.pixel_token = ? AND u.active = 1`),
    activeLink: db.prepare(`SELECT m.id, m.user_id FROM links l JOIN messages m ON m.id = l.message_id
      JOIN users u ON u.id = m.user_id WHERE l.token = ? AND u.active = 1`),
    link: db.prepare('SELECT url FROM links WHERE token = ?'),

    // Used when a teammate's extension reports a view. Nothing about the email is returned.
    teamPixel: db.prepare(`SELECT m.id, m.user_id FROM messages m JOIN users u ON u.id = m.user_id
      WHERE m.pixel_token = ? AND m.user_id != ? AND u.active = 1 AND m.sent_at IS NOT NULL`),
    teamLink: db.prepare(`SELECT m.id, m.user_id FROM links l JOIN messages m ON m.id = l.message_id
      JOIN users u ON u.id = m.user_id WHERE l.token = ? AND m.user_id != ? AND u.active = 1 AND m.sent_at IS NOT NULL`),

    // Private: personal lists always need the account ID. Everyone can read the team's list.
    // These match the unique index, so reading a list doesn't also read the table. '' is the team's list.
    neverList: db.prepare("SELECT entry FROM never_track WHERE coalesce(user_id, '') = ? ORDER BY entry"),
    neverEntry: db.prepare("SELECT entry FROM never_track WHERE coalesce(user_id, '') = ? AND entry = ?"),
    addNever: db.prepare('INSERT OR IGNORE INTO never_track (user_id, entry) VALUES (?, ?)'),
    removeNever: db.prepare("DELETE FROM never_track WHERE coalesce(user_id, '') = ? AND entry = ?"),

    // Only used with a message that one of the queries above has already found.
    touch: db.prepare('UPDATE messages SET touched_at = ?, results = NULL WHERE id = ?'),
    clearResults: db.prepare('UPDATE messages SET results = NULL WHERE id = ?'),
    saveResults: db.prepare('UPDATE messages SET results = ? WHERE id = ?'),
    bump: db.prepare('UPDATE users SET revision = revision + 1 WHERE id = ?'),
    tracked: db.prepare('UPDATE users SET tracked_at = max(coalesce(tracked_at, 0), ?) WHERE id = ?'),
    insertLink: db.prepare('INSERT INTO links (token, message_id, url) VALUES (?, ?, ?)'),
    links: db.prepare('SELECT token, url FROM links WHERE message_id = ?'),
    events: db.prepare('SELECT * FROM events WHERE message_id = ? ORDER BY at, id'),
    countEvents: db.prepare('SELECT count(*) AS n FROM events WHERE message_id = ?'),
    addEvent: db.prepare('INSERT INTO events (message_id, kind, link_token, at, client, own, device, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    views: db.prepare('SELECT at, team FROM self_views WHERE message_id = ?'),
    lastView: db.prepare('SELECT max(at) AS at FROM self_views WHERE message_id = ? AND team = ?'),
    countViews: db.prepare('SELECT count(*) AS n FROM self_views WHERE message_id = ? AND team = ?'),
    // Views far from any open or click don't affect results.
    trimViews: db.prepare(`DELETE FROM self_views WHERE message_id = ? AND team = 0 AND at < ? AND NOT EXISTS (
      SELECT 1 FROM events e WHERE e.message_id = self_views.message_id
        AND e.at BETWEEN self_views.at - ${SELF_WINDOW} AND self_views.at + ${SELF_WINDOW})`),
    addView: db.prepare('INSERT INTO self_views (message_id, at, team) VALUES (?, ?, ?)'),

    user: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    users: db.prepare('SELECT * FROM users ORDER BY created_at, rowid'),
    addUser: db.prepare(`INSERT INTO users (id, name, email, role, password_hash, must_change, key_hash, created_at, temporary_until)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`),
    setPassword: db.prepare('UPDATE users SET password_hash = ?, must_change = ?, temporary_until = ?, failures = 0 WHERE id = ?'),
    setFailures: db.prepare('UPDATE users SET failures = ?, failures_until = ? WHERE id = ?'),
    addSession: db.prepare('INSERT INTO sessions (token_hash, user_id, kind, expires_at, binding) VALUES (?, ?, ?, ?, ?)'),
    session: db.prepare(`SELECT u.*, s.binding, s.version AS session_version, s.seen_at AS session_seen_at FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.kind = ? AND s.expires_at > ? AND u.active = 1`),
    sessionSeen: db.prepare('UPDATE sessions SET version = ?, seen_at = ? WHERE token_hash = ?'),
    versions: db.prepare("SELECT version FROM sessions WHERE user_id = ? AND kind = 'extension' AND seen_at > ? AND expires_at > ?"),
    endSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    endSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    extensionSeen: db.prepare('UPDATE users SET extension_at = ? WHERE id = ?'),
    welcomed: db.prepare('UPDATE users SET welcomed_at = ? WHERE id = ? AND welcomed_at IS NULL'),
    removeUser: db.prepare('DELETE FROM users WHERE id = ? AND active = 0 RETURNING id'),
  };

  const recipientsOf = (m) => (m.recipients ? JSON.parse(m.recipients) : [m.recipient]);

  /** Only depends on saved data, never the current time, so it can be saved until that data changes. */
  function eventsFor(m) {
    if (m.results) {
      const saved = JSON.parse(m.results);
      if (saved.version === RESULTS_VERSION) return saved.events;
    }
    const raw = q.events.all(m.id);
    const views = raw.length ? q.views.all(m.id) : [];
    const urls = new Map(raw.some((e) => e.link_token) ? q.links.all(m.id).map((l) => [l.token, l.url]) : []);
    const events = raw.map((e) => ({
      id: e.id, kind: e.kind, at: e.at,
      url: e.link_token ? urls.get(e.link_token) ?? null : null,
      device: e.device ?? null, country: e.country ?? null,
      ...classify(e, m, views, raw),
    })).map((e) => (['likely', 'possible'].includes(e.signal) && hasTeamView(e, views) ? { ...e, team: true } : e));
    // If the daily write limit has been reached, lists should still load.
    try { q.saveResults.run(JSON.stringify({ version: RESULTS_VERSION, events }), m.id); } catch { /* Try again next time. */ }
    return events;
  }

  /** `team` stays private, so results don't show when a teammate viewed an email unless those views are ignored. */
  function describe(m, ignoreTeam, saved = eventsFor(m)) {
    const counted = saved.map(({ team, ...e }) => (team && ignoreTeam ? { ...e, ...TEAM_RESULT } : e));
    const hot = m.sent_at ? hotSigns(counted, m.sent_at, recipientsOf(m).length) : [];
    // The device code is only for spotting forwards, so it stays on the server.
    const events = counted.map(({ device, ...e }) => e);
    const has = (kind, signal) => events.some((e) => e.kind === kind && e.signal === signal);
    let status = 'sent';
    if (m.replied_at) status = 'replied';
    else if (has('click', 'likely')) status = 'clicked';
    else if (has('open', 'likely')) status = 'opened';
    else if (has('open', 'possible')) status = 'possible';

    const dueAt = m.sent_at && m.reminder_days > 0 && !m.replied_at && !m.reminder_dismissed_at
      ? m.sent_at + m.reminder_days * DAY : null;
    return {
      id: m.id, recipient: m.recipient, recipients: recipientsOf(m), subject: m.subject, sentAt: m.sent_at,
      // Lets the sender's extension match an opened email exactly. Only its owner receives this.
      pixelToken: m.pixel_token,
      repliedAt: m.replied_at, replyDetected: Boolean(m.reply_detected), muted: Boolean(m.muted), reminderDays: m.reminder_days,
      everyOpen: m.every_since !== null, everySince: m.every_since,
      reminderDismissed: Boolean(m.reminder_dismissed_at),
      dueAt, isDue: dueAt !== null && dueAt <= now(), status,
      opens: events.filter((e) => e.kind === 'open' && e.signal === 'likely').length,
      clicks: events.filter((e) => e.kind === 'click' && e.signal === 'likely').length,
      hot,
      events,
    };
  }

  /**
   * `from` is the reader's user agent and country, used only to spot forwards. The user agent is never saved:
   * only a short code mixed with the email's ID, so it can't be matched across emails. Gmail and privacy
   * services load images for everyone the same way, so they say nothing about the reader.
   */
  function addEvent(m, kind, linkToken, client, own, from = {}) {
    if (q.countEvents.get(m.id).n >= MAX_EVENTS) return;
    const direct = client === 'direct' && !own;
    const device = direct && from.ua ? DEVICE_PREFIX + createHash('sha256').update(`${m.id}\n${deviceName(from.ua)}`).digest('base64url').slice(0, 12) : null;
    const country = direct && /^[A-Z]{2}$/.test(from.country ?? '') && !['XX', 'T1'].includes(from.country) ? from.country : null;
    transaction(() => {
      q.addEvent.run(m.id, kind, linkToken, now(), client, own ? 1 : 0, device, country);
      q.touch.run(now(), m.id);
      q.bump.run(m.user_id);
    });
  }

  const entries = (rows) => rows.map((row) => row.entry);
  /** Returns false if the list is full. Adding the same entry twice has no effect. */
  function addNever(userId, entry) {
    const current = entries(q.neverList.all(userId ?? ''));
    if (!current.includes(entry) && current.length >= MAX_NEVER_TRACK) return false;
    q.addNever.run(userId, entry);
    return true;
  }

  /** The only way to reach email data, always limited to one account. Teammates' views are the one exception, in selfView. */
  function mailbox(userId) {
    if (!userId) throw new Error('mailbox() needs an account ID');
    const ignoresTeam = () => Boolean(q.user.get(userId)?.ignore_team);
    const box = {
      create({ recipient, recipients = [recipient], subject, links, reminderDays, everyOpen = false }) {
        const id = newToken();
        const pixelToken = newToken();
        const tracked = links.map((url) => ({ url, token: newToken() }));
        transaction(() => {
          q.insert.run(userId, id, pixelToken, recipients[0], recipients.length > 1 ? JSON.stringify(recipients) : null,
            subject, now(), reminderDays, everyOpen ? now() : null);
          for (const l of tracked) q.insertLink.run(l.token, id, l.url);
        });
        return { id, pixelToken, links: tracked };
      },

      get(id) {
        const m = q.byId.get(userId, id);
        return m ? describe(m, ignoresTeam()) : null;
      },

      /**
       * The latest emails, plus older ones with recent activity. Pass `next` back as `before` for older ones.
       * It's null when there are no more.
       */
      page(before = null) {
        const rows = before
          ? q.older.all(userId, before.sentAt, before.sentAt, before.id, PAGE_SIZE + 1)
          : q.latest.all(userId, PAGE_SIZE + 1);
        const more = rows.length > PAGE_SIZE;
        if (more) rows.pop();
        const last = rows.at(-1);
        const extra = before || !more ? [] : recentRows().filter((m) => !rows.some((row) => row.id === m.id));
        const ignoreTeam = ignoresTeam();
        return { messages: [...rows, ...extra].map((m) => describe(m, ignoreTeam)), next: more ? `${last.sent_at}.${last.id}` : null };
      },

      markSent(id, at) {
        const m = q.byId.get(userId, id);
        if (!m) return false;
        if (m.sent_at) return true; // Retries must not move the send time.
        const time = Math.min(now(), Math.max(m.created_at, at));
        transaction(() => {
          db.prepare('UPDATE messages SET sent_at = ?, results = NULL WHERE user_id = ? AND id = ?').run(time, userId, id);
          q.setDue.run(userId, id);
          q.tracked.run(time, userId);
          q.bump.run(userId);
        });
        return true;
      },

      update(id, changes) {
        if (!q.byId.get(userId, id)) return null;
        const set = (column, value) =>
          db.prepare(`UPDATE messages SET ${column} = ? WHERE user_id = ? AND id = ?`).run(value, userId, id);
        transaction(() => {
          if ('replied' in changes) {
            set('replied_at', changes.replied ? now() : null);
            set('reply_detected', 0);
            // Once someone says there's no reply, don't mark it automatically again.
            set('reply_ignored', changes.replied ? 0 : 1);
          }
          if ('muted' in changes) set('muted', changes.muted ? 1 : 0);
          // Only opens from now on can repeat, so turning this on never alerts about old ones.
          if ('everyOpen' in changes) set('every_since', changes.everyOpen ? now() : null);
          if ('reminderDays' in changes) {
            set('reminder_days', changes.reminderDays);
            set('reminder_dismissed_at', null);
          }
          if ('reminderDismissed' in changes) set('reminder_dismissed_at', changes.reminderDismissed ? now() : null);
          q.setDue.run(userId, id);
          q.bump.run(userId);
        });
        return box.get(id);
      },

      remove(id) {
        if (!q.remove.get(userId, id)) return false;
        q.bump.run(userId);
        return true;
      },

      /** Undo a send or clear a failed one. Never removes a message with real history. */
      discard(pixelToken) {
        const m = q.byPixel.get(userId, pixelToken);
        if (!m) return false;
        if (m.sent_at && now() - m.sent_at > UNDO_WINDOW) return false;
        if (describe(m, ignoresTeam()).events.some((e) => e.signal === 'likely' || e.signal === 'possible')) return false;
        return box.remove(m.id);
      },

      /** Marks a reply the extension noticed, unless it's already marked or its owner said there wasn't one. */
      replyDetected(id) {
        const m = q.byId.get(userId, id);
        if (!m?.sent_at) return false;
        if (m.replied_at || m.reply_ignored) return true;
        transaction(() => {
          db.prepare('UPDATE messages SET replied_at = ?, reply_detected = 1 WHERE user_id = ? AND id = ?').run(now(), userId, id);
          q.setDue.run(userId, id);
          q.bump.run(userId);
        });
        return true;
      },

      /**
       * Records a view by the sender or a teammate, so it isn't counted as an open. For a teammate's email,
       * this only saves the time of the view, and never returns anything or records who viewed it.
       */
      selfView({ pixelToken, linkToken }) {
        const own = pixelToken ? q.byPixel.get(userId, pixelToken) : q.byLink.get(userId, linkToken);
        const m = own ?? (pixelToken ? q.teamPixel.get(pixelToken, userId) : q.teamLink.get(linkToken, userId));
        if (!m) return;
        const team = own ? 0 : 1;
        if (now() - (q.lastView.get(m.id, team).at ?? 0) <= 1000) return;
        const full = q.countViews.get(m.id, team).n >= MAX_VIEWS;
        // A teammate can't keep hiding opens forever. The sender's own views always count, so old ones make room.
        if (team && full) return;
        transaction(() => {
          if (full) q.trimViews.run(m.id, now() - 2 * SELF_WINDOW);
          q.addView.run(m.id, now(), team);
          q.clearResults.run(m.id);
          q.bump.run(m.user_id);
        });
      },

      neverTrack: {
        list: () => ({ own: entries(q.neverList.all(userId)), team: entries(q.neverList.all('')) }),
        add: (entry) => addNever(userId, entry),
        remove: (entry) => { q.removeNever.run(userId, entry); },
        /** Whether any of these addresses is on the team's list or this person's own. */
        includes(recipients) {
          const possible = new Set(recipients.flatMap(neverTrackEntries));
          return [...possible].some((entry) => q.neverEntry.get(userId, entry) || q.neverEntry.get('', entry));
        },
      },

      /**
       * Stable keys let the extension show each alert once. `next` is when the alerts will next change
       * because of time alone. Both use one read of recent emails.
       */
      alerts({ hotLeads = true } = {}) {
        const out = [];
        const person = q.user.get(userId);
        const messages = recentRows().map((row) => {
          const saved = eventsFor(row);
          // Changing the setting shouldn't send alerts about teammates' earlier views.
          const quiet = new Set(saved.filter((e) => e.team && e.at < person.ignore_team_at).map((e) => e.id));
          return { ...describe(row, Boolean(person.ignore_team), saved), quiet };
        });
        for (const m of messages) {
          if (m.muted) continue;
          const item = { id: m.id, recipient: m.recipient, recipients: m.recipients, subject: m.subject };
          const fresh = (at) => now() - at >= NOTIFY_DELAY && now() - at < ALERT_WINDOW;
          const plain = new Map();
          for (const kind of ['open', 'click']) {
            const likely = m.events.filter((e) => e.kind === kind && e.signal === 'likely' && !m.quiet.has(e.id) &&
              now() - e.at >= NOTIFY_DELAY);
            let last = null;
            likely.forEach((e, i) => {
              const repeat = i > 0;
              if (repeat && (kind === 'click' || m.everySince === null || e.at - last < REPEAT_GAP)) return;
              last = e.at;
              if (now() - e.at >= ALERT_WINDOW || (repeat && e.at < m.everySince)) return;
              plain.set(e.id, { key: `${m.id}:${kind}${repeat ? `:${e.id}` : ''}`, type: kind, at: e.at, count: i + 1 });
            });
          }
          // A hot-lead alert says more than a plain one about the same open, so it replaces it. It carries the
          // plain one for people who turned hot leads off. Once they've replied, it's no longer a lead.
          const hot = m.repliedAt || !hotLeads ? [] : m.hot.filter((s) => !m.quiet.has(s.eventId) && fresh(s.at));
          for (const { eventId, ...sign } of hot) {
            out.push({
              key: `${m.id}:hot:${sign.type}:${eventId}`, ...sign, type: 'hot', sign: sign.type, ...item,
              ...(plain.has(eventId) ? { plain: plain.get(eventId) } : {}),
            });
          }
          const replaced = new Set(hot.map((s) => s.eventId));
          for (const [eventId, alert] of plain) if (!replaced.has(eventId)) out.push({ ...alert, ...item });
          if (m.isDue && now() - m.dueAt < ALERT_WINDOW) out.push({ key: `${m.id}:due:${m.dueAt}`, type: 'reminder', ...item });
        }
        const settled = messages.flatMap((m) => m.events.map((e) => e.at + NOTIFY_DELAY)).filter((t) => t > now());
        return { alerts: out, next: settled.reduce((a, b) => Math.min(a, b), box.nextDue()) };
      },

      /** When the next reminder is due, or Infinity if there isn't one. */
      nextDue: () => q.nextDue.get(userId, now()).at ?? Infinity,
    };

    function recentRows() {
      const since = now() - ALERT_WINDOW;
      const rows = [...q.recentDue.all(userId, since, now()), ...q.recentTouched.all(userId, since)];
      return [...new Map(rows.map((m) => [m.id, m])).values()].filter((m) => m.sent_at);
    }
    return box;
  }

  /** Account details only. Nothing here reads email data. */
  const publicUser = (u) => u && {
    id: u.id, name: u.name, email: u.id === OWNER ? owner.email : u.email, role: u.role,
    active: Boolean(u.active), isOwner: u.id === OWNER, createdAt: u.created_at,
    mustChangePassword: Boolean(u.must_change),
  };
  const isExpired = (u) => Boolean(u.must_change) && u.id !== OWNER && (u.temporary_until ?? 0) <= now();
  /**
   * Compares calendar days in the server's time zone. Counting 24-hour periods would change exactly a day after someone's
   * last email, which would reveal when they sent it.
   */
  function activity(u) {
    const day = (at) => {
      const part = Object.fromEntries(calendar.formatToParts(at).map((p) => [p.type, Number(p.value)]));
      return Date.UTC(part.year, part.month - 1, part.day) / DAY;
    };
    const daysAgo = (at) => (at ? Math.max(0, day(now()) - day(at)) : null);
    const trackedDaysAgo = daysAgo(u.tracked_at);
    let status = 'new';
    if (trackedDaysAgo !== null) status = trackedDaysAgo < ACTIVE_DAYS ? 'active' : 'inactive';
    return { status, trackedDaysAgo, extensionDaysAgo: daysAgo(u.extension_at) };
  }
  /** The oldest version used recently, 'unknown' for versions before 0.8, or null if none were used. */
  function extensionVersion(u) {
    const versions = q.versions.all(u.id, now() - VERSION_WINDOW, now()).map((s) => s.version);
    if (!versions.length) return null;
    if (versions.includes(null)) return 'unknown';
    return versions.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))[0];
  }
  const users = {
    /** Includes password_hash, so it must never be sent to a client. */
    internal: (id) => q.user.get(id) ?? null,
    byEmail: (email) => (email === owner.email ? q.user.get(OWNER) : q.userByEmail.get(email)) ?? null,
    get: (id) => publicUser(q.user.get(id)) ?? null,
    /** Only for admins, because it includes everyone's activity. */
    list: () => q.users.all().map((u) => ({ ...publicUser(u), activity: activity(u), extensionVersion: extensionVersion(u), passwordExpired: isExpired(u) })),
    isExpired,
    welcomed: (id) => { q.welcomed.run(now(), id); },
    setIgnoreTeam(id, ignore) {
      const saved = q.user.get(id);
      if (Boolean(saved.ignore_team) === ignore) return;
      db.prepare('UPDATE users SET ignore_team = ?, ignore_team_at = ?, revision = revision + 1 WHERE id = ?')
        .run(ignore ? 1 : 0, now(), id);
    },
    /** Takes the account from sessions.find, so most check-ins need no extra reads or writes. */
    extensionSeen(u) {
      if (now() - (u.extension_at ?? 0) >= SEEN_EVERY) q.extensionSeen.run(now(), u.id);
    },
    create({ name, email, role, passwordHash }) {
      const id = newToken();
      q.addUser.run(id, name, email, role, passwordHash, `unused:${id}`, now(), now() + TEMPORARY_PASSWORD);
      return users.get(id);
    },
    update(id, changes) {
      transaction(() => {
        for (const column of ['name', 'email', 'role', 'active']) {
          if (!(column in changes)) continue;
          const value = column === 'active' ? Number(changes.active) : changes[column];
          db.prepare(`UPDATE users SET ${column} = ? WHERE id = ?`).run(value, id);
        }
        // Turning access back on later never restores an old sign-in.
        if (changes.active === false) q.endSessions.run(id);
      });
      return users.get(id);
    },
    /** Signs the person out everywhere. */
    setPassword(id, passwordHash, mustChange) {
      transaction(() => {
        q.setPassword.run(passwordHash, mustChange ? 1 : 0, mustChange ? now() + TEMPORARY_PASSWORD : null, id);
        q.endSessions.run(id);
      });
    },
    isOwnerPassword(password) {
      const hash = (value) => createHash('sha256').update(value).digest();
      return timingSafeEqual(hash(password.trim()), hash(owner.password));
    },
    /**
     * Counts an attempt before the password is checked, so parallel guesses can't avoid the limit.
     * It's saved, because Cloudflare can unload the server between requests.
     */
    countAttempt(id) {
      const u = q.user.get(id);
      const fresh = u.failures_until <= now();
      if (!fresh && u.failures >= MAX_FAILURES) return false;
      q.setFailures.run(fresh ? 1 : u.failures + 1, fresh ? now() + FAILURE_WINDOW : u.failures_until, id);
      return true;
    },
    clearAttempts: (id) => { q.setFailures.run(0, 0, id); },
    /** Deletes the account and its history. Links already sent keep working. */
    remove: (id) => Boolean(q.removeUser.get(id)),
  };

  /** Shared with the whole team. Only admins can change it. */
  const teamNeverTrack = {
    list: () => entries(q.neverList.all('')),
    add: (entry) => addNever(null, entry),
    remove: (entry) => { q.removeNever.run('', entry); },
  };

  // Ties the owner's sign-ins to the current email and password, so changing either ends them.
  // Tokens aren't stored, so this can't be used to guess the password from the database.
  const bindingFor = (userId, token) => (userId === OWNER
    ? createHmac('sha256', token).update(`${owner.email}\n${owner.password}`).digest('base64url') : '');
  const sessions = {
    /** The token is returned once. Only its hash is stored. */
    create(userId, kind) {
      const token = newKey();
      q.addSession.run(hashKey(token), userId, kind, now() + SESSION_LENGTH[kind], bindingFor(userId, token));
      return { token, maxAge: SESSION_LENGTH[kind] / 1000 };
    },
    find(token, kind) {
      const found = q.session.get(hashKey(token), kind, now());
      return found && found.binding === bindingFor(found.id, token) ? found : null;
    },
    /** Takes the result of find, so it only writes once a day or when the version changes. */
    seen(token, found, version) {
      if (found.session_version === version && now() - (found.session_seen_at ?? 0) < DAY) return;
      q.sessionSeen.run(version, now(), hashKey(token));
    },
    end: (token) => { q.endSession.run(hashKey(token)); },
  };

  return {
    mailbox,
    users,
    sessions,
    teamNeverTrack,

    /** Public: anyone with a tracked link can already follow it to this address. */
    linkUrl: (token) => q.link.get(token)?.url ?? null,

    recordOpen(pixelToken, client, own, from) {
      const m = q.activePixel.get(pixelToken);
      if (m) addEvent(m, 'open', null, client, own, from);
    },

    /** Returns the destination even if the history was deleted or the account is gone. */
    recordClick(token, client, from) {
      const link = q.link.get(token);
      if (!link) return null;
      const m = q.activeLink.get(token);
      if (m) addEvent(m, 'click', token, client, false, from);
      return link.url;
    },

    purge(retentionDays) {
      db.prepare('DELETE FROM messages WHERE created_at < ? OR (sent_at IS NULL AND created_at < ?)')
        .run(now() - retentionDays * DAY, now() - 7 * DAY);
      db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
      db.exec('UPDATE users SET revision = revision + 1');
    },

    close: () => db.close(),
  };
}
