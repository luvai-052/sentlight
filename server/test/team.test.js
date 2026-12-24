import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, test } from 'node:test';
import { createApp } from '../src/app.js';
import { openDatabase } from '../src/node.js';
import { createPasswords } from '../src/passwords.js';
import { isTimeZone } from '../src/origin.js';
import { createStore } from '../src/store.js';

const OWNER = { email: 'owner@team.example', password: 'owner-test-password' };
const PASSWORD = 'member-test-password';
const passwords = createPasswords({ N: 1024, p: 1 });
let OWNER_KEY; // The owner's extension token for this test
let web, ids; // extension token -> website session headers, and account ID
const BASE = 'https://track.example.com';
const GMAIL = 'Mozilla/5.0 Firefox/11.0 (via ggpht.com GoogleImageProxy)';
const CHROME = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0 Safari/537.36';
let clock, store, server, origin;

beforeEach(async () => {
  clock = 1_800_000_000_000;
  store = createStore(openDatabase(':memory:'), OWNER, () => clock, { timeZone: 'Asia/Kolkata' });
  web = new Map();
  ids = new Map();
  OWNER_KEY = tokens('owner');
  server = createServer(createApp({
    store, passwords, baseUrl: BASE, trackingReady: true, now: () => clock,
  }));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  store.close();
});

const webSession = (id) => ({ Cookie: `__Host-sentlight=${store.sessions.create(id, 'web').token}`, 'X-Sentlight': '1' });

/** Signs an account in to both the extension and the website. */
function tokens(id) {
  const { token } = store.sessions.create(id, 'extension');
  web.set(token, webSession(id));
  ids.set(token, id);
  return token;
}

