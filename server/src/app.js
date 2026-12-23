import { clientType } from './classify.js';
import { createPasswords, MAX_PASSWORD, MIN_PASSWORD } from './passwords.js';
import { OWNER } from './store.js';

const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const WINDOW = 15 * 60_000;
const TOKEN = /^[A-Za-z0-9_-]{22}$/;
class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'";
const bad = (message) => new HttpError(400, message);
// Only the Cloudflare Worker sets `country`. Elsewhere a visitor could fake the header, so it's left out.
const readerOf = (req) => ({ ua: req.headers['user-agent'] ?? '', country: req.country ?? '' });

async function readJson(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Send JSON');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 262_144) throw new HttpError(413, 'Request is too large');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw bad('Invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Expected a JSON object');
  return body;
}

function checkUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) throw bad('Invalid link');
  let url;
  try { url = new URL(value); } catch { throw bad('Invalid link'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw bad('Only ordinary web links can be tracked');
  }
  return url.href;
}

const MAX_RECIPIENTS = 50;

/** Accepts one `recipient`, or a list of `recipients` for a group email. */
function checkRecipients({ recipient, recipients }) {
  if (recipient !== undefined && recipients !== undefined) throw bad('Send either one recipient or a list');
  const list = recipients === undefined ? [recipient] : recipients;
  if (!Array.isArray(list) || !list.length || list.length > MAX_RECIPIENTS) {
    throw bad(`Enter 1 to ${MAX_RECIPIENTS} recipients`);
  }
  for (const email of list) {
    if (typeof email !== 'string' || email.length > 320 || !/^[^\s@<>,;]+@[^\s@<>,;]+$/.test(email)) {
      throw bad('Enter valid recipients');
    }
  }
  return [...new Set(list.map((email) => email.toLowerCase()))];
}

function checkDays(value) {
  if (!Number.isInteger(value) || value < 0 || value > 90) throw bad('Reminder must be 0 to 90 days');
  return value;
}

/** Accepts sam@example.com, @example.com or example.com. */
function checkNeverTrack(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const entry = text.includes('@') ? text : `@${text}`;
  const domain = entry.slice(entry.indexOf('@') + 1);
  // Needs at least two parts, so nobody can block every .com address by mistake.
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  if (entry.length > 254 || !new RegExp(`^${label}(?:\\.${label})+$`).test(domain) || !/^[^\s@<>,;]*@[^@]+$/.test(entry)) {
    throw bad('Enter an email address, such as sam@example.com, or a domain, such as @example.com');
  }
  return entry;
}

const checkTokens = (value) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 200 || !value.every((t) => TOKEN.test(t))) throw bad('Invalid tokens');
  return value;
};

function checkName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 80) throw bad('Enter a name of up to 80 characters');
  return name;
}

function checkRole(value) {
  if (value !== 'admin' && value !== 'member') throw bad('Role must be admin or member');
  return value;
}

export function checkEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email)) throw bad('Enter a valid email address');
  return email;
}

function checkNewPassword(value, email) {
  if (typeof value !== 'string' || value.length < MIN_PASSWORD || value.length > MAX_PASSWORD) {
    throw bad(`Use a password of ${MIN_PASSWORD} to ${MAX_PASSWORD} characters`);
  }
  if (value.toLowerCase() === email || new Set(value).size < 5) throw bad('Choose a password that is harder to guess');
  return value;
}

const checkPassword = (value) => {
  if (typeof value !== 'string' || !value || value.length > MAX_PASSWORD) throw new HttpError(401, 'Email or password not accepted');
  return value;
};

/** Counts recent attempts in memory. Attempts on real accounts are also saved in the database. */
function createLimiter(now) {
  const counts = new Map();
  return {
    take(key, limit, window) {
      if (counts.size > 5000) for (const [k, c] of counts) if (c.until <= now()) counts.delete(k);
      if (counts.size > 5000) return false;
      const current = counts.get(key);
      const entry = current && current.until > now() ? current : { n: 0, until: now() + window };
      if (entry.n >= limit) return false;
      entry.n += 1;
      counts.set(key, entry);
      return true;
    },
    refund(key) {
      const entry = counts.get(key);
      if (entry) entry.n = Math.max(0, entry.n - 1);
    },
  };
}

