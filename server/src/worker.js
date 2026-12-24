// Runs Sentlight on Cloudflare, using the same accounts, privacy rules and API as the Node version.
import { DurableObject } from 'cloudflare:workers';
import { createApp } from './app.js';
import { isPublicHttps, isTimeZone, isValidOwner, parseOtherUrls } from './origin.js';
import { createStore } from './store.js';

const DAY = 86_400_000;
// The free plan allows 5 million rows read a day across the whole Cloudflare account.
// Tracked links and sending use very few, so the last million is plenty for them.
const DAILY_READ_LIMIT = 4_000_000;
const MAX_BODY = 262_144;
const today = () => Math.floor(Date.now() / DAY);

/** Reads a whole upload of allowed size, or returns false. Oversized ones never reach the database. */
async function readBody(request) {
  if (!request.body) return null;
  const chunks = [];
  let size = 0;
  const tooLarge = Number(request.headers.get('content-length')) > MAX_BODY;
  const reader = request.body.getReader();
  while (!tooLarge) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks).arrayBuffer();
    size += value.byteLength;
    if (size > MAX_BODY) break;
    chunks.push(value);
  }
  await reader.cancel().catch(() => {});
  return false;
}

/** Presents a Cloudflare request in the form that app.js expects. */
async function handle(app, request) {
  const url = new URL(request.url);
  const req = {
    method: request.method,
    url: url.pathname + url.search,
    headers: Object.fromEntries(request.headers),
    // Set by Cloudflare, so visitors can't fake it. It's only used in memory to limit sign-in attempts.
    clientIp: request.headers.get('cf-connecting-ip') ?? '',
    // Also set by Cloudflare. Only used to spot forwarded emails.
    country: request.cf?.country ?? '',
    async* [Symbol.asyncIterator]() { if (request.body) yield* request.body; },
  };
  const headers = new Headers();
  let status = 200;
  let body = null;
  const res = {
    headersSent: false,
    setHeader: (name, value) => headers.set(name, value),
    writeHead(code, extra = {}) {
      status = code;
      for (const [name, value] of Object.entries(extra)) headers.set(name, value);
      res.headersSent = true;
    },
    end(data) { body = data ?? null; },
  };
  await app(req, res);
  return new Response(body, { status, headers });
}

export class SentlightServer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ready = isValidOwner(env.OWNER_EMAIL, env.OWNER_PASSWORD);
    if (!this.ready) return;

    const { sql } = ctx.storage;
    sql.exec('CREATE TABLE IF NOT EXISTS daily_usage (id INTEGER PRIMARY KEY, day INTEGER NOT NULL, reads INTEGER NOT NULL)');
    const saved = sql.exec('SELECT day, reads FROM daily_usage WHERE id = 1').toArray()[0];
    this.usage = { day: today(), reads: saved?.day === today() ? saved.reads : 0, unsaved: 0 };

    const query = (text, params) => {
      const cursor = sql.exec(text, ...params);
      const rows = cursor.toArray();
      this.countReads(cursor.rowsRead);
      return rows;
    };
    this.store = createStore({
      exec: (text) => { query(text, []); },
      prepare: (text) => ({
        run: (...params) => { query(text, params); },
        get: (...params) => query(text, params)[0],
        all: (...params) => query(text, params),
      }),
      transaction: (work) => ctx.storage.transactionSync(work),
      close() {},
    }, { email: env.OWNER_EMAIL, password: env.OWNER_PASSWORD }, Date.now, { timeZone: isTimeZone(env.TIME_ZONE) ? env.TIME_ZONE : 'UTC' });

    ctx.blockConcurrencyWhile(async () => {
      if (await ctx.storage.getAlarm() === null) await ctx.storage.setAlarm(Date.now() + DAY);
    });
  }

  countReads(rows) {
    if (this.usage.day !== today()) this.usage = { day: today(), reads: 0, unsaved: 0 };
    this.usage.reads += rows;
    this.usage.unsaved += rows;
  }

  /** Saved regularly, because Cloudflare can unload this object between requests. */
  saveUsage() {
    if (this.usage.unsaved < 200) return;
    this.ctx.storage.sql.exec(`INSERT INTO daily_usage (id, day, reads) VALUES (1, ?, ?)
      ON CONFLICT (id) DO UPDATE SET day = excluded.day, reads = excluded.reads`, this.usage.day, this.usage.reads);
    this.usage.unsaved = 0;
  }

  async fetch(request) {
    if (!this.ready) {
      return Response.json({ error: 'Setup is not finished. Set OWNER_EMAIL, and an OWNER_PASSWORD of 12 to 128 characters.' }, { status: 503 });
    }
    const baseUrl = new URL(this.env.BASE_URL || request.url).origin;
    if (this.baseUrl !== baseUrl) {
      this.baseUrl = baseUrl;
      this.app = createApp({
        store: this.store,
        baseUrl,
        otherUrls: parseOtherUrls(this.env.OTHER_URLS, baseUrl),
        trackingReady: isPublicHttps(baseUrl),
        nearLimit: () => {
          this.countReads(0); // Starts a new count after midnight UTC.
          return this.usage.reads >= (Number(this.env.DAILY_READ_LIMIT) || DAILY_READ_LIMIT);
        },
      });
    }
    try {
      return await handle(this.app, request);
    } finally {
      this.saveUsage();
    }
  }

  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + DAY);
    if (!this.ready) return;
    this.store.purge(Math.max(1, Number(this.env.RETENTION_DAYS) || 180));
    this.saveUsage();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
      // Keys must never be used over an unencrypted connection, so refuse instead of redirecting.
      if (url.pathname.startsWith('/api/')) return Response.json({ error: 'Use https://' }, { status: 403 });
      url.protocol = 'https:';
      return Response.redirect(url.href, 301);
    }
    // Dashboard files never reach the database.
    if (!/^\/(api|o|c)\/|^\/healthz$/.test(url.pathname)) return env.ASSETS.fetch(request);
    const body = await readBody(request);
    if (body === false) return Response.json({ error: 'Request is too large' }, { status: 413 });
    const server = env.SENTLIGHT.get(env.SENTLIGHT.idFromName('main'));
    // Pass redirects back to the recipient's browser instead of following them here.
    return server.fetch(new Request(request.url, {
      method: request.method, headers: request.headers, body, redirect: 'manual',
    }));
  },
};
