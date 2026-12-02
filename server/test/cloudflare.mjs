// Tests the Cloudflare version on Wrangler's local runtime. It never connects to a Cloudflare account.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const OWNER = { email: 'owner@team.example', password: 'local-cloudflare-test-password' };
const SETTINGS = { OWNER_EMAIL: OWNER.email, OWNER_PASSWORD: OWNER.password };
const TEMPORARY = 'temporary-test-password';
const CHOSEN = 'chosen-test-password';
let KEY, site; // The owner's extension token and website session
const BASE = 'https://track.example.com';
const PORT = 8797;
const origin = `http://127.0.0.1:${PORT}`;
const root = fileURLToPath(new URL('..', import.meta.url));
const data = mkdtempSync(join(tmpdir(), 'sentlight-cf-'));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let child, log;

async function start(vars) {
  log = '';
  const args = ['dev', '--local', '--ip', '127.0.0.1', '--port', String(PORT), '--persist-to', data,
    // Without this, Wrangler pretends to be the live address in wrangler.jsonc.
    '--local-upstream', `127.0.0.1:${PORT}`, '--show-interactive-dev-session=false'];
  for (const [name, value] of Object.entries(vars)) args.push('--var', `${name}:${value}`);
  child = spawn('wrangler', args, {
    cwd: root, detached: true, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { log += chunk; });
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) break;
    try { await fetch(`${origin}/healthz`, { redirect: 'error' }); return; } catch { await pause(250); }
  }
  throw new Error(`Wrangler did not start:\n${log}`);
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((done) => child.once('exit', done));
  process.kill(-child.pid, 'SIGTERM');
  await Promise.race([exited, pause(8000)]);
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already stopped. */ }
  await pause(500);
}

