import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { buildExtension, buildSite, DEFAULT_BRAND, loadRelease, zip } from '../../scripts/build.mjs';
import { createApp } from '../src/app.js';
import { clientType } from '../src/classify.js';
import { deviceName, hotSigns } from '../src/hot.js';
import { dashboardFiles, openDatabase } from '../src/node.js';
import { isPublicHttps, parseOtherUrls } from '../src/origin.js';
import { createPasswords } from '../src/passwords.js';
import { createStore } from '../src/store.js';

const OWNER = { email: 'owner@team.example', password: 'owner-test-password' };
let KEY; // The owner's extension token for this test
const BASE = 'https://track.example.com';
const CHROME = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0 Safari/537.36';
const GMAIL = 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)';
const DAY = 86_400_000;

let clock, store, server, origin;

async function start(options = {}) {
  clock = 1_800_000_000_000;
  store = createStore(openDatabase(':memory:'), OWNER, () => clock);
  KEY = store.sessions.create('owner', 'extension').token;
  server = createServer(createApp({
    store, passwords: createPasswords({ N: 1024, p: 1 }), baseUrl: BASE, trackingReady: true, now: () => clock, ...options,
  }));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  store.close();
}

beforeEach(() => start());
afterEach(stop);

const call = (method, path, body, headers = { Authorization: `Bearer ${KEY}`, 'X-Sentlight-Version': '0.12.0' }) =>
  fetch(origin + path, {
    method,
    headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

const visit = (url, ua = CHROME, extra = {}) =>
  fetch(url.replace(BASE, origin), { redirect: 'manual', headers: { 'User-Agent': ua }, ...extra });

async function prepare(links = []) {
  const res = await call('POST', '/api/messages', { recipient: 'Sam@Example.com', subject: 'Hello', links });
  assert.equal(res.status, 201);
  return res.json();
}

async function send(links) {
  const made = await prepare(links);
  await call('POST', `/api/messages/${made.id}/sent`, { sentAt: clock });
  return made;
}

const details = async (id) => (await call('GET', `/api/messages/${id}`)).json();

test('records a likely open through the Gmail proxy', async () => {
  const m = await send();
  clock += 60_000;
  const res = await visit(m.pixelUrl, GMAIL);
  assert.equal(res.headers.get('content-type'), 'image/gif');
  assert.match(res.headers.get('cache-control'), /no-store/);
  const d = await details(m.id);
  assert.equal(d.status, 'opened');
  assert.equal(d.recipient, 'sam@example.com');
});

test('a click outranks an open, and a reply outranks both', async () => {
  const m = await send(['https://example.org/a?x=1&y=2#part']);
  clock += 60_000;
  await visit(m.pixelUrl);
  const res = await visit(m.links[0]);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'https://example.org/a?x=1&y=2#part');
  assert.equal((await details(m.id)).status, 'clicked');
  await call('PATCH', `/api/messages/${m.id}`, { replied: true });
  assert.equal((await details(m.id)).status, 'replied');
});

test('ignores activity before sending, including when the send report arrives late', async () => {
  const m = await prepare();
  const sentAt = clock + 1000;
  await visit(m.pixelUrl);
  clock += 60_000;
  await visit(m.pixelUrl, GMAIL);
  await call('POST', `/api/messages/${m.id}/sent`, { sentAt });
  assert.deepEqual((await details(m.id)).events.map((e) => e.signal), ['ignored', 'likely']);
});

test('a retried send report does not move the send time', async () => {
  const m = await send();
  const first = (await details(m.id)).sentAt;
  clock += 60_000;
  await call('POST', `/api/messages/${m.id}/sent`, { sentAt: clock });
  assert.equal((await details(m.id)).sentAt, first);
});

test('own compose loads are ignored', async () => {
  const m = await send();
  clock += 60_000;
  await visit(m.pixelUrl, CHROME, { headers: { 'User-Agent': CHROME, Referer: 'https://mail.google.com/' } });
  assert.equal((await details(m.id)).events[0].signal, 'ignored');
});

test('a self-view reported after the open corrects it, without hiding later opens', async () => {
  const m = await send(['https://example.org/']);
  clock += 60_000;
  await visit(m.pixelUrl, GMAIL);
  clock += 5000;
  await call('POST', '/api/self-view', { pixelToken: m.pixelToken });
  assert.equal((await details(m.id)).status, 'sent');
  clock += 60_000;
  await visit(m.pixelUrl, GMAIL);
  assert.equal((await details(m.id)).status, 'opened');
});

test('labels privacy proxies, scanners, instant loads and click bursts', async () => {
  const privacy = await send();
  clock += 60_000;
  await visit(privacy.pixelUrl, 'Mozilla/5.0');
  assert.equal((await details(privacy.id)).status, 'possible');

  const instant = await send();
  clock += 2000;
  await visit(instant.pixelUrl, GMAIL);
  const i = await details(instant.id);
  assert.equal(i.status, 'sent');
  assert.match(i.events[0].reason, /2 seconds after sending/);

  const burst = await send(['https://example.org/1', 'https://example.org/2']);
  clock += 60_000;
  await visit(burst.links[0]);
  clock += 500;
  await visit(burst.links[1]);
  const b = await details(burst.id);
  assert.equal(b.status, 'sent');
  assert.ok(b.events.every((e) => e.signal === 'automated'));

  assert.equal(clientType('Barracuda Sentinel'), 'scanner');
  assert.equal(clientType(''), 'scanner');
});

test('HEAD requests are never counted', async () => {
  const m = await send(['https://example.org/']);
  clock += 60_000;
  await visit(m.pixelUrl, CHROME, { method: 'HEAD' });
  assert.equal((await visit(m.links[0], CHROME, { method: 'HEAD' })).status, 302);
  assert.equal((await details(m.id)).events.length, 0);
});

test('links keep working after history is deleted or expires', async () => {
  const a = await send(['https://example.org/deleted']);
  await call('DELETE', `/api/messages/${a.id}`);
  assert.equal((await visit(a.links[0])).headers.get('location'), 'https://example.org/deleted');

  const b = await send(['https://example.org/expired']);
  clock += 181 * DAY;
  KEY = store.sessions.create('owner', 'extension').token; // The earlier sign-in has expired.
  store.purge(180);
  assert.equal((await call('GET', `/api/messages/${b.id}`)).status, 404);
  assert.equal((await visit(b.links[0])).headers.get('location'), 'https://example.org/expired');
});

test('undo restores links and removes the record', async () => {
  const m = await send(['https://example.org/original']);
  const linkToken = m.links[0].split('/').pop();
  const res = await call('POST', '/api/restore', { linkTokens: [linkToken], discard: [m.pixelToken] });
  assert.equal((await res.json()).links[linkToken], 'https://example.org/original');
  assert.equal((await call('GET', `/api/messages/${m.id}`)).status, 404);
});

test('restore cannot erase older or opened messages', async () => {
  const old = await send();
  clock += 121_000;
  await call('POST', '/api/restore', { discard: [old.pixelToken] });
  assert.equal((await details(old.id)).id, old.id);

  const opened = await send();
  clock += 20_000;
  await visit(opened.pixelUrl, GMAIL);
  await call('POST', '/api/restore', { discard: [opened.pixelToken] });
  assert.equal((await details(opened.id)).id, opened.id);
});

test('reminders become due, stop on reply, and can be dismissed', async () => {
  const m = await send();
  assert.equal((await details(m.id)).isDue, false);
  clock += 3 * DAY;
  assert.equal((await details(m.id)).isDue, true);
  await call('PATCH', `/api/messages/${m.id}`, { replied: true });
  assert.equal((await details(m.id)).isDue, false);
  await call('PATCH', `/api/messages/${m.id}`, { replied: false, reminderDismissed: true });
  assert.equal((await details(m.id)).isDue, false);
  await call('PATCH', `/api/messages/${m.id}`, { reminderDays: 2 });
  assert.equal((await details(m.id)).isDue, true);
});

test('alerts wait for self-view reports, stay stable, and respect mute', async () => {
  const m = await send();
  const alerts = async () => (await (await call('GET', '/api/alerts')).json()).alerts;
  clock += 60_000;
  await visit(m.pixelUrl, GMAIL);
  assert.equal((await alerts()).length, 0);
  clock += 36_000;
  const [alert] = await alerts();
  assert.equal(alert.key, `${m.id}:open`);
  await visit(m.pixelUrl, GMAIL);
  clock += 36_000;
  assert.deepEqual((await alerts()).map((a) => a.key), [alert.key]);
  await call('PATCH', `/api/messages/${m.id}`, { muted: true });
  assert.equal((await alerts()).length, 0);
});

test('alerts for every open cover later opens only, and treat bursts as one', async () => {
  const alerts = async () => (await (await call('GET', '/api/alerts')).json()).alerts;
  const open = async (m, wait) => { clock += wait; await visit(m.pixelUrl, GMAIL); };
  const m = await send();
  await open(m, 60_000);
  await open(m, 600_000);
  clock += 60_000;
  assert.deepEqual((await alerts()).map((a) => a.key), [`${m.id}:open`]);

  const changed = await (await call('PATCH', `/api/messages/${m.id}`, { everyOpen: true })).json();
  assert.equal(changed.everyOpen, true);
  assert.deepEqual((await alerts()).map((a) => a.key), [`${m.id}:open`], 'old opens stay quiet');

  await open(m, 600_000);
  const at = clock;
  await open(m, 60_000);
  assert.equal((await alerts()).length, 2, 'the newest open waits for self-view reports');
  clock += 36_000;
  const both = await alerts();
  assert.equal(both.length, 2, 'a burst is one alert');
  // The third separate read is a hot lead, which replaces the plain alert for that open.
  const hot = both.find((a) => a.type === 'hot');
  assert.deepEqual([hot.at, hot.sign, hot.reads], [at, 'repeat', 3]);

  await call('PATCH', `/api/messages/${m.id}`, { everyOpen: false });
  assert.deepEqual((await alerts()).map((a) => a.key).sort(), [`${m.id}:hot:repeat:3`, `${m.id}:open`]);
  assert.equal((await call('PATCH', `/api/messages/${m.id}`, { everyOpen: 1 })).status, 400);
});

test('hot leads carry the plain alert they replace, and older extensions only get plain ones', async () => {
  const m = await send();
  await call('PATCH', `/api/messages/${m.id}`, { everyOpen: true });
  for (const wait of [60_000, 600_000, 600_000]) { clock += wait; await visit(m.pixelUrl, GMAIL); }
  const at = clock;
  clock += 36_000;
  const alerts = async (version) => (await (await call('GET', '/api/alerts', null,
    { Authorization: `Bearer ${KEY}`, ...(version ? { 'X-Sentlight-Version': version } : {}) })).json()).alerts;
  const plain = { key: `${m.id}:open:3`, type: 'open', at, count: 3 };
  const hot = (await alerts('0.12.0')).find((a) => a.type === 'hot');
  assert.deepEqual(hot.plain, plain, 'so nothing is missed with hot-lead alerts turned off');
  // Versions before 0.12.0 can't show hot leads, and one of them would stop every later notification.
  for (const version of ['0.11.0', '0.9.1', undefined]) {
    const old = await alerts(version);
    assert.ok(old.every((a) => a.type === 'open' && !a.plain), String(version));
    assert.ok(old.some((a) => a.key === plain.key && a.count === 3), String(version));
  }
  assert.ok((await alerts('0.13.0')).some((a) => a.type === 'hot'));
});

test('hot leads: repeat reads, possible forwards and emails opened again after weeks', () => {
  const at = 1_000_000_000_000;
  const open = (id, minutes, extra = {}) => ({ id, kind: 'open', signal: 'likely', at: at + minutes * 60_000, ...extra });
  const types = (events, recipients) => hotSigns(events, at, recipients).map((s) => s.type);

  // A burst is one read, and only the third separate read counts.
  assert.deepEqual(types([open(1, 1), open(2, 2), open(3, 10)]), []);
  assert.deepEqual(hotSigns([open(1, 1), open(2, 10), open(3, 20), open(4, 30)], at)
    .map((s) => [s.type, s.eventId, s.reads]), [['repeat', 3, 3]]);
  assert.deepEqual(types([open(1, 1), { ...open(2, 10), signal: 'automated' }, open(3, 20)]), [], 'only likely reads count');
  const reads = (n) => Array.from({ length: n }, (_, i) => open(i + 1, i * 10));
  assert.deepEqual([types(reads(4), 3), types(reads(5), 3)], [[], ['repeat']], 'a group of 3 needs 5 reads');

  // A new country, or a third device for one person, may be a forward. Gmail opens have neither, so they never are.
  const a = { device: 'laptop', country: 'IN' };
  assert.deepEqual(types([open(1, 1, a), open(2, 2, { device: 'phone', country: 'IN' })]), []);
  assert.deepEqual(hotSigns([open(1, 1, a), open(2, 2, { device: 'other', country: 'DE' })], at)
    .map((s) => [s.type, s.country]), [['forward', 'DE']]);
  assert.deepEqual(types([open(1, 1, a), open(2, 2, { device: 'b' }), open(3, 3, { device: 'c' })]), ['forward']);
  assert.deepEqual(types([open(1, 1), open(2, 2), open(3, 3)].map((e) => ({ ...e, at: at + e.id }))), []);
  // A group email expects one place and up to two devices for each person.
  assert.deepEqual(types([open(1, 1, a), open(2, 2, { device: 'b', country: 'DE' })], 2), []);
  assert.deepEqual(types([open(1, 1, a), open(2, 2, { device: 'b', country: 'DE' }), open(3, 3, { device: 'c', country: 'US' })], 2), ['forward']);

  // Two weeks or more of silence, measured from sending or the last likely activity.
  const day = 24 * 60;
  assert.deepEqual(hotSigns([open(1, 15 * day)], at).map((s) => [s.type, s.quietDays, s.first]), [['revived', 15, true]]);
  assert.deepEqual(hotSigns([open(1, 1), open(2, 13 * day), open(3, 30 * day)], at).filter((s) => s.type === 'revived')
    .map((s) => [s.eventId, s.quietDays, s.first]), [[3, 17, false]]);
});

test('forwards are spotted from the reader, without saving browser details', async () => {
  const m = await send();
  const firefox = 'Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0';
  clock += 60_000;
  store.recordOpen(m.pixelToken, 'direct', false, { ua: CHROME, country: 'IN' });
  clock += 60_000;
  store.recordOpen(m.pixelToken, 'gmail-proxy', false, { ua: GMAIL, country: 'US' }); // Gmail's place says nothing
  clock += 60_000;
  store.recordOpen(m.pixelToken, 'direct', false, { ua: firefox, country: 'XX' }); // Unknown country
  assert.deepEqual((await details(m.id)).hot, []);
  clock += 60_000;
  store.recordOpen(m.pixelToken, 'direct', false, { ua: firefox, country: 'DE' });
  clock += 36_000;
  const d = await details(m.id);
  assert.deepEqual(d.hot.map((s) => [s.type, s.country]), [['forward', 'DE']]);
  assert.deepEqual(d.events.map((e) => e.country), ['IN', null, null, 'DE']);
  assert.ok(d.events.every((e) => !('device' in e)), 'device codes stay on the server');
  const { alerts } = await (await call('GET', '/api/alerts')).json();
  assert.deepEqual(alerts.map((a) => a.sign).filter(Boolean), ['forward']);
  await call('PATCH', `/api/messages/${m.id}`, { replied: true });
  const after = (await (await call('GET', '/api/alerts')).json()).alerts;
  assert.ok(after.every((a) => a.type !== 'hot'), 'a reply ends hot-lead alerts');

  // Only a short per-email code is saved, never the user agent itself.
  const saved = JSON.stringify(store.mailbox('owner').get(m.id)) + JSON.stringify(await details(m.id));
  assert.ok(!saved.includes('Firefox') && !saved.includes('Chrome'));
});

test('a browser or phone update is not a new device, and older device codes never add to newer ones', async () => {
  const m = await send();
  const read = (ua) => { clock += 60_000; store.recordOpen(m.pixelToken, 'direct', false, { ua, country: 'IN' }); };
  const chrome = (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;
  const iphone = (os, v) => `Mozilla/5.0 (iPhone; CPU iPhone OS ${os} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${v} Mobile/15E148 Safari/604.1`;
  const outlook = (v) => `Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook ${v}; Pro)`;
  const firefox = (v) => `Mozilla/5.0 (X11; Linux x86_64; rv:${v}) Gecko/20100101 Firefox/${v}`;
  for (const v of ['140.0.0.0', '141.0.0.0', '142.0.7444.60']) read(chrome(v));
  read(iphone('18_1', '18.1'));
  read(iphone('26_0_1', '26.0'));
  assert.deepEqual((await details(m.id)).hot.filter((s) => s.type === 'forward'), [], 'updates');
  read(firefox('140.0'));
  assert.equal((await details(m.id)).hot.filter((s) => s.type === 'forward').length, 1, 'a third kind of browser still counts');

  const codes = (uas) => new Set(uas.map(deviceName)).size;
  assert.equal(codes([outlook('16.0.17628'), outlook('16.0.18000')]), 1);
  assert.equal(codes([firefox('140.0'), firefox('141.0')]), 1);
  const android = (model, os) => `Mozilla/5.0 (Linux; Android ${os}; ${model} Build/UP1A.${os}) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36`;
  assert.equal(codes([android('Pixel 8', 15), android('Pixel 8', 16)]), 1);
  assert.equal(codes([android('Pixel 8', 15), android('Pixel 9', 15), android('SM-G991B', 15), android('SM-S921B', 15)]), 4, 'phone models still differ');

  // Emails opened before this change have codes of the old kind.
  const at = 1_000_000;
  const open = (id, device) => ({ id, kind: 'open', signal: 'likely', at: at + id * 60_000, device });
  const forwards = (devices) => hotSigns(devices.map((d, i) => open(i + 1, d)), at).filter((s) => s.type === 'forward').length;
  assert.equal(forwards(['laptop', 'phone', 'v2-laptop', 'v2-phone']), 0);
  assert.equal(forwards(['laptop', 'v2-laptop', 'v2-phone', 'v2-other']), 1);
});

test("your own views stay limited, without counting later ones as the recipient's", () => {
  const db = openDatabase(':memory:');
  const saved = createStore(db, OWNER, () => clock);
  const box = saved.mailbox('owner');
  const m = box.create({ recipients: ['sam@example.com'], subject: 'Hello', links: [], reminderDays: 0 });
  box.markSent(m.id, clock);
  const count = () => db.prepare('SELECT count(*) AS n FROM self_views').get().n;
  clock += 60_000;
  saved.recordOpen(m.pixelToken, 'gmail-proxy', false);
  clock += 5000;
  box.selfView({ pixelToken: m.pixelToken });
  assert.equal(box.get(m.id).opens, 0);
  for (let i = 0; i < 1200; i++) { clock += 40_000; box.selfView({ pixelToken: m.pixelToken }); }
  assert.ok(count() <= 500, `${count()} views saved`);
  assert.equal(box.get(m.id).opens, 0, 'the view that explains an open is kept');
  clock += 40_000;
  saved.recordOpen(m.pixelToken, 'gmail-proxy', false);
  clock += 5000;
  box.selfView({ pixelToken: m.pixelToken });
  assert.equal(box.get(m.id).opens, 0, 'later own views still work');
  saved.close();
});

test('the site and extension can be built from the server settings alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sentlight-'));
  try {
    const brand = { ...DEFAULT_BRAND, name: 'Acme Mail' };
    buildSite({ url: 'https://track.acme.example', oldUrls: ['https://old.acme.example'] }, brand, dir);
    assert.match(readFileSync(join(dir, 'public', 'index.html'), 'utf8'), /Acme Mail/);
    assert.match(readFileSync(join(dir, 'extension', 'background.js'), 'utf8'), /SERVER = 'https:\/\/track\.acme\.example'/);
    assert.equal(JSON.parse(readFileSync(join(dir, 'public', 'extension.json'), 'utf8')).version, loadRelease().version);
    assert.ok(readdirSync(join(dir, 'public')).includes('sentlight-extension.zip'));
    // Without a public address there's nothing an extension could connect to.
    buildSite(null, brand, dir);
    assert.ok(!readdirSync(join(dir, 'public')).includes('sentlight-extension.zip'));
    assert.deepEqual(readdirSync(dir), ['public']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('the default for new emails is chosen when sending, and clicks only alert once', async () => {
  const made = await (await call('POST', '/api/messages', {
    recipient: 'sam@example.com', subject: 'Hi', links: ['https://example.org/'], everyOpen: true,
  })).json();
  await call('POST', `/api/messages/${made.id}/sent`, { sentAt: clock });
  for (let i = 0; i < 2; i++) {
    clock += 600_000;
    await visit(made.pixelUrl, GMAIL);
    await visit(made.links[0]);
  }
  clock += 36_000;
  const { alerts } = await (await call('GET', '/api/alerts')).json();
  assert.deepEqual(alerts.map((a) => a.type), ['open', 'open', 'click']);
});

test('detected replies stop reminders, and never override what someone chose', async () => {
  const detect = async (m) => (await call('POST', `/api/messages/${m.id}/reply-detected`, {})).status;
  const unsent = await prepare();
  assert.equal(await detect(unsent), 404);
  const m = await send();
  clock += 4 * DAY;
  assert.equal((await details(m.id)).isDue, true);
  assert.equal(await detect(m), 200);
  let d = await details(m.id);
  assert.deepEqual([d.status, d.replyDetected, d.repliedAt, d.dueAt], ['replied', true, clock, null]);
  clock += 1000;
  await detect(m);
  assert.equal((await details(m.id)).repliedAt, clock - 1000, 'only the first one counts');

  // They say there wasn't a reply, so it isn't marked again.
  await call('PATCH', `/api/messages/${m.id}`, { replied: false });
  assert.equal(await detect(m), 200);
  d = await details(m.id);
  assert.deepEqual([d.repliedAt, d.replyDetected, d.isDue], [null, false, true]);
  await call('PATCH', `/api/messages/${m.id}`, { replied: true });
  assert.equal((await details(m.id)).replyDetected, false, 'marked by hand');
});

test('saved results always match freshly worked out ones', async () => {
  const db = openDatabase(':memory:');
  const saved = createStore(db, OWNER, () => clock);
  const box = saved.mailbox('owner');
  const m = box.create({ recipient: 'sam@example.com', subject: 'Hi', links: ['https://example.org/1', 'https://example.org/2'], reminderDays: 1 });
  const check = (step) => {
    const first = box.get(m.id);
    assert.ok(db.prepare('SELECT results FROM messages WHERE id = ?').get(m.id).results, step);
    assert.deepEqual(box.get(m.id), first, `${step}: read from the saved copy`);
    db.exec('UPDATE messages SET results = NULL');
    assert.deepEqual(box.get(m.id), first, `${step}: worked out again`);
    return first;
  };
  // Before each change, the saved copy is in place, so a missed update would show up here.
  saved.recordOpen(m.pixelToken, 'direct', false);
  assert.equal(check('before sending').events[0].signal, 'ignored');
  box.markSent(m.id, clock);
  clock += 60_000;
  assert.equal(check('sent').events.length, 1);
  saved.recordOpen(m.pixelToken, 'gmail-proxy', false);
  assert.equal(check('opened').opens, 1);
  clock += 10_000;
  box.selfView({ pixelToken: m.pixelToken });
  assert.equal(check('own view').opens, 0);
  clock += 120_000;
  saved.recordOpen(m.pixelToken, 'gmail-proxy', false);
  assert.equal(check('opened again').opens, 1);
  const { id: teammate } = saved.users.create({ name: 'T', email: 't@team.example', role: 'member', passwordHash: 'x' });
  saved.mailbox(teammate).selfView({ pixelToken: m.pixelToken });
  assert.equal(check("teammate's view").opens, 0);
  clock += 120_000;
  saved.recordClick(m.links[0].token, 'direct');
  assert.equal(check('first click').clicks, 1);
  saved.recordClick(m.links[1].token, 'direct');
  assert.equal(check('burst of clicks').clicks, 0);
  box.update(m.id, { replied: true });
  assert.equal(check('replied').status, 'replied');
  box.update(m.id, { replied: false });
  assert.equal(box.get(m.id).isDue, false);
  clock += DAY;
  assert.equal(box.get(m.id).isDue, true, 'reminders are never saved with the results');

  db.exec(`UPDATE messages SET results = '{"version":0,"events":[]}'`);
  assert.ok(box.get(m.id).events.length, 'results from older rules are worked out again');
  saved.close();
});

test('lists load in pages without gaps, and include older emails with new activity', async () => {
  const box = store.mailbox('owner');
  const made = [];
  for (let i = 0; i < 1105; i++) {
    if (i % 3) clock += 60_000; // Some share a send time.
    made.push(box.create({ recipient: 'sam@example.com', subject: `${i}`, links: [], reminderDays: 0 }));
    box.markSent(made[i].id, clock);
  }
  const get = async (query = '') => (await call('GET', `/api/messages${query}`)).json();
  const first = await get();
  assert.equal(first.messages.length, 300);
  assert.ok(first.next && !('status' in first), 'extensions only get emails');

  // An older email comes back when it's opened, but doesn't change where older emails start.
  await visit(`${BASE}/o/${made[0].pixelToken}.gif`, GMAIL);
  const updated = await get();
  assert.deepEqual([updated.messages.length, updated.messages.at(-1).id, updated.next], [301, made[0].id, first.next]);

  const ids = first.messages.map((m) => m.id);
  let { next } = first;
  let pages = 1;
  while (next) {
    const page = await get(`?before=${next}`);
    ids.push(...page.messages.map((m) => m.id));
    next = page.next;
    pages += 1;
  }
  assert.equal(pages, 4);
  assert.equal(ids.length, 1105);
  assert.deepEqual(new Set(ids), new Set(made.map((m) => m.id)));
  for (const before of ['', 'x', '1.short', `1.${'a'.repeat(22)}'`]) {
    assert.equal((await call('GET', `/api/messages?before=${encodeURIComponent(before)}`)).status, 400);
  }
});

test('the website gets its account details with its emails', async () => {
  const headers = { Cookie: `__Host-sentlight=${store.sessions.create('owner', 'web').token}` };
  const get = async (query = '') => (await call('GET', `/api/messages${query}`, null, headers)).json();
  const first = await get();
  assert.equal(first.status.user.id, 'owner');
  assert.deepEqual(first.status, await (await call('GET', '/api/status', null, headers)).json());
  const again = await get(`?since=${first.version}`);
  assert.deepEqual([again.unchanged, again.status], [true, first.status]);
});

test('other sites cannot load or frame private data, but emails can load tracking images', async () => {
  const m = await send(['https://example.org/']);
  const api = await call('GET', '/api/messages');
  assert.equal(api.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(api.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(api.headers.get('access-control-allow-origin'), null);
  assert.equal((await visit(m.pixelUrl, GMAIL)).headers.get('cross-origin-resource-policy'), 'cross-origin');
  const click = await visit(m.links[0]);
  assert.deepEqual([click.status, click.headers.get('referrer-policy')], [302, 'no-referrer']);
});

test('both versions of the website use the same security rules', async () => {
  await stop();
  await start({ files: dashboardFiles() });
  const page = await fetch(`${origin}/`);
  const rules = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8').split('\n').slice(1).filter(Boolean);
  for (const rule of rules) {
    const [, name, value] = /^ {2}([\w-]+): (.+)$/.exec(rule);
    assert.equal(page.headers.get(name), value, name);
  }
  assert.match(page.headers.get('content-security-policy'), /require-trusted-types-for 'script'/);
});

test('the browser tab icon matches the extension, and only images from this site are allowed', async () => {
  await stop();
  const files = dashboardFiles();
  await start({ files });
  const page = await fetch(`${origin}/`);
  assert.match(page.headers.get('content-security-policy'), /; img-src 'self';/);
  const html = await page.text();
  const icons = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon)"[^>]* href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(icons, ['/favicon.png', '/icon-128.png', '/icon-128.png']);
  for (const [path, size] of [['/favicon.png', 48], ['/icon-128.png', 128]]) {
    const res = await fetch(origin + path);
    assert.deepEqual([res.status, res.headers.get('content-type')], [200, 'image/png']);
    const image = Buffer.from(await res.arrayBuffer());
    assert.ok(image.equals(readFileSync(new URL(`../../extension/icons/${size}.png`, import.meta.url))), path);
  }
});

test('npm run build packs a working extension download for your server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sentlight-build-'));
  try {
    const out = join(dir, 'extension');
    const release = loadRelease();
    const manifest = JSON.parse(readFileSync(new URL('../../extension/manifest.json', import.meta.url)));
    assert.equal(release.version, manifest.version, 'update release.json');
    buildExtension({ url: 'https://track.sentlight.example', oldUrls: [] }, { ...DEFAULT_BRAND, name: 'Acme Mail' }, out);
    const built = JSON.parse(readFileSync(join(out, 'manifest.json')));
    assert.deepEqual(built.host_permissions, ['https://track.sentlight.example/*']);
    assert.equal(built.name, 'Acme Mail for Gmail');
    assert.match(built.description, /Built on Sentlight by Luvai/);
    assert.match(readFileSync(join(out, 'background.js'), 'utf8'), /^const SERVER = 'https:\/\/track\.sentlight\.example';/m);
    assert.match(readFileSync(join(out, 'background.js'), 'utf8'), /'X-Sentlight-Version'/, 'code names stay the same');

    const path = join(dir, 'download.zip');
    writeFileSync(path, zip(out, 'Acme Mail Extension'));
    const names = readdirSync(out, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name).slice(out.length + 1)).sort();
    const packed = execFileSync('unzip', ['-Z1', path], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(packed.map((n) => n.replace('Acme Mail Extension/', '')).sort(), names);
    for (const name of names) {
      const saved = execFileSync('unzip', ['-p', path, `Acme Mail Extension/${name}`]);
      assert.ok(saved.equals(readFileSync(join(out, name))), `${name} was packed correctly`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every private route needs a valid key', async () => {
  for (const [method, path] of [['GET', '/api/status'], ['GET', '/api/messages'], ['GET', '/api/alerts'],
    ['POST', '/api/messages'], ['POST', '/api/restore'], ['POST', '/api/self-view'],
    ['GET', '/api/users'], ['POST', '/api/users'], ['POST', '/api/me/password']]) {
    assert.equal((await call(method, path, method === 'POST' ? {} : null, {})).status, 401, path);
    assert.equal((await call(method, path, method === 'POST' ? {} : null, { Authorization: 'Bearer wrong' })).status, 401, path);
  }
});

test('dashboard sessions are protected, expire, and cannot be forged', async () => {
  assert.equal((await call('POST', '/api/login', { ...OWNER, password: 'wrong' }, {})).status, 401);
  const login = await call('POST', '/api/login', OWNER, {});
  assert.equal(login.status, 200);
  const header = login.headers.get('set-cookie');
  for (const flag of ['HttpOnly', 'SameSite=Strict', 'Secure']) assert.ok(header.includes(flag), flag);
  const Cookie = header.split(';')[0];
  assert.ok(!Cookie.includes(OWNER.password));
  assert.equal((await call('GET', '/api/messages', null, { Cookie })).status, 200);

  const m = await send();
  assert.equal((await call('DELETE', `/api/messages/${m.id}`, null, { Cookie })).status, 403);
  assert.equal((await call('DELETE', `/api/messages/${m.id}`, null, { Cookie, 'X-Sentlight': '1' })).status, 200);

  const forged = Cookie.slice(0, -2) + (Cookie.endsWith('AA') ? 'BB' : 'AA');
  assert.equal((await call('GET', '/api/messages', null, { Cookie: forged })).status, 401);
  clock += 31 * DAY;
  assert.equal((await call('GET', '/api/messages', null, { Cookie })).status, 401);
});

test('rejects unsafe links, bad recipients and oversized input', async () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'https://a:b@example.org/', 'nope', 5]) {
    const res = await call('POST', '/api/messages', { recipient: 'a@b.co', subject: '', links: [url] });
    assert.equal(res.status, 400, String(url));
  }
  for (const recipient of ['a@b.co, c@d.co', 'nobody', '', null]) {
    assert.equal((await call('POST', '/api/messages', { recipient, subject: '', links: [] })).status, 400);
  }
  assert.equal((await call('POST', '/api/restore', { pad: 'x'.repeat(300_000) })).status, 413);
});

test('is not an open redirect, and unknown pixels reveal nothing', async () => {
  const unknown = 'A'.repeat(22);
  assert.equal((await visit(`${BASE}/c/${unknown}?url=https://evil.example`)).status, 404);
  assert.equal((await visit(`${BASE}/c/https://evil.example`)).status, 404);
  assert.equal((await visit(`${BASE}/o/${unknown}.gif`)).status, 200);
  assert.equal((await visit(`${BASE}/../src/config.js`)).status, 404);
});

test('stores at most 500 events per email', async () => {
  const m = await send();
  clock += 60_000;
  for (let i = 0; i < 510; i++) store.recordOpen(m.pixelToken, 'direct', false);
  assert.equal((await details(m.id)).events.length, 500);
});

test('tracking is refused until the address is public HTTPS', async () => {
  await stop();
  await start({ trackingReady: false, baseUrl: 'http://localhost:8787' });
  const res = await call('POST', '/api/messages', { recipient: 'a@b.co', subject: '', links: [] });
  assert.equal(res.status, 409);

  for (const url of ['http://example.com', 'https://localhost', 'https://127.0.0.1', 'https://192.168.1.2',
    'https://10.0.0.1', 'https://172.20.0.1', 'https://[::1]', 'https://mac.local']) {
    assert.equal(isPublicHttps(url), false, url);
  }
  assert.equal(isPublicHttps('https://track.example.com'), true);
});

test('shares every address, and new emails only use the main one', async () => {
  await stop();
  await start({ otherUrls: ['https://old.example.com'] });
  const expected = [BASE, 'https://old.example.com'];
  const status = await (await call('GET', '/api/status')).json();
  assert.deepEqual([status.baseUrl, status.baseUrls], [BASE, expected]);
  const m = await prepare(['https://example.org/']);
  assert.deepEqual(m.baseUrls, expected);
  assert.ok(m.pixelUrl.startsWith(`${BASE}/o/`) && m.links[0].startsWith(`${BASE}/c/`));
});

test('reads other addresses safely', () => {
  assert.deepEqual(parseOtherUrls(undefined, BASE), []);
  assert.deepEqual(parseOtherUrls(` https://old.example.com/, ${BASE},https://old.example.com `, BASE), ['https://old.example.com']);
  for (const value of ['nope', 'javascript:alert(1)', 'https://a.example/path', 'https://user@a.example']) {
    assert.throws(() => parseOtherUrls(value, BASE), undefined, value);
  }
});