async function call(auth, method, path, body) {
  // Account pages only work on the website, so those calls use the person's website session.
  const site = /^\/api\/(users|me)(\/|$)/.test(path) && web.get(auth);
  const headers = site || (typeof auth === 'string' ? { Authorization: `Bearer ${auth}` } : auth);
  const res = await fetch(origin + path, {
    method,
    headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}
const visit = (url, ua = GMAIL) =>
  fetch(url.replace(BASE, origin), { redirect: 'manual', headers: { 'User-Agent': ua } });

async function addUser(name, role = 'member', { ready = true } = {}) {
  const email = `${name.trim().toLowerCase()}@team.example`;
  const res = await call(OWNER_KEY, 'POST', '/api/users', { name, email, role, password: PASSWORD });
  assert.equal(res.status, 201);
  const { user } = res.body;
  // Skip the required password change, except in tests of that step.
  if (ready) store.users.setPassword(user.id, store.users.internal(user.id).password_hash, false);
  return { ...user, key: ready ? tokens(user.id) : null };
}
const signIn = (email, password = PASSWORD, extra = {}) => call({}, 'POST', '/api/login', { email, password, ...extra });
const cookieFrom = (res) => ({ Cookie: res.headers.get('set-cookie').split(';')[0], 'X-Sentlight': '1' });
async function send(key, links = ['https://example.org/page']) {
  const { body } = await call(key, 'POST', '/api/messages', { recipient: 'sam@example.com', subject: 'Private subject', links });
  await call(key, 'POST', `/api/messages/${body.id}/sent`, { sentAt: clock });
  return { ...body, linkToken: body.links[0]?.split('/').pop() };
}
const login = async (key) => webSession(ids.get(key));

test("nobody, including admins and the owner, can see or change a teammate's email", async () => {
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  const admin = await addUser('Admin', 'admin');
  const m = await send(ana.key);
  clock += 60_000;
  await visit(m.pixelUrl);
  clock += 3 * 86_400_000;
  const before = (await call(ana.key, 'GET', `/api/messages/${m.id}`)).body;
  assert.equal((await call(ana.key, 'GET', '/api/alerts')).body.alerts.length, 2);

  for (const auth of [ben.key, admin.key, OWNER_KEY, await login(ben.key), await login(admin.key)]) {
    assert.deepEqual((await call(auth, 'GET', '/api/messages')).body.messages, []);
    assert.deepEqual((await call(auth, 'GET', '/api/alerts')).body.alerts, []);
    assert.equal((await call(auth, 'GET', `/api/messages/${m.id}`)).status, 404);
    assert.equal((await call(auth, 'PATCH', `/api/messages/${m.id}`, { muted: true, replied: true })).status, 404);
    assert.equal((await call(auth, 'POST', `/api/messages/${m.id}/sent`, { sentAt: clock })).status, 404);
    assert.equal((await call(auth, 'DELETE', `/api/messages/${m.id}`)).status, 404);
  }
  assert.deepEqual((await call(ana.key, 'GET', `/api/messages/${m.id}`)).body, before);
});

test("a teammate can't undo someone else's send, even with its tracking token", async () => {
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  const m = await send(ana.key);
  await call(ben.key, 'POST', '/api/restore', { linkTokens: [], discard: [m.pixelToken] });
  assert.equal((await call(ana.key, 'GET', `/api/messages/${m.id}`)).status, 200);
  await call(ana.key, 'POST', '/api/restore', { linkTokens: [], discard: [m.pixelToken] });
  assert.equal((await call(ana.key, 'GET', `/api/messages/${m.id}`)).status, 404);
});

test("views by teammates or the sender don't count, and nothing about the email is revealed", async () => {
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  const m = await send(ana.key);
  const details = async () => (await call(ana.key, 'GET', `/api/messages/${m.id}`)).body;
  const version = async (key) => (await call(key, 'GET', '/api/messages')).body.version;
  const bensVersion = await version(ben.key);

  clock += 60_000;
  await visit(m.pixelUrl);
  assert.equal((await details()).opens, 1);
  const before = await version(ana.key);
  clock += 5_000;
  const own = await call(ana.key, 'POST', '/api/self-view', { pixelToken: 'Z'.repeat(22) });
  const team = await call(ben.key, 'POST', '/api/self-view', { pixelToken: m.pixelToken });
  assert.deepEqual([team.status, team.body], [own.status, own.body], 'the reply is the same for unknown emails');
  const d = await details();
  assert.deepEqual([d.opens, d.status, d.events[0].signal], [0, 'sent', 'ignored']);
  assert.equal(d.events[0].reason, 'A teammate was viewing this email at about the same time');
  assert.ok(!JSON.stringify(d).includes(ben.id) && !JSON.stringify(d).includes('Ben'), "doesn't show which teammate");
  assert.notEqual(await version(ana.key), before, 'the sender sees the update');
  assert.equal(await version(ben.key), bensVersion, "the teammate's account doesn't change");
  assert.deepEqual((await call(ben.key, 'GET', '/api/messages')).body.messages, []);

  // Clicks work the same way, and a view at another time doesn't hide a real open.
  clock += 120_000;
  await visit(m.links[0], CHROME);
  await call(ben.key, 'POST', '/api/self-view', { linkToken: m.linkToken });
  assert.equal((await details()).clicks, 0);
  clock += 120_000;
  await visit(m.pixelUrl);
  assert.equal((await details()).opens, 1);
  // If both were viewing, the reason is the sender's own view.
  await call(ben.key, 'POST', '/api/self-view', { pixelToken: m.pixelToken });
  await call(ana.key, 'POST', '/api/self-view', { pixelToken: m.pixelToken });
  assert.match((await details()).events.at(-1).reason, /^You were viewing/);
});

test("each person chooses whether teammates' opens count, without alerts about old ones", async () => {
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  const m = await send(ana.key);
  const opens = async () => (await call(ana.key, 'GET', `/api/messages/${m.id}`)).body.opens;
  const alerts = async () => (await call(ana.key, 'GET', '/api/alerts')).body.alerts.map((a) => a.type);
  // Settings work from the extension, so this skips the website session that `call` normally uses for /api/me.
  const set = (key, body) => call({ Authorization: `Bearer ${key}` }, 'POST', '/api/me/settings', body);
  const setting = async (key) => (await call(key, 'GET', '/api/status')).body.ignoreTeam;
  const teamOpen = async () => {
    clock += 600_000;
    await visit(m.pixelUrl);
    await call(ben.key, 'POST', '/api/self-view', { pixelToken: m.pixelToken });
    clock += 60_000;
  };

  assert.deepEqual([await setting(ana.key), await setting(ben.key)], [true, true], 'on by default');
  await teamOpen();
  assert.deepEqual([await opens(), await alerts()], [0, []]);

  const { version } = (await call(ana.key, 'GET', '/api/messages')).body;
  assert.equal((await set(ana.key, { ignoreTeam: false })).status, 200);
  assert.deepEqual([await setting(ana.key), await setting(ben.key)], [false, true], 'only changes their own');
  assert.ok(!(await call(ana.key, 'GET', `/api/messages?since=${version}`)).body.unchanged, 'results update straight away');
  assert.deepEqual([await opens(), await alerts()], [1, []], 'earlier opens count, but stay quiet');
  const d = (await call(ana.key, 'GET', `/api/messages/${m.id}`)).body;
  assert.ok(!('team' in d.events[0]) && !/teammate/i.test(d.events[0].reason));

  await teamOpen();
  assert.deepEqual([await opens(), await alerts()], [2, ['open']], 'new opens alert as usual');
  await set(ana.key, { ignoreTeam: true });
  assert.deepEqual([await opens(), await alerts()], [0, []]);
  clock += 600_000;
  await visit(m.pixelUrl);
  clock += 60_000;
  assert.deepEqual([await opens(), await alerts()], [1, ['open']], 'real opens still alert');

  for (const body of [{}, { ignoreTeam: 1 }, { ignoreTeam: true, role: 'admin' }, { role: 'admin' }]) {
    assert.equal((await set(ana.key, body)).status, 400);
  }
  assert.equal((await call({}, 'POST', '/api/me/settings', { ignoreTeam: false })).status, 401);
  assert.equal((await call({ Cookie: web.get(ana.key).Cookie }, 'POST', '/api/me/settings', { ignoreTeam: false })).status, 403);
});

test("a teammate's view reports are limited, and can't change anything else", async () => {
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  const m = await send(ana.key);
  for (let i = 0; i < 510; i++) {
    store.mailbox(ben.id).selfView({ pixelToken: m.pixelToken });
    store.mailbox(ben.id).selfView({ pixelToken: m.pixelToken });
    clock += 2000;
  }
  clock += 120_000;
  await visit(m.pixelUrl);
  await call(ben.key, 'POST', '/api/self-view', { pixelToken: m.pixelToken });
  assert.equal((await call(ana.key, 'GET', `/api/messages/${m.id}`)).body.opens, 1, 'no more than 500 are saved');
  // The limit doesn't affect the sender's own views.
  await call(ana.key, 'POST', '/api/self-view', { pixelToken: m.pixelToken });
  assert.equal((await call(ana.key, 'GET', `/api/messages/${m.id}`)).body.opens, 0);

  assert.equal((await call(ben.key, 'PATCH', `/api/messages/${m.id}`, { replied: true })).status, 404);
  assert.equal((await call(ben.key, 'POST', `/api/messages/${m.id}/reply-detected`, {})).status, 404);
  assert.equal((await call(ana.key, 'GET', `/api/messages/${m.id}`)).body.repliedAt, null);

  // Someone whose access is off can't report views.
  clock += 120_000;
  await visit(m.pixelUrl);
  await call(OWNER_KEY, 'PATCH', `/api/users/${ben.id}`, { active: false });
  assert.equal((await call(ben.key, 'POST', '/api/self-view', { pixelToken: m.pixelToken })).status, 401);
  assert.equal((await call(ana.key, 'GET', `/api/messages/${m.id}`)).body.opens, 1);
});

test('Never track lists cover the team, stay private, and are always checked', async () => {
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  const admin = await addUser('Admin', 'admin');
  const edit = (who, method, list, entry) => call(web.get(who.key), method, '/api/never-track', { list, entry });
  const lists = async (who) => (await call(who.key, 'GET', '/api/never-track')).body;
  const track = async (who, ...recipients) =>
    (await call(who.key, 'POST', '/api/messages', { recipients, subject: 'PRIVATE', links: [] }));

  assert.deepEqual((await edit(ana, 'POST', 'own', ' Sam@Example.COM ')).body, { own: ['sam@example.com'], team: [] });
  assert.equal((await edit(ana, 'POST', 'own', 'sam@example.com')).status, 200);
  assert.equal((await edit(ana, 'POST', 'team', 'x.example')).status, 403, 'members only change their own list');
  assert.deepEqual((await edit(admin, 'POST', 'team', 'Acme.Example')).body.team, ['@acme.example']);
  assert.deepEqual(await lists(ana), { own: ['sam@example.com'], team: ['@acme.example'] });
  for (const who of [ben, admin]) assert.deepEqual((await lists(who)).own, [], 'nobody else sees a personal list');

  const refused = await track(ana, 'new@client.example', 'SAM@example.com');
  assert.deepEqual([refused.status, refused.body.code], [409, 'never-track']);
  assert.equal((await track(ben, 'sam@example.com')).status, 201, "someone else's list doesn't apply");
  for (const email of ['a@acme.example', 'a@mail.acme.example']) assert.equal((await track(ben, 'c@x.example', email)).status, 409, email);
  for (const email of ['a@notacme.example', 'a@acme.example.example', 'acme.example@x.example']) assert.equal((await track(ben, email)).status, 201, email);

  for (const entry of ['', '@', 'com', '@com', 'a@', 'a b@x.example', '@x..example', 'x@y@z.example', '*.example', '@-x.example', '<b>@x.example', null, 5, 'a'.repeat(250) + '@x.example']) {
    assert.equal((await edit(ana, 'POST', 'own', entry)).status, 400, String(entry).slice(0, 20));
  }
  assert.equal((await edit(ana, 'POST', 'other', 'x.example')).status, 400);
  assert.equal((await call({ Authorization: `Bearer ${admin.key}` }, 'POST', '/api/never-track', { list: 'team', entry: 'x.example' })).status, 403);
  assert.equal((await call({}, 'GET', '/api/never-track')).status, 401);

  // Removing a shared entry doesn't remove the same entry from a personal list.
  await edit(ana, 'POST', 'own', '@acme.example');
  assert.deepEqual((await edit(admin, 'DELETE', 'team', 'acme.example')).body.team, []);
  assert.deepEqual((await lists(ana)).own, ['@acme.example', 'sam@example.com']);
  assert.equal((await track(ben, 'a@acme.example')).status, 201);

  for (let i = 0; i < 498; i++) assert.ok(store.mailbox(ana.id).neverTrack.add(`@n${i}.example`));
  assert.equal((await edit(ana, 'POST', 'own', 'one-more.example')).status, 400);
  assert.equal((await edit(ana, 'POST', 'own', 'sam@example.com')).status, 200, 'an entry already on a full list is fine');

  await call(OWNER_KEY, 'PATCH', `/api/users/${ana.id}`, { active: false });
  await call(OWNER_KEY, 'DELETE', `/api/users/${ana.id}`);
  assert.deepEqual(store.mailbox(ana.id).neverTrack.list().own, [], 'deleted with the account');
});

test("members can't use any admin controls", async () => {
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  for (const auth of [ben.key, await login(ben.key)]) {
    for (const [method, path, body] of [
      ['GET', '/api/users'],
      ['POST', '/api/users', { name: 'New', role: 'admin' }],
      ['PATCH', `/api/users/${ben.id}`, { role: 'admin' }],
      ['PATCH', `/api/users/${ana.id}`, { active: false }],
      ['POST', `/api/users/${ana.id}/password`, { password: 'a-new-test-password' }],
      ['POST', '/api/users/owner/password', { password: 'a-new-test-password' }],
      ['DELETE', `/api/users/${ana.id}`],
    ]) {
      assert.equal((await call(auth, method, path, body)).status, 403, `${method} ${path}`);
    }
  }
  assert.equal((await call(ana.key, 'GET', '/api/status')).body.user.role, 'member');
  assert.equal((await call(OWNER_KEY, 'GET', '/api/users')).body.users.length, 3);
});

test('role changes take effect on existing sessions straight away', async () => {
  const ana = await addUser('Ana', 'admin');
  const session = await login(ana.key);
  assert.equal((await call(session, 'GET', '/api/users')).status, 200);
  await call(OWNER_KEY, 'PATCH', `/api/users/${ana.id}`, { role: 'member' });
  assert.equal((await call(session, 'GET', '/api/users')).status, 403);
});

test("admins can't change the owner or their own access", async () => {
  const admin = await addUser('Admin', 'admin');
  for (const id of ['owner', admin.id]) {
    assert.equal((await call(admin.key, 'PATCH', `/api/users/${id}`, { active: false })).status, 403);
    assert.equal((await call(admin.key, 'PATCH', `/api/users/${id}`, { role: 'member' })).status, 403);
    assert.equal((await call(admin.key, 'POST', `/api/users/${id}/password`, { password: 'a-new-test-password' })).status, 403);
    assert.equal((await call(admin.key, 'DELETE', `/api/users/${id}`)).status, 403);
  }
  assert.equal((await call(OWNER_KEY, 'POST', '/api/me/password', { current: OWNER.password, password: 'a-new-test-password' })).status, 409);
});

test('turning off access blocks keys and sessions, stops recording, and keeps links working', async () => {
  const ana = await addUser('Ana');
  const session = await login(ana.key);
  const m = await send(ana.key);
  await call(OWNER_KEY, 'PATCH', `/api/users/${ana.id}`, { active: false });
  for (const auth of [ana.key, session]) assert.equal((await call(auth, 'GET', '/api/messages')).status, 401);
  assert.equal((await signIn(ana.email)).status, 401);

  clock += 60_000;
  assert.equal((await visit(m.pixelUrl)).status, 200);
  assert.equal((await visit(m.links[0], CHROME)).headers.get('location'), 'https://example.org/page');
  await call(OWNER_KEY, 'PATCH', `/api/users/${ana.id}`, { active: true });
  for (const auth of [ana.key, session]) assert.equal((await call(auth, 'GET', '/api/messages')).status, 401, 'old sign-ins stay ended');
  assert.deepEqual((await call(tokens(ana.id), 'GET', `/api/messages/${m.id}`)).body.events, []);
});

test('accounts must be turned off before deletion, and their links keep working', async () => {
  const ana = await addUser('Ana');
  const m = await send(ana.key);
  assert.equal((await call(OWNER_KEY, 'DELETE', `/api/users/${ana.id}`)).status, 409);
  await call(OWNER_KEY, 'PATCH', `/api/users/${ana.id}`, { active: false });
  assert.equal((await call(OWNER_KEY, 'DELETE', `/api/users/${ana.id}`)).status, 200);
  assert.equal(store.mailbox(ana.id).get(m.id), null);
  assert.equal((await visit(m.links[0], CHROME)).headers.get('location'), 'https://example.org/page');
  assert.equal((await visit(m.pixelUrl)).status, 200);
});

test('people sign in with email and password, on the website and in the extension', async () => {
  const ana = await addUser('Ana');
  const site = await signIn('  ANA@Team.Example ');
  assert.equal(site.status, 200);
  assert.equal((await call(cookieFrom(site), 'GET', '/api/status')).body.user.id, ana.id);
  const extension = await signIn(ana.email, PASSWORD, { client: 'extension' });
  assert.equal(extension.headers.get('set-cookie'), null);
  assert.equal((await call(extension.body.token, 'GET', '/api/status')).body.user.id, ana.id);
  const owner = await signIn(OWNER.email, ` ${OWNER.password}\n`);
  assert.equal((await call(cookieFrom(owner), 'GET', '/api/status')).body.user.isOwner, true);
});

test('wrong, unknown, inactive and password-less accounts all get the same answer', async () => {
  const ana = await addUser('Ana');
  const off = await addUser('Off');
  await call(OWNER_KEY, 'PATCH', `/api/users/${off.id}`, { active: false });
  store.users.create({ name: 'None', email: 'none@team.example', role: 'member', passwordHash: null });
  const answers = [];
  for (const [email, password] of [[ana.email, 'wrong-password'], ['nobody@team.example', PASSWORD], [off.email, PASSWORD],
    ['none@team.example', PASSWORD], [OWNER.email, PASSWORD], [ana.email, `${PASSWORD} `], [ana.email, ''], [ana.email, null]]) {
    const res = await signIn(email, password);
    assert.equal(res.headers.get('set-cookie'), null);
    answers.push(`${res.status} ${res.body.error}`);
  }
  assert.deepEqual([...new Set(answers)], ['401 Email or password not accepted']);
});

test('a temporary password only lets someone choose their own', async () => {
  const ana = await addUser('Ana', 'admin', { ready: false });
  assert.equal((await signIn(ana.email, PASSWORD, { client: 'extension' })).status, 403);
  const session = cookieFrom(await signIn(ana.email));
  assert.equal((await call(session, 'GET', '/api/status')).body.user.mustChangePassword, true);
  for (const [method, path, body] of [['GET', '/api/messages'], ['GET', '/api/alerts'], ['GET', '/api/users'],
    ['POST', '/api/messages', {}], ['POST', '/api/restore', {}], ['POST', '/api/users', { name: 'X' }]]) {
    assert.equal((await call(session, method, path, body)).status, 403, path);
  }
  const change = (current, password) => call(session, 'POST', '/api/me/password', { current, password });
  assert.equal((await change('not-the-password', 'a-new-test-password')).status, 400);
  for (const weak of ['short', 'a'.repeat(20), ana.email, 'x'.repeat(129), PASSWORD, null]) {
    assert.equal((await change(PASSWORD, weak)).status, 400, String(weak));
  }
  const res = await change(PASSWORD, 'a-new-test-password');
  assert.equal(res.status, 200);
  assert.equal((await call(session, 'GET', '/api/status')).status, 401);
  assert.equal((await call(cookieFrom(res), 'GET', '/api/users')).status, 200);
  assert.equal((await signIn(ana.email)).status, 401);
  assert.equal((await signIn(ana.email, 'a-new-test-password', { client: 'extension' })).status, 200);
});

test('changing a password ends other sign-ins, and an admin reset ends all of them', async () => {
  const ana = await addUser('Ana');
  const m = await send(ana.key);
  const other = webSession(ana.id);
  const mine = webSession(ana.id);
  const res = await call(mine, 'POST', '/api/me/password', { current: PASSWORD, password: 'a-new-test-password' });
  const renewed = cookieFrom(res);
  for (const auth of [ana.key, other, mine]) assert.equal((await call(auth, 'GET', '/api/status')).status, 401);
  assert.equal((await call(renewed, 'GET', `/api/messages/${m.id}`)).status, 200);

  const reset = await call(OWNER_KEY, 'POST', `/api/users/${ana.id}/password`,
    { email: 'ana.new@team.example', password: 'reset-test-password' });
  assert.equal(reset.status, 200);
  assert.equal((await call(renewed, 'GET', '/api/status')).status, 401);
  assert.equal((await signIn('ana@team.example', 'reset-test-password')).status, 401);
  const again = cookieFrom(await signIn('ana.new@team.example', 'reset-test-password'));
  assert.equal((await call(again, 'GET', '/api/status')).body.user.mustChangePassword, true);
  assert.ok(store.mailbox(ana.id).get(m.id), 'history is kept');
});

test('signing out ends only that sign-in, and extension sign-ins expire', async () => {
  const ana = await addUser('Ana');
  const [first, second] = [webSession(ana.id), webSession(ana.id)];
  await call(first, 'POST', '/api/logout', {});
  assert.equal((await call(first, 'GET', '/api/status')).status, 401);
  assert.equal((await call(second, 'GET', '/api/status')).status, 200);
  clock += 179 * 86_400_000;
  assert.equal((await call(ana.key, 'GET', '/api/status')).status, 200);
  clock += 2 * 86_400_000;
  assert.equal((await call(ana.key, 'GET', '/api/status')).status, 401);
});

test("website and extension tokens can't be swapped, and the extension can't manage accounts", async () => {
  const site = web.get(OWNER_KEY).Cookie.split('=')[1];
  assert.equal((await call(site, 'GET', '/api/status')).status, 401);
  assert.equal((await call({ Cookie: `__Host-sentlight=${OWNER_KEY}` }, 'GET', '/api/status')).status, 401);
  const extension = { Authorization: `Bearer ${OWNER_KEY}` };
  assert.equal((await call(extension, 'GET', '/api/status')).status, 200);
  assert.equal((await call(extension, 'GET', '/api/users')).status, 403);
  assert.equal((await call(extension, 'POST', '/api/users', { name: 'X' })).status, 403);
  assert.equal((await call(extension, 'POST', '/api/me/password', {})).status, 403);
});

test('repeated guesses are limited, even in parallel and after a restart', async () => {
  const ana = await addUser('Ana');
  const results = await Promise.all(Array.from({ length: 14 }, () => signIn(ana.email, 'wrong-password')));
  assert.equal(results.filter((r) => r.status === 401).length, 10);
  assert.equal(results.filter((r) => r.status === 429).length, 4);
  assert.equal((await signIn(ana.email)).status, 429, 'the right password waits too');
  assert.equal((await call(ana.key, 'GET', '/api/status')).status, 200, 'existing sign-ins still work');

  // A new app has no memory of earlier attempts, so this uses the saved count.
  const restarted = createServer(createApp({ store, passwords, baseUrl: BASE, trackingReady: true, now: () => clock }));
  await new Promise((done) => restarted.listen(0, '127.0.0.1', done));
  const normal = origin;
  origin = `http://127.0.0.1:${restarted.address().port}`;
  try {
    assert.equal((await signIn(ana.email)).status, 429);
    assert.equal((await signIn(OWNER.email, OWNER.password)).status, 200, 'other accounts still work');
    clock += 15 * 60_000 + 1;
    assert.equal((await signIn(ana.email)).status, 200);
    assert.equal(store.users.internal(ana.id).failures, 0);
  } finally {
    origin = normal;
    restarted.closeAllConnections();
    await new Promise((done) => restarted.close(done));
  }
});

test('trying many emails from one network is limited', async () => {
  const statuses = [];
  for (let i = 0; i < 32; i++) statuses.push((await signIn(`person${i}@team.example`)).status);
  assert.deepEqual([statuses.filter((s) => s === 401).length, statuses.filter((s) => s === 429).length], [30, 2]);
});

test('changes made while a password is being checked are respected', async () => {
  const ana = await addUser('Ana');
  let during = () => {};
  const slow = {
    hash: async (value) => { const hash = await passwords.hash(value); during(); return hash; },
    verify: async (...args) => { const ok = await passwords.verify(...args); during(); return ok; },
  };
  const app = createServer(createApp({ store, passwords: slow, baseUrl: BASE, trackingReady: true, now: () => clock }));
  await new Promise((done) => app.listen(0, '127.0.0.1', done));
  const normal = origin;
  origin = `http://127.0.0.1:${app.address().port}`;
  try {
    during = () => store.users.update(ana.id, { active: false });
    assert.equal((await signIn(ana.email)).status, 401, 'access turned off during sign-in');

    during = () => {};
    store.users.update(ana.id, { active: true });
    const replacement = await passwords.hash('replacement-password');
    const mine = webSession(ana.id);
    let calls = 0;
    during = () => { calls += 1; if (calls === 2) store.users.setPassword(ana.id, replacement, true); };
    assert.equal((await call(mine, 'POST', '/api/me/password', { current: PASSWORD, password: 'a-new-test-password' })).status, 401);
    assert.equal(store.users.internal(ana.id).password_hash, replacement, "an admin's reset isn't overwritten");

    const admin = await addUser('Admin', 'admin');
    during = () => store.users.update(admin.id, { role: 'member' });
    const made = await call(admin.key, 'POST', '/api/users', { name: 'New', email: 'new@team.example', password: PASSWORD });
    assert.equal(made.status, 403, 'admin access removed while adding someone');
    assert.equal(store.users.byEmail('new@team.example'), null);
  } finally {
    origin = normal;
    app.closeAllConnections();
    await new Promise((done) => app.close(done));
  }
});

test('account responses never include key hashes or email data, and input is checked', async () => {
  const ana = await addUser('  Ana  ');
  assert.equal(ana.name, 'Ana');
  await send(ana.key);
  for (const res of [await call(OWNER_KEY, 'GET', '/api/users'), await call(ana.key, 'GET', '/api/status')]) {
    const text = JSON.stringify(res.body);
    for (const secret of ['hash', ana.key, OWNER_KEY, PASSWORD, OWNER.password, 'failures', 'binding', 'sam@example.com', 'Private subject']) {
      assert.ok(!text.includes(secret), secret);
    }
  }
  const valid = { name: 'New', email: 'new@team.example', password: PASSWORD };
  for (const body of [{}, { name: ' ' }, { name: 'x'.repeat(81) }, { role: 'owner' }, { email: 'nope' }, { email: 'a@b' },
    { email: 'a@b.co, c@d.co' }, { password: 'short' }, { password: undefined }]) {
    const full = Object.keys(body).length ? { ...valid, ...body } : {};
    assert.equal((await call(OWNER_KEY, 'POST', '/api/users', full)).status, 400, JSON.stringify(body));
  }
  for (const email of ['ANA@team.example', OWNER.email]) {
    assert.equal((await call(OWNER_KEY, 'POST', '/api/users', { ...valid, email })).status, 409, email);
  }
  const ben = await addUser('Ben');
  assert.equal((await call(OWNER_KEY, 'PATCH', `/api/users/${ben.id}`, { email: ana.email })).status, 409);
  assert.equal((await call(OWNER_KEY, 'POST', `/api/users/${ben.id}/password`, { email: OWNER.email, password: PASSWORD })).status, 409);
  for (const body of [{ key_hash: 'x' }, { password_hash: 'x' }, { must_change: 0 }, { active: 1 }, { role: 'owner' }, { id: 'owner' }]) {
    assert.equal((await call(OWNER_KEY, 'PATCH', `/api/users/${ana.id}`, body)).status, 400);
  }
  assert.throws(() => store.mailbox(undefined));
});

test('admins see roughly who is active, and never any email data', async () => {
  const DAY = 86_400_000;
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  const cara = await addUser('Cara', 'member', { ready: false });
  const list = async () => (await call(OWNER_KEY, 'GET', '/api/users')).body.users;
  const find = async (id) => (await list()).find((u) => u.id === id).activity;

  assert.deepEqual(await find(cara.id), { status: 'new', trackedDaysAgo: null, extensionDaysAgo: null });
  await call(ben.key, 'GET', '/api/alerts');
  assert.deepEqual(await find(ben.id), { status: 'new', trackedDaysAgo: null, extensionDaysAgo: 0 });

  const m = await send(ana.key);
  assert.deepEqual(await find(ana.id), { status: 'active', trackedDaysAgo: 0, extensionDaysAgo: 0 });
  // Days change at midnight IST (18:30 UTC), never at the time the email was sent.
  const IST = 5.5 * 3_600_000;
  const midnight = (Math.floor((clock + IST) / DAY) + 7) * DAY - IST;
  clock = midnight - 1;
  assert.equal((await find(ana.id)).status, 'active');
  clock = midnight;
  // An open browser keeps checking in, but that alone doesn't count as using Sentlight.
  await call(ana.key, 'GET', '/api/alerts');
  assert.deepEqual(await find(ana.id), { status: 'inactive', trackedDaysAgo: 7, extensionDaysAgo: 0 });

  // Deleting an email's history doesn't change when someone last used Sentlight.
  await call(ana.key, 'DELETE', `/api/messages/${m.id}`);
  assert.equal((await find(ana.id)).status, 'inactive');

  // Website visits aren't extension check-ins.
  clock += 2 * DAY;
  await call(web.get(ana.key), 'GET', '/api/messages');
  assert.equal((await find(ana.id)).extensionDaysAgo, 2);

  const fields = ['active', 'activity', 'createdAt', 'email', 'extensionVersion', 'id', 'isOwner', 'mustChangePassword', 'name', 'passwordExpired', 'role'];
  for (const user of await list()) assert.deepEqual(Object.keys(user).sort(), fields);
  assert.equal((await call(ana.key, 'GET', '/api/users')).status, 403);
  assert.ok(!('activity' in (await call(ana.key, 'GET', '/api/status')).body.user));
});

test('the walkthrough is for new people, and is remembered for each account', async () => {
  const ana = await addUser('Ana', 'member', { ready: false });
  const ben = await addUser('Ben');
  const shows = async (auth) => (await call(auth, 'GET', '/api/status')).body.showWelcome;

  // It waits until a temporary password has been replaced.
  const first = cookieFrom(await signIn(ana.email));
  assert.equal((await call(first, 'POST', '/api/me/welcomed', {})).status, 403);
  const changed = await call(first, 'POST', '/api/me/password', { current: PASSWORD, password: 'another-member-password' });
  const site = cookieFrom(changed);
  assert.equal(await shows(site), true);

  assert.equal((await call({ Cookie: site.Cookie }, 'POST', '/api/me/welcomed', {})).status, 403, 'other sites are blocked');
  assert.equal((await call({ Authorization: `Bearer ${ben.key}` }, 'POST', '/api/me/welcomed', {})).status, 403);
  assert.equal(await shows(site), true);
  assert.equal((await call(site, 'POST', '/api/me/welcomed', {})).status, 200);
  assert.equal(await shows(site), false);
  assert.equal(await shows(web.get(ben.key)), true);

  // Another browser, or a later password reset, doesn't show it again.
  assert.equal(await shows(cookieFrom(await signIn(ana.email, 'another-member-password'))), false);
  await call(OWNER_KEY, 'POST', `/api/users/${ana.id}/password`, { password: PASSWORD });
  assert.equal(await shows(cookieFrom(await signIn(ana.email))), false);
});

test('an upgrade only shows the walkthrough to people who have not started', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sentlight-'));
  const path = join(dir, 'data.db');
  try {
    const before = createStore(openDatabase(path), OWNER);
    assert.equal(before.users.internal('owner').welcomed_at, null, 'a new owner sees it');
    const make = (name) => before.users.create({ name, email: `${name}@team.example`, role: 'member', passwordHash: 'x' }).id;
    const [started, waiting] = [make('started'), make('waiting')];
    before.users.setPassword(started, 'x', false);
    before.close();
    const old = new DatabaseSync(path);
    old.exec('ALTER TABLE users DROP COLUMN welcomed_at');
    old.close();

    for (let i = 0; i < 2; i++) {
      const after = createStore(openDatabase(path), OWNER);
      assert.ok(after.users.internal('owner').welcomed_at);
      assert.ok(after.users.internal(started).welcomed_at);
      assert.equal(after.users.internal(waiting).welcomed_at, null);
      after.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("admins can't work out when an email was sent by watching for the day to change", async () => {
  const DAY = 86_400_000;
  const changesAt = [];
  // In UTC. The last one is already the next day in India.
  for (const hour of [1, 13, 22]) {
    const ana = await addUser(`Ana${hour}`);
    clock = (Math.floor(clock / DAY) + 1) * DAY + hour * 3_600_000 + 1234;
    await send(ana.key);
    const days = async () => (await call(OWNER_KEY, 'GET', '/api/users')).body.users.find((u) => u.id === ana.id).activity.trackedDaysAgo;
    let [low, high] = [clock, clock + 2 * DAY];
    while (high - low > 1) {
      clock = Math.floor((low + high) / 2);
      if (await days() >= 1) high = clock; else low = clock;
    }
    changesAt.push(new Date(high).toISOString().slice(11));
    clock = high;
  }
  assert.deepEqual(changesAt, Array(3).fill('18:30:00.000Z'), 'always midnight IST');
});

test('activity days follow the chosen time zone, including clock changes', () => {
  const HOUR = 3_600_000;
  const daysAgo = (timeZone, sent, later) => {
    let at = Date.parse(sent);
    const saved = createStore(openDatabase(':memory:'), OWNER, () => at, timeZone ? { timeZone } : {});
    const box = saved.mailbox('owner');
    const m = box.create({ recipients: ['sam@example.com'], subject: 'Hello', links: [], reminderDays: 0 });
    box.markSent(m.id, at);
    at = Date.parse(later);
    const days = saved.users.list().find((u) => u.id === 'owner').activity.trackedDaysAgo;
    saved.close();
    return days;
  };
  const switches = (zone, midnight) => {
    const at = Date.parse(midnight);
    const sent = new Date(at - 3 * HOUR).toISOString();
    assert.equal(daysAgo(zone, sent, new Date(at - 1).toISOString()), 0, `${zone} before midnight`);
    assert.equal(daysAgo(zone, sent, midnight), 1, `${zone} at midnight`);
  };
  switches(undefined, '2026-06-10T00:00:00.000Z'); // UTC unless a time zone is chosen
  switches('Asia/Kolkata', '2026-06-10T18:30:00.000Z');
  switches('America/New_York', '2026-01-10T05:00:00.000Z');
  switches('America/New_York', '2026-06-10T04:00:00.000Z');
  assert.ok(isTimeZone('Europe/London') && !isTimeZone('Mars/Base') && !isTimeZone('') && !isTimeZone(undefined));
});

test('temporary passwords expire after 3 days', async () => {
  const DAY = 86_400_000;
  const ana = await addUser('Ana', 'member', { ready: false });
  const expired = async () => (await call(OWNER_KEY, 'GET', '/api/users')).body.users.find((u) => u.id === ana.id).passwordExpired;
  const start = clock;
  clock = start + 3 * DAY - 1;
  const early = await signIn(ana.email);
  assert.deepEqual([early.status, await expired()], [200, false]);

  clock = start + 3 * DAY;
  assert.equal(await expired(), true);
  const late = await signIn(ana.email);
  assert.equal(late.status, 403);
  assert.match(late.body.error, /has expired/);
  assert.equal(late.headers.get('set-cookie'), null);
  // A wrong password gets the usual reply, so this doesn't reveal which accounts exist.
  assert.deepEqual((await signIn(ana.email, 'wrong-password-here')).body, { error: 'Email or password not accepted' });
  // Someone who signed in earlier can't use the expired password to choose a new one.
  const change = { current: PASSWORD, password: 'another-member-password' };
  assert.equal((await call(cookieFrom(early), 'POST', '/api/me/password', change)).status, 403);

  // A reset gives them another 3 days, and chosen passwords don't expire.
  await call(OWNER_KEY, 'POST', `/api/users/${ana.id}/password`, { password: PASSWORD });
  const again = await signIn(ana.email);
  assert.equal((await call(cookieFrom(again), 'POST', '/api/me/password', change)).status, 200);
  clock += 20 * DAY;
  assert.deepEqual([(await signIn(ana.email, change.password)).status, await expired()], [200, false]);
});

test('sign-in cookies can only come from this exact address', async () => {
  const ana = await addUser('Ana');
  const cookie = (await signIn(ana.email)).headers.get('set-cookie');
  assert.match(cookie, /^__Host-sentlight=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
  assert.ok(!/Domain/i.test(cookie));
  const { token } = store.sessions.create(ana.id, 'web');
  assert.equal((await call({ Cookie: `sentlight=${token}` }, 'GET', '/api/status')).status, 401, 'unprotected name');
  // One planted by another subdomain is ignored, even if it comes first.
  const both = await call({ Cookie: `sentlight=${'A'.repeat(43)}; __Host-sentlight=${token}` }, 'GET', '/api/status');
  assert.equal(both.body.user.id, ana.id);
});

test('an upgrade gives existing temporary passwords 3 more days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sentlight-'));
  const path = join(dir, 'data.db');
  try {
    const before = createStore(openDatabase(path), OWNER, () => clock);
    const { id } = before.users.create({ name: 'Ana', email: 'ana@team.example', role: 'member', passwordHash: 'x' });
    before.close();
    const old = new DatabaseSync(path);
    old.exec('ALTER TABLE users DROP COLUMN temporary_until');
    old.close();
    const upgradedAt = clock + 90 * 86_400_000;
    for (const [days, expired] of [[0, false], [2, false], [3, true]]) {
      const after = createStore(openDatabase(path), OWNER, () => upgradedAt + days * 86_400_000);
      assert.equal(after.users.isExpired(after.users.internal(id)), expired);
      assert.equal(after.users.isExpired(after.users.internal('owner')), false);
      after.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("Team shows each person's oldest recent extension version", async () => {
  const DAY = 86_400_000;
  const ana = await addUser('Ana');
  const second = store.sessions.create(ana.id, 'extension').token;
  const use = (key, version) => call({ Authorization: `Bearer ${key}`, ...(version === undefined ? {} : { 'X-Sentlight-Version': version }) }, 'GET', '/api/alerts');
  const shown = async () => (await call(OWNER_KEY, 'GET', '/api/users')).body.users.find((u) => u.id === ana.id).extensionVersion;

  assert.equal(await shown(), null, 'sign-ins that have never been used');
  await use(ana.key, '0.10.0');
  assert.equal(await shown(), '0.10.0');
  await use(second, '0.9.1');
  assert.equal(await shown(), '0.9.1', 'compared as numbers, not text');
  await use(second);
  assert.equal(await shown(), 'unknown', "older extensions don't send a version");
  await use(second, '0.10.0');
  assert.equal(await shown(), '0.10.0', 'updates straight away');

  for (const value of ['1', '99999.1', '1.2.3.4.5', '<b>1.2</b>', '1.2; x', 'x'.repeat(500)]) {
    assert.equal((await use(second, value)).status, 200);
    assert.equal(await shown(), 'unknown', value.slice(0, 20));
  }
  // Unused sign-ins, the website, and signing out don't affect it.
  clock += 5 * DAY;
  await use(ana.key, '0.11.0');
  assert.equal(await shown(), 'unknown');
  clock += 3 * DAY;
  assert.equal(await shown(), '0.11.0');
  await call({ ...web.get(ana.key), 'X-Sentlight-Version': '0.1.0' }, 'GET', '/api/messages');
  assert.equal(await shown(), '0.11.0');
  await call({ Authorization: `Bearer ${ana.key}` }, 'POST', '/api/logout', {});
  assert.equal(await shown(), null);
  assert.ok(!('extensionVersion' in (await call(web.get(ana.key), 'GET', '/api/status')).body.user));
});

test('using different versions in two Chrome profiles only saves each one once a day', async () => {
  const ana = await addUser('Ana');
  const second = store.sessions.create(ana.id, 'extension').token;
  const seenAt = (token) => store.sessions.find(token, 'extension').session_seen_at;
  const start = clock;
  for (let minute = 0; minute < 60; minute++) {
    await call({ Authorization: `Bearer ${ana.key}`, 'X-Sentlight-Version': '0.8.0' }, 'GET', '/api/alerts');
    await call({ Authorization: `Bearer ${second}` }, 'GET', '/api/alerts');
    clock += 60_000;
  }
  assert.deepEqual([seenAt(ana.key), seenAt(second)], [start, start]);
  clock = start + 86_400_000;
  await call({ Authorization: `Bearer ${second}` }, 'GET', '/api/alerts');
  assert.deepEqual([seenAt(ana.key), seenAt(second)], [start, clock]);
});

test('an upgrade keeps people signed in, with no version yet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sentlight-'));
  const path = join(dir, 'data.db');
  try {
    const before = createStore(openDatabase(path), OWNER);
    const { id } = before.users.create({ name: 'Ana', email: 'ana@team.example', role: 'member', passwordHash: 'x' });
    const { token } = before.sessions.create(id, 'extension');
    before.close();
    const old = new DatabaseSync(path);
    old.exec('ALTER TABLE sessions DROP COLUMN version; ALTER TABLE sessions DROP COLUMN seen_at');
    old.close();
    for (let i = 0; i < 2; i++) {
      const after = createStore(openDatabase(path), OWNER);
      assert.equal(after.sessions.find(token, 'extension').id, id);
      assert.equal(after.users.list().find((u) => u.id === id).extensionVersion, null);
      after.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('extension check-ins are saved at most once an hour', async () => {
  const ana = await addUser('Ana');
  const saved = () => store.users.internal(ana.id).extension_at;
  await call(ana.key, 'GET', '/api/alerts');
  const first = saved();
  clock += 3_599_999;
  await call(ana.key, 'GET', '/api/alerts');
  assert.equal(saved(), first);
  clock += 1;
  await call(ana.key, 'GET', '/api/alerts');
  assert.equal(saved(), clock);
});

test('upgrades a single-person database, keeps its history, and stores no plain passwords or tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sentlight-'));
  const path = join(dir, 'old.db');
  try {
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE messages (id TEXT PRIMARY KEY, pixel_token TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL,
        subject TEXT NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER, replied_at INTEGER,
        muted INTEGER NOT NULL DEFAULT 0, reminder_days INTEGER NOT NULL DEFAULT 3, reminder_dismissed_at INTEGER);
      CREATE TABLE links (token TEXT PRIMARY KEY, message_id TEXT REFERENCES messages(id) ON DELETE SET NULL, url TEXT NOT NULL);
      CREATE TABLE events (id INTEGER PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, link_token TEXT, at INTEGER NOT NULL, client TEXT NOT NULL, own INTEGER NOT NULL DEFAULT 0);
      INSERT INTO messages (id, pixel_token, recipient, subject, created_at, sent_at)
        VALUES ('old-id', 'old-pixel', 'sam@example.com', 'Before', 1000, 1000);
      INSERT INTO links VALUES ('old-link', 'old-id', 'https://example.org/old');
      INSERT INTO events (message_id, kind, at, client) VALUES ('old-id', 'open', 900000, 'gmail-proxy');
    `);
    old.close();

    const later = { email: OWNER.email, password: 'changed-owner-password' };
    const hash = await passwords.hash(PASSWORD);
    let memberToken, ownerToken;
    for (const owner of [OWNER, OWNER, later]) {
      const upgraded = createStore(openDatabase(path), owner);
      assert.equal(upgraded.mailbox('owner').get('old-id').status, 'opened');
      assert.equal(upgraded.linkUrl('old-link'), 'https://example.org/old');
      assert.ok(upgraded.users.isOwnerPassword(owner.password));
      assert.equal(upgraded.users.internal('owner').tracked_at, 1000);
      if (!memberToken) {
        const ana = upgraded.users.create({ name: 'Ana', email: 'ana@team.example', role: 'member', passwordHash: hash });
        memberToken = upgraded.sessions.create(ana.id, 'extension').token;
        ownerToken = upgraded.sessions.create('owner', 'web').token;
      }
      assert.deepEqual(upgraded.mailbox(upgraded.sessions.find(memberToken, 'extension').id).page().messages, []);
      // Changing the owner's password ends the owner's sign-ins, and nobody else's.
      assert.equal(Boolean(upgraded.sessions.find(ownerToken, 'web')), owner === OWNER);
      upgraded.close();
    }
    const file = readFileSync(path);
    for (const secret of [memberToken, ownerToken, PASSWORD, OWNER.password, later.password]) assert.ok(!file.includes(secret));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('routine checks stop early, notice changes, and never match another account', async () => {
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  const m = await send(ana.key);
  const get = async (key, path, since) =>
    (await call(key, 'GET', `${path}${since ? `?since=${since}` : ''}`)).body;

  for (const path of ['/api/messages', '/api/alerts']) {
    const first = await get(ana.key, path);
    assert.deepEqual(await get(ana.key, path, first.version), { unchanged: true });
    // Ben's response is always his own, even with Ana's version.
    const other = await get(ben.key, path, first.version);
    assert.equal(other.unchanged, undefined);
    assert.deepEqual(other.messages ?? other.alerts, []);
    assert.equal((await get(ana.key, path, 'nonsense')).unchanged, undefined);
  }

  // A new open appears in the list now, and as an alert after the delay, with no other change.
  const list = await get(ana.key, '/api/messages');
  clock += 60_000;
  await visit(m.pixelUrl);
  assert.equal((await get(ana.key, '/api/messages', list.version)).messages[0].status, 'opened');
  const waiting = await get(ana.key, '/api/alerts');
  assert.deepEqual(waiting.alerts, []);
  assert.deepEqual(await get(ana.key, '/api/alerts', waiting.version), { unchanged: true });
  clock += 36_000;
  const alerted = await get(ana.key, '/api/alerts', waiting.version);
  assert.deepEqual(alerted.alerts.map((a) => a.type), ['open']);

  // Reminders also appear because of time alone.
  const before = await get(ana.key, '/api/messages');
  clock += 3 * 86_400_000;
  assert.equal((await get(ana.key, '/api/messages', before.version)).messages[0].isDue, true);
  assert.ok((await get(ana.key, '/api/alerts', alerted.version)).alerts.some((a) => a.type === 'reminder'));

  // Every kind of change is noticed.
  for (const change of [
    () => call(ana.key, 'PATCH', `/api/messages/${m.id}`, { muted: true }),
    () => call(ana.key, 'POST', '/api/self-view', { pixelToken: m.pixelToken }),
    () => visit(m.links[0], CHROME),
    () => send(ana.key),
    () => call(ana.key, 'DELETE', `/api/messages/${m.id}`),
    () => store.purge(180),
  ]) {
    const { version } = await get(ana.key, '/api/messages');
    clock += 5000;
    await change();
    assert.equal((await get(ana.key, '/api/messages', version)).unchanged, undefined, String(change));
  }
});

test('old activity does not alert again, but an email opened after weeks is a hot lead', async () => {
  const ana = await addUser('Ana');
  const m = await send(ana.key);
  await call(ana.key, 'PATCH', `/api/messages/${m.id}`, { reminderDays: 0 });
  clock += 60_000;
  await visit(m.pixelUrl);
  clock += 20 * 86_400_000;
  await visit(m.pixelUrl);
  clock += 60_000;
  const extension = { Authorization: `Bearer ${ana.key}`, 'X-Sentlight-Version': '0.12.0' };
  const { alerts } = (await call(extension, 'GET', '/api/alerts')).body;
  assert.deepEqual(alerts.map((a) => [a.type, a.sign, a.quietDays, a.first]), [['hot', 'revived', 20, false]]);
});

test('near the daily limit, lists pause but links, opens and sending keep working', async () => {
  const limited = createServer(createApp({
    store, passwords, baseUrl: BASE, trackingReady: true, now: () => clock, nearLimit: () => true,
  }));
  const m = await send(OWNER_KEY);
  const { version } = (await call(OWNER_KEY, 'GET', '/api/messages')).body;
  await new Promise((done) => limited.listen(0, '127.0.0.1', done));
  const normal = origin;
  origin = `http://127.0.0.1:${limited.address().port}`;
  try {
    assert.deepEqual((await call(OWNER_KEY, 'GET', `/api/messages?since=${version}`)).body, { unchanged: true });
    assert.equal((await call(OWNER_KEY, 'GET', '/api/messages')).status, 503);
    assert.equal((await call(OWNER_KEY, 'GET', '/api/alerts')).status, 503);
    assert.equal((await visit(m.links[0], CHROME)).status, 302);
    assert.equal((await visit(m.pixelUrl)).status, 200);
    assert.ok((await send(OWNER_KEY)).id);
  } finally {
    origin = normal;
    limited.closeAllConnections();
    await new Promise((done) => limited.close(done));
  }
});

test('upgrades an access key database: old keys stop working, and people get a password from an admin', async () => {
  const db = openDatabase(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
    INSERT INTO users (id, name, role, key_hash, created_at) VALUES
      ('owner', 'Owner', 'admin', 'old-owner-hash', 1), ('old-member', 'Old', 'member', 'old-member-hash', 2);
  `);
  const upgraded = createStore(db, OWNER, () => clock);
  assert.equal(db.prepare("SELECT count(*) AS n FROM users WHERE key_hash LIKE 'old-%'").get().n, 0);
  const old = upgraded.users.get('old-member');
  assert.deepEqual([old.email, old.active, old.mustChangePassword], [null, true, true]);
  assert.equal(upgraded.users.get('owner').mustChangePassword, false);
  upgraded.users.update('old-member', { email: 'old@team.example' });
  upgraded.users.setPassword('old-member', await passwords.hash(PASSWORD), true);
  assert.equal(upgraded.users.byEmail('old@team.example').id, 'old-member');
  upgraded.close();
});

const GROUP = ['sam@example.com', 'maya@example.com', 'theo@example.com'];
async function sendGroup(key, recipients = GROUP) {
  const { status, body } = await call(key, 'POST', '/api/messages', { recipients, subject: 'Group', links: ['https://example.org/g'] });
  assert.equal(status, 201);
  await call(key, 'POST', `/api/messages/${body.id}/sent`, { sentAt: clock });
  return body;
}

test('a group email keeps every recipient, and its results belong to the whole group', async () => {
  const ana = await addUser('Ana');
  const ben = await addUser('Ben');
  const m = await sendGroup(ana.key, ['Sam@Example.com', 'sam@example.com', ...GROUP.slice(1)]);
  clock += 60_000;
  for (let i = 0; i < 4; i++) { await visit(m.pixelUrl); clock += 1000; }
  clock += 60_000;
  const { body } = await call(ana.key, 'GET', `/api/messages/${m.id}`);
  assert.deepEqual(body.recipients, GROUP, 'lower case, without duplicates');
  assert.deepEqual([body.status, body.opens], ['opened', 4]);
  for (const event of body.events) assert.ok(!('recipient' in event), 'no event claims to know who it was');
  const { alerts } = (await call(ana.key, 'GET', '/api/alerts')).body;
  assert.deepEqual(alerts.map((a) => [a.type, a.recipients]), [['open', GROUP]]);

  for (const key of [ben.key, OWNER_KEY]) {
    for (const path of ['/api/messages', '/api/alerts', `/api/messages/${m.id}`, '/api/status']) {
      assert.ok(!JSON.stringify((await call(key, 'GET', path)).body).includes('maya@example.com'), path);
    }
  }
  assert.ok(!JSON.stringify((await call(OWNER_KEY, 'GET', '/api/users')).body).includes('maya@example.com'));
});

test('emails to one person are unchanged, and unclear recipient lists are refused', async () => {
  const one = await send(OWNER_KEY);
  assert.deepEqual((await call(OWNER_KEY, 'GET', `/api/messages/${one.id}`)).body.recipients, ['sam@example.com']);
  const many = (n) => Array.from({ length: n }, (_, i) => `person${i}@example.com`);
  const post = (extra) => call(OWNER_KEY, 'POST', '/api/messages', { subject: '', links: [], ...extra });
  assert.equal((await post({ recipients: many(50) })).status, 201);
  for (const extra of [{}, { recipients: [] }, { recipients: many(51) }, { recipients: 'sam@example.com' }, { recipients: [null] },
    { recipients: ['sam@example.com', 'nobody'] }, { recipients: ['a@b.co, c@d.co'] }, { recipients: null },
    { recipient: 'sam@example.com', recipients: GROUP }]) {
    assert.equal((await post(extra)).status, 400, JSON.stringify(extra).slice(0, 80));
  }
});

test('databases from before group tracking keep their single recipient', () => {
  const db = openDatabase(':memory:');
  const before = createStore(db, OWNER, () => clock);
  const { id } = before.mailbox('owner').create({ recipient: 'sam@example.com', subject: 'Before', links: [], reminderDays: 3 });
  db.exec('ALTER TABLE messages DROP COLUMN recipients');
  const after = createStore(db, OWNER, () => clock);
  assert.deepEqual(after.mailbox('owner').get(id).recipients, ['sam@example.com']);
  after.close();
});