async function call(key, method, path, body) {
  const res = await fetch(origin + path, {
    method,
    headers: {
      ...(typeof key === 'string' ? { Authorization: `Bearer ${key}` } : key),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}
const signIn = (email, password, extra = {}) => call({}, 'POST', '/api/login', { email, password, ...extra });
const cookieFrom = (res) => ({ Cookie: res.headers.get('set-cookie').split(';')[0], 'X-Sentlight': '1' });

/** Adds someone, then completes their first sign-in. */
async function addPerson(name) {
  const email = `${name.toLowerCase()}@team.example`;
  const made = await call(site, 'POST', '/api/users', { name, email, password: TEMPORARY });
  assert.equal(made.status, 201);
  assert.equal((await signIn(email, TEMPORARY, { client: 'extension' })).status, 403);
  const first = cookieFrom(await signIn(email, TEMPORARY));
  assert.equal((await call(first, 'GET', '/api/messages')).status, 403);
  const changed = await call(first, 'POST', '/api/me/password', { current: TEMPORARY, password: CHOSEN });
  assert.equal(changed.status, 200);
  assert.equal((await call(first, 'GET', '/api/status')).status, 401);
  const { token } = (await signIn(email, CHOSEN, { client: 'extension' })).body;
  return { user: made.body.user, email, key: token, site: cookieFrom(changed) };
}
const visit = (url, options = {}) => fetch(url.replace(BASE, origin), {
  redirect: 'manual', ...options, headers: { 'User-Agent': 'Mozilla/5.0 Chrome/140.0 Safari/537.36' },
});
async function send(key, subject) {
  const { status, body } = await call(key, 'POST', '/api/messages',
    { recipient: 'sam@example.com', subject, links: ['https://example.org/page?a=1&b=2#part'] });
  assert.equal(status, 201);
  assert.equal((await call(key, 'POST', `/api/messages/${body.id}/sent`, { sentAt: Date.now() })).status, 200);
  return body;
}
function openSaved() {
  const file = readdirSync(data, { recursive: true }).map(String).filter((f) => f.endsWith('.sqlite'))
    .map((f) => join(data, f)).find((f) => {
      const db = new DatabaseSync(f);
      const found = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'daily_usage'").get();
      db.close();
      return found;
    });
  assert.ok(file, 'database saved');
  return new DatabaseSync(file);
}
const passed = (name) => console.log(`Passed: ${name}`);

try {
  await start({ BASE_URL: BASE, OWNER_EMAIL: OWNER.email, OWNER_PASSWORD: 'too-short' });
  assert.equal((await call({}, 'GET', '/api/status')).status, 503);
  assert.equal((await signIn(OWNER.email, 'too-short')).status, 503);
  await stop();
  passed('refuses to run without a strong enough owner password');

  await start({ BASE_URL: BASE, OTHER_URLS: 'https://old.example.com', ...SETTINGS });
  for (const path of ['/', '/app.js', '/styles.css', '/favicon.png', '/icon-128.png', '/extension.json', '/sentlight-extension.zip']) {
    const res = await fetch(origin + path, { redirect: 'error' });
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'.*trusted-types/, path);
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin', path);
  }
  for (const path of ['/_headers', '/src/store.js', '/wrangler.jsonc', '/.dev.vars']) {
    assert.equal((await fetch(origin + path)).status, 404, path);
  }
  passed('serves the dashboard securely and keeps other files private');

  assert.equal((await call({}, 'GET', '/api/messages')).status, 401);
  assert.equal((await call('wrong', 'GET', '/api/messages')).status, 401);
  for (const [email, password] of [[OWNER.email, 'wrong-password'], ['nobody@team.example', OWNER.password]]) {
    const res = await signIn(email, password);
    assert.deepEqual([res.status, res.body.error], [401, 'Email or password not accepted']);
  }
  const began = performance.now();
  const login = await signIn(OWNER.email, OWNER.password);
  console.log(`Password check on Cloudflare's local runtime: ${Math.round(performance.now() - began)} ms`);
  assert.equal(login.status, 200);
  site = cookieFrom(login);
  KEY = (await signIn(OWNER.email, OWNER.password, { client: 'extension' })).body.token;
  const status = (await call(KEY, 'GET', '/api/status')).body;
  assert.ok(status.trackingReady && status.baseUrl === BASE && status.user.isOwner);
  assert.deepEqual(status.baseUrls, [BASE, 'https://old.example.com']);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /^__Host-sentlight=.*HttpOnly; SameSite=Strict; .*Secure/);
  const { Cookie } = site;
  assert.equal((await call(KEY, 'GET', '/api/users')).status, 403);
  assert.equal((await call({ Cookie }, 'GET', '/api/messages')).status, 200);
  assert.equal((await call({ Cookie }, 'POST', '/api/users', { name: 'X' })).status, 403);
  // Each oversized upload uses its own connection, with and without a declared size.
  const big = JSON.stringify({ pad: 'x'.repeat(300_000) });
  for (const body of [big, new Blob([big]).stream()]) {
    const res = await fetch(`${origin}/api/restore`, {
      method: 'POST', body, duplex: 'half',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Connection: 'close' },
    });
    assert.equal(res.status, 413);
    await res.text();
    assert.equal((await call(KEY, 'GET', '/api/status')).status, 200);
  }
  assert.ok(!/Uncaught/.test(log), 'no uncaught errors');
  passed('password sign-in, sessions and request checks');

  const ana = await addPerson('Ana');
  const ben = await addPerson('Ben');
  const kept = await send(ana.key, 'Kept');
  const gone = await send(ben.key, 'Gone');
  for (const key of [KEY, ben.key]) {
    assert.equal((await call(key, 'GET', `/api/messages/${kept.id}`)).status, 404);
    assert.equal((await call(key, 'DELETE', `/api/messages/${kept.id}`)).status, 404);
  }
  assert.equal((await call(ana.site, 'GET', '/api/users')).status, 403);
  passed('temporary passwords, private accounts and admin limits');

  for (const m of [kept, gone]) {
    const pixel = await visit(m.pixelUrl);
    assert.equal(pixel.headers.get('content-type'), 'image/gif');
    assert.equal((await pixel.arrayBuffer()).byteLength > 20, true);
    const click = await visit(m.links[0]);
    assert.equal(click.status, 302);
    assert.equal(click.headers.get('location'), 'https://example.org/page?a=1&b=2#part');
    assert.equal((await visit(m.links[0], { method: 'HEAD' })).status, 302);
  }
  assert.equal((await call(ana.key, 'GET', `/api/messages/${kept.id}`)).body.events.length, 2);
  await call(ben.key, 'POST', '/api/self-view', { pixelToken: gone.pixelToken });
  passed('opens and clicks are recorded, and redirects go to the recipient');

  const everyone = ['sam@example.com', 'maya@example.com'];
  const group = (await call(ana.key, 'POST', '/api/messages', { recipients: everyone, subject: 'Group', links: [] })).body;
  assert.deepEqual((await call(ana.key, 'GET', `/api/messages/${group.id}`)).body.recipients, everyone);
  assert.equal((await call(ana.key, 'DELETE', `/api/messages/${group.id}`)).status, 200);
  passed('group emails keep every recipient');

  const { users } = (await call(site, 'GET', '/api/users')).body;
  assert.deepEqual(users.find((u) => u.id === ana.user.id).activity, { status: 'active', trackedDaysAgo: 0, extensionDaysAgo: 0 });
  passed('admins can see who is active');

  assert.equal((await call(site, 'DELETE', `/api/users/${ben.user.id}`)).status, 409);
  await call(site, 'PATCH', `/api/users/${ben.user.id}`, { active: false });
  assert.equal((await call(ben.key, 'GET', '/api/messages')).status, 401);
  assert.equal((await call(site, 'DELETE', `/api/users/${ben.user.id}`)).status, 200);
  assert.equal((await visit(gone.links[0])).status, 302);
  passed("a deleted account's links still work");

  const { version } = (await call(ana.key, 'GET', '/api/alerts')).body;
  for (let i = 0; i < 300; i++) {
    assert.deepEqual((await call(ana.key, 'GET', `/api/alerts?since=${version}`)).body, { unchanged: true });
  }
  await stop();

  let db = openSaved();
  const count = (sql, ...params) => db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...params).n;
  assert.equal(count('messages WHERE id = ?', gone.id), 0);
  assert.equal(count('events WHERE message_id = ?', gone.id), 0);
  assert.equal(count('self_views WHERE message_id = ?', gone.id), 0);
  assert.equal(count('links WHERE message_id = ?', gone.id), 0);
  assert.equal(count('links WHERE token = ? AND message_id IS NULL', gone.links[0].split('/').pop()), 1);
  assert.equal(count('sessions WHERE user_id = ?', ben.user.id), 0);
  assert.equal(count("users WHERE id != 'owner' AND password_hash NOT LIKE 'scrypt$16384$8$5$%'"), 0);
  assert.equal(count("users WHERE id = 'owner' AND (password_hash IS NOT NULL OR email IS NOT NULL)"), 0);
  const everything = JSON.stringify(['users', 'sessions', 'messages', 'events', 'links']
    .map((table) => db.prepare(`SELECT * FROM ${table}`).all()));
  for (const secret of [OWNER.password, OWNER.email, CHOSEN, TEMPORARY, KEY, ana.key]) assert.ok(!everything.includes(secret));
  const { reads } = db.prepare('SELECT reads FROM daily_usage').get();
  db.close();
  passed("the deleted account's data is gone from the database, and no plain passwords or tokens are stored");
  console.log(`Database rows read by the whole test, including 300 routine checks: ${reads}`);
  assert.ok(reads > 300 && reads < 3000, `unexpected read count: ${reads}`);

  await start({ BASE_URL: BASE, ...SETTINGS, DAILY_READ_LIMIT: 1 });
  assert.equal((await call(KEY, 'GET', '/api/messages')).status, 503);
  assert.equal((await visit(kept.links[0])).status, 302);
  assert.equal((await visit(kept.pixelUrl)).status, 200);
  assert.equal((await call(ana.key, 'GET', `/api/messages/${kept.id}`)).body.events.length, 4);
  passed('data survives a restart, and links still work near the daily limit');
  await stop();

  await start({ BASE_URL: BASE, ...SETTINGS, OWNER_PASSWORD: 'changed-owner-password' });
  assert.equal((await call(KEY, 'GET', '/api/status')).status, 401);
  assert.equal((await call(site, 'GET', '/api/status')).status, 401);
  assert.equal((await signIn(OWNER.email, OWNER.password)).status, 401);
  assert.equal((await signIn(OWNER.email, 'changed-owner-password')).status, 200);
  assert.equal((await call(ana.key, 'GET', '/api/status')).status, 200);
  passed("changing the owner's password ends the owner's sign-ins, and nobody else's");
  console.log('All Cloudflare tests passed');
} catch (err) {
  console.error(err);
  console.error(log.split('\n').filter((line) => /error|exception/i.test(line)).slice(0, 15).join('\n'));
  process.exitCode = 1;
} finally {
  await stop();
  rmSync(data, { recursive: true, force: true });
}