export function createApp({
  store, baseUrl, otherUrls = [], trackingReady, files = {}, nearLimit = () => false, now = Date.now, passwords = createPasswords(),
}) {
  const secure = baseUrl.startsWith('https:');
  // The main address comes first. The extension uses the others to recognise tracking in other emails.
  const baseUrls = [baseUrl, ...otherUrls];
  // With this prefix, browsers refuse cookies set by any other address, including other subdomains of the same site.
  // It needs HTTPS, so local testing uses a plain name.
  const cookieName = secure ? '__Host-sentlight' : 'sentlight';
  const cookiePattern = new RegExp(`(?:^|;\\s*)${cookieName}=([\\w-]{43})(?:;|$)`);
  const limiter = createLimiter(now);

  /** Checks the account on every request, so removing access takes effect immediately. */
  function authenticate(req) {
    const bearer = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '');
    const cookie = cookiePattern.exec(req.headers.cookie || '');
    const kind = req.headers.authorization ? 'extension' : 'web';
    const token = (kind === 'extension' ? bearer : cookie)?.[1];
    const user = token ? store.sessions.find(token, kind) : null;
    if (!user) throw new HttpError(401, 'Sign in required');
    // Cookie requests that change data also need a header other sites cannot add.
    if (kind === 'web' && req.method !== 'GET' && req.headers['x-sentlight'] !== '1') throw new HttpError(403, 'Request blocked');
    if (kind === 'extension') {
      store.users.extensionSeen(user);
      const version = req.headers['x-sentlight-version'] ?? '';
      store.sessions.seen(token, user, /^\d{1,4}(\.\d{1,4}){1,3}$/.test(version) ? version : null);
    }
    return { user, token, kind };
  }

  const setCookie = (res, value, seconds) => res.setHeader('Set-Cookie',
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure ? '; Secure' : ''}`);

  function startSession(res, user) {
    const { token, maxAge } = store.sessions.create(user.id, 'web');
    setCookie(res, token, maxAge);
  }

  const tooMany = () => new HttpError(429, 'Too many attempts. Wait 15 minutes, then try again.');

  /** Keeps password checks from taking too much of the server's time away from tracked links. */
  function limitHashing() {
    if (!limiter.take('all', 60, 60_000)) throw new HttpError(429, 'Sign-in is busy. Wait a minute, then try again.');
  }

  /** Returns the account if the password is right and nothing changed during the check. */
  async function checkLogin(user, password) {
    if (user && !store.users.countAttempt(user.id)) throw tooMany();
    const isOwner = user?.id === OWNER;
    const stored = user && !isOwner ? user.password_hash : null;
    const matches = await passwords.verify(password, stored);
    const correct = isOwner ? store.users.isOwnerPassword(password) : matches;
    const current = user && store.users.internal(user.id);
    if (!correct || !current?.active || (!isOwner && current.password_hash !== stored)) return null;
    store.users.clearAttempts(user.id);
    // Only someone with the right password sees this, so it doesn't reveal which accounts exist.
    if (store.users.isExpired(current)) {
      throw new HttpError(403, 'This temporary password has expired. Ask your Sentlight admin for a new one.');
    }
    return current;
  }

  async function login(req, res) {
    const body = await readJson(req);
    const email = checkEmail(body.email);
    const password = checkPassword(body.password);
    const keys = [`ip:${req.clientIp ?? req.socket?.remoteAddress ?? ''}`, `email:${email}`];
    if (!limiter.take(keys[0], 30, WINDOW) || !limiter.take(keys[1], 10, WINDOW)) throw tooMany();
    limitHashing();
    const user = await checkLogin(store.users.byEmail(email), password);
    if (!user) throw new HttpError(401, 'Email or password not accepted');
    for (const key of keys) limiter.refund(key);

    if (body.client !== 'extension') {
      startSession(res, user);
      return json(res, 200, { ok: true });
    }
    if (user.must_change) throw new HttpError(403, 'Sign in to the Sentlight website first and choose your own password');
    return json(res, 200, { token: store.sessions.create(user.id, 'extension').token });
  }

  async function changeOwnPassword(req, res, { user, token }) {
    const body = await readJson(req);
    if (user.id === OWNER) throw new HttpError(409, 'Change the owner password in the server settings (OWNER_PASSWORD)');
    const current = checkPassword(body.current);
    const next = checkNewPassword(body.password, user.email);
    if (next === current) throw bad('Choose a password different from your current one');
    limitHashing();
    if (!await checkLogin(store.users.internal(user.id), current)) throw new HttpError(400, 'Your current password is not correct');
    const before = store.users.internal(user.id).password_hash;
    const hash = await passwords.hash(next);
    // An admin may have reset the password or turned off access while this was running.
    if (!store.sessions.find(token, 'web') || store.users.internal(user.id).password_hash !== before) {
      throw new HttpError(401, 'Sign in required');
    }
    store.users.setPassword(user.id, hash, false);
    startSession(res, user);
    return json(res, 200, { ok: true });
  }

  /** Account management. These routes never return email data. */
  async function teamApi(req, res, path, { user, token, kind }) {
    if (kind !== 'web') throw new HttpError(403, 'Manage the team from the Sentlight website');
    if (user.role !== 'admin') throw new HttpError(403, 'Only admins can manage the team');
    const route = `${req.method} ${path}`;
    if (route === 'GET /api/users') return json(res, 200, { users: store.users.list() });
    const freeEmail = (email, id) => {
      const other = store.users.byEmail(email);
      if (other && other.id !== id) throw new HttpError(409, 'Another account already uses this email');
      return email;
    };
    /** Hashing takes a moment, so check that the admin still has access afterwards. */
    const hashForAdmin = async (password, email) => {
      const valid = checkNewPassword(password, email);
      limitHashing();
      const hash = await passwords.hash(valid);
      const admin = store.sessions.find(token, 'web');
      if (admin?.role !== 'admin') throw new HttpError(403, 'Only admins can manage the team');
      return hash;
    };

    if (route === 'POST /api/users') {
      const body = await readJson(req);
      const details = { name: checkName(body.name), email: checkEmail(body.email), role: checkRole(body.role ?? 'member') };
      freeEmail(details.email);
      const passwordHash = await hashForAdmin(body.password, details.email);
      freeEmail(details.email); // Check again, because another admin may have just used it.
      return json(res, 201, { user: store.users.create({ ...details, passwordHash }) });
    }

    const match = /^\/api\/users\/([A-Za-z0-9_-]{1,22})(\/password)?$/.exec(path);
    const target = match && store.users.get(match[1]);
    if (!target) throw new HttpError(404, 'Not found');
    const body = ['PATCH', 'POST'].includes(req.method) ? await readJson(req) : {};
    if (target.isOwner) throw new HttpError(403, "The owner account can't be changed here");
    if (target.id === user.id) throw new HttpError(403, "You can't change your own access here");

    if (match[2] && req.method === 'POST') {
      const email = freeEmail(checkEmail(body.email ?? target.email), target.id);
      const hash = await hashForAdmin(body.password, email);
      freeEmail(email, target.id);
      if (!store.users.get(target.id)) throw new HttpError(404, 'Not found');
      store.users.update(target.id, { email });
      store.users.setPassword(target.id, hash, true);
      return json(res, 200, { user: store.users.get(target.id) });
    }
    if (!match[2] && req.method === 'PATCH') {
      const changes = {};
      for (const [field, value] of Object.entries(body)) {
        if (field === 'name') changes.name = checkName(value);
        else if (field === 'email') changes.email = freeEmail(checkEmail(value), target.id);
        else if (field === 'role') changes.role = checkRole(value);
        else if (field === 'active' && typeof value === 'boolean') changes.active = value;
        else throw bad(`Invalid field: ${field}`);
      }
      return json(res, 200, { user: store.users.update(target.id, changes) });
    }
    if (!match[2] && req.method === 'DELETE') {
      if (target.active) throw new HttpError(409, 'Turn off access before deleting this account');
      store.users.remove(target.id);
      return json(res, 200, { ok: true });
    }
    throw new HttpError(404, 'Not found');
  }

  function json(res, status, body) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    });
    res.end(JSON.stringify(body));
  }

  const statusFor = (user) => ({
    app: 'sentlight', baseUrl, baseUrls, trackingReady, user: store.users.get(user.id),
    showWelcome: user.welcomed_at === null, ignoreTeam: Boolean(user.ignore_team),
  });

  async function api(req, res, path) {
    if (path === '/api/login' && req.method === 'POST') return login(req, res);

    const session = authenticate(req);
    const { user } = session;
    const box = store.mailbox(user.id);
    const route = `${req.method} ${path}`;

    if (route === 'POST /api/logout') {
      store.sessions.end(session.token);
      if (session.kind === 'web') setCookie(res, '', 0);
      return json(res, 200, { ok: true });
    }
    if (route === 'POST /api/me/password') {
      if (session.kind !== 'web') throw new HttpError(403, 'Change your password on the Sentlight website');
      return changeOwnPassword(req, res, session);
    }
    if (route === 'GET /api/status') {
      return json(res, 200, statusFor(user));
    }
    // A temporary password only lets someone choose their own.
    if (user.must_change) throw new HttpError(403, 'Choose your own password first');
    if (route === 'POST /api/me/settings') {
      const body = await readJson(req);
      if (typeof body.ignoreTeam !== 'boolean' || Object.keys(body).length !== 1) throw bad('Invalid setting');
      store.users.setIgnoreTeam(user.id, body.ignoreTeam);
      return json(res, 200, { ignoreTeam: body.ignoreTeam });
    }
    if (route === 'POST /api/me/welcomed') {
      if (session.kind !== 'web') throw new HttpError(403, 'Use the Sentlight website');
      store.users.welcomed(user.id);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/users' || path.startsWith('/api/users/')) return teamApi(req, res, path, session);

    if (route === 'GET /api/messages' || route === 'GET /api/alerts') {
      const alerts = path === '/api/alerts';
      // The account ID stops one person's version from ever matching another's.
      const params = new URL(req.url, baseUrl).searchParams;
      // Saves the website from making a separate request for these each time it refreshes.
      const status = !alerts && session.kind === 'web' ? { status: statusFor(user) } : {};
      const since = /^([\w-]+)\.(\d+)\.(\d+)$/.exec(params.get('since') ?? '');
      if (since && since[1] === user.id && Number(since[2]) === user.revision &&
          (since[3] === '0' || now() < Number(since[3]))) {
        return json(res, 200, { unchanged: true, ...status });
      }
      // Save what's left of the daily allowance for links in emails already sent.
      if (nearLimit()) {
        throw new HttpError(503, 'Lists and alerts are paused until midnight UTC because the free daily limit is close. Sent links still work.');
      }
      if (!alerts && params.has('before')) {
        const before = /^(\d{1,15})\.([\w-]{22})$/.exec(params.get('before'));
        if (!before) throw bad('Invalid page');
        return json(res, 200, { ...box.page({ sentAt: Number(before[1]), id: before[2] }), ...status });
      }
      // Extensions before 0.12.0 can't show hot leads, and getting one stops their other notifications.
      const extension = req.headers['x-sentlight-version'] ?? '0';
      const hotLeads = extension.localeCompare('0.12.0', 'en', { numeric: true }) >= 0;
      const result = alerts ? box.alerts({ hotLeads }) : null;
      const next = alerts ? result.next : box.nextDue();
      const version = `${user.id}.${user.revision}.${Number.isFinite(next) ? next : 0}`;
      return json(res, 200, alerts ? { version, alerts: result.alerts } : { version, ...box.page(), ...status });
    }

    if (route === 'POST /api/messages') {
      if (!trackingReady) throw new HttpError(409, 'Set BASE_URL to a public HTTPS address before tracking emails');
      const body = await readJson(req);
      const recipients = checkRecipients(body);
      if (typeof body.subject !== 'string') throw bad('Invalid subject');
      if (!Array.isArray(body.links) || body.links.length > 100) throw bad('Too many links');
      // The extension checks first, so this only catches older versions. Nothing about the email is saved.
      if (box.neverTrack.includes(recipients)) {
        throw new HttpError(409, 'Someone on this email is on a Never track list.', 'never-track');
      }
      const made = box.create({
        recipients,
        subject: body.subject.slice(0, 500),
        links: body.links.map(checkUrl),
        reminderDays: checkDays(body.reminderDays ?? 3),
        everyOpen: body.everyOpen === true,
      });
      return json(res, 201, {
        id: made.id, pixelToken: made.pixelToken, baseUrls,
        pixelUrl: `${baseUrl}/o/${made.pixelToken}.gif`,
        links: made.links.map((l) => `${baseUrl}/c/${l.token}`),
      });
    }

    if (route === 'POST /api/restore') {
      const body = await readJson(req);
      const linkTokens = checkTokens(body.linkTokens);
      const discard = checkTokens(body.discard);
      const links = {};
      for (const t of linkTokens) {
        const url = store.linkUrl(t);
        if (url) links[t] = url;
      }
      for (const t of discard) box.discard(t);
      return json(res, 200, { links });
    }

    if (route === 'POST /api/self-view') {
      const body = await readJson(req);
      const pixelToken = checkTokens(body.pixelToken ? [body.pixelToken] : [])[0];
      const linkToken = checkTokens(body.linkToken ? [body.linkToken] : [])[0];
      if (!pixelToken && !linkToken) throw bad('Missing token');
      box.selfView({ pixelToken, linkToken });
      return json(res, 200, { ok: true });
    }

    if (path === '/api/never-track') {
      if (req.method === 'GET') return json(res, 200, box.neverTrack.list());
      if (session.kind !== 'web') throw new HttpError(403, 'Change these lists on the Sentlight website');
      if (req.method !== 'POST' && req.method !== 'DELETE') throw new HttpError(404, 'Not found');
      const body = await readJson(req);
      const entry = checkNeverTrack(body.entry);
      if (body.list !== 'own' && body.list !== 'team') throw bad('Choose a list');
      if (body.list === 'team' && user.role !== 'admin') throw new HttpError(403, "Only admins can change the team's list");
      const list = body.list === 'team' ? store.teamNeverTrack : box.neverTrack;
      if (req.method === 'DELETE') list.remove(entry);
      else if (!list.add(entry)) throw bad('This list is full. Remove something first.');
      return json(res, 200, box.neverTrack.list());
    }

    const reply = /^\/api\/messages\/([A-Za-z0-9_-]{22})\/reply-detected$/.exec(path);
    if (reply && req.method === 'POST') {
      if (!box.replyDetected(reply[1])) throw new HttpError(404, 'Not found');
      return json(res, 200, { ok: true });
    }

    const match = /^\/api\/messages\/([A-Za-z0-9_-]{22})(\/sent)?$/.exec(path);
    if (match) {
      const [, id, sent] = match;
      let result = null;
      if (sent && req.method === 'POST') {
        const body = await readJson(req);
        if (!Number.isSafeInteger(body.sentAt)) throw bad('Invalid send time');
        result = box.markSent(id, body.sentAt) && { ok: true };
      } else if (!sent && req.method === 'GET') {
        result = box.get(id);
      } else if (!sent && req.method === 'PATCH') {
        const body = await readJson(req);
        for (const key of Object.keys(body)) {
          if (key === 'reminderDays') checkDays(body[key]);
          else if (!['replied', 'muted', 'everyOpen', 'reminderDismissed'].includes(key) || typeof body[key] !== 'boolean') {
            throw bad(`Invalid field: ${key}`);
          }
        }
        result = box.update(id, body);
      } else if (!sent && req.method === 'DELETE') {
        result = box.remove(id) && { ok: true };
      }
      if (result) return json(res, 200, result);
    }
    throw new HttpError(404, 'Not found');
  }

  return async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    // Other sites can't load anything from here. Tracking images change this below.
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    try {
      const path = (req.url || '/').split('?')[0];
      const reading = req.method === 'GET' || req.method === 'HEAD';

      const open = /^\/o\/([A-Za-z0-9_-]{22})\.gif$/.exec(path);
      if (open && reading) {
        if (req.method === 'GET') {
          const client = clientType(req.headers['user-agent']);
          // Recipients using Gmail go through its proxy. A direct load from Gmail is the compose window.
          const own = client === 'direct' && /^https:\/\/mail\.google\.com(\/|$)/.test(req.headers.referer || '');
          store.recordOpen(open[1], client, own, readerOf(req));
        }
        res.writeHead(200, {
          'Content-Type': 'image/gif', 'Content-Length': PIXEL.length,
          'Cache-Control': 'no-store, no-cache, must-revalidate, private, max-age=0',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        });
        return res.end(req.method === 'HEAD' ? undefined : PIXEL);
      }

      const click = /^\/c\/([A-Za-z0-9_-]{22})$/.exec(path);
      if (click && reading) {
        const url = req.method === 'GET'
          ? store.recordClick(click[1], clientType(req.headers['user-agent']), readerOf(req))
          : store.linkUrl(click[1]);
        if (!url) throw new HttpError(404, 'This link was not found');
        res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' });
        return res.end();
      }

      if (path === '/healthz' && reading) return json(res, 200, { ok: true });
      if (path.startsWith('/api/')) return await api(req, res, path);

      const file = Object.hasOwn(files, path) ? files[path] : null;
      if (file && reading) {
        res.writeHead(200, {
          'Content-Type': file.type, 'Cache-Control': 'no-cache',
          'Content-Security-Policy': PAGE_CSP, 'Cross-Origin-Opener-Policy': 'same-origin',
          'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        });
        return res.end(req.method === 'HEAD' ? undefined : file.body);
      }
      throw new HttpError(404, 'Not found');
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error('Request failed:', err);
      if (res.headersSent) return res.end();
      json(res, status, { error: status === 500 ? 'Something went wrong' : err.message, ...(err.code ? { code: err.code } : {}) });
    }
  };
}
