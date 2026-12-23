const DEFAULTS = {
  trackByDefault: true,
  trackLinks: true,
  trackVisibleUrls: false,
  addNotice: true,
  notifications: true,
  hotAlerts: true,
  everyOpen: false,
  reminderDays: 3,
};
const SERVER = 'https://track.example.com'; // Set by npm run build from sentlight.config.json
const OLD_SERVERS = []; // Earlier addresses, from oldUrls in sentlight.config.json

/**
 * Sign-ins at the old address still work at the new one, so move everything that mentions it.
 * Without this, those extensions can't connect, and never hear about updates.
 */
async function moveOldSignIn() {
  const s = await chrome.storage.local.get(['serverUrl', 'account', 'outbox', 'seen']);
  if (!OLD_SERVERS.includes(s.serverUrl)) return;
  const move = (account) => (account?.startsWith(`${s.serverUrl}#`) ? SERVER + account.slice(s.serverUrl.length) : account);
  await chrome.storage.local.set({
    serverUrl: SERVER, baseUrl: SERVER, baseUrls: [SERVER, ...OLD_SERVERS], addressesAt: 0, releaseAt: 0,
    ...(s.account ? { account: move(s.account) } : {}),
    ...(s.outbox ? { outbox: s.outbox.map((item) => ({ ...item, account: move(item.account) })) } : {}),
    ...(s.seen ? { seen: { ...s.seen, account: move(s.seen.account) } } : {}),
  });
}
const moved = moveOldSignIn().catch(() => {}); // If this fails, it runs again when the background script restarts.
const load = async (keys) => {
  await moved;
  return chrome.storage.local.get(keys);
};
const save = (values) => chrome.storage.local.set(values);

// Gmail's page and the content script never get direct access to the sign-in token.
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

/** `account` combines the server and account ID, so it's unique across servers. */
const connection = () => load(['serverUrl', 'token', 'account']);
const isCurrent = async (conn) => {
  const now = await connection();
  return Boolean(now.token) && now.account === conn.account && now.token === conn.token;
};

/** Chrome lets people turn off an extension's access to a site. Requests would then fail with a confusing CORS error. */
async function hasAccess(serverUrl) {
  const { protocol, hostname } = new URL(serverUrl);
  return chrome.permissions.contains({ origins: [`${protocol}//${hostname}/*`] });
}

// ---------- Connection problems ----------

const OFFLINE_AFTER = 60_000; // Ignores short interruptions.
let health = null; // { signIn, offlineSince }, also saved in case Chrome pauses this script
async function loadHealth() {
  health ??= (await chrome.storage.session.get('health')).health ?? {};
  return health;
}
async function setHealth(next) {
  const current = await loadHealth();
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  health = next;
  await chrome.storage.session.set({ health });
  await showBadge();
}

/** Late answers for an earlier sign-in say nothing about the current one. */
async function recordResult(conn, result) {
  if (!await isCurrent(conn)) return;
  const { offlineSince } = await loadHealth();
  if (result === 'ok') await setHealth({});
  else if (result === 'signin') await setHealth({ signIn: true });
  else await setHealth({ ...(await loadHealth()), offlineSince: offlineSince ?? Date.now() });
}

/** Why Sentlight can't track emails: 'access', 'signin' or 'offline'. It's null if it can, or isn't set up. */
async function findProblem() {
  const { serverUrl, token } = await load(['serverUrl', 'token']);
  if (!serverUrl || !token) return null;
  if (!await hasAccess(serverUrl)) return 'access';
  const { signIn, offlineSince } = await loadHealth();
  if (signIn) return 'signin';
  return offlineSince && Date.now() - offlineSince >= OFFLINE_AFTER ? 'offline' : null;
}

/** Work with several steps passes `conn`, so an account switch can't change accounts partway through. */
async function api(method, path, body, conn) {
  conn ??= await connection();
  const { serverUrl, token } = conn;
  if (!serverUrl || !token) throw new Error('Sentlight is not set up yet.');
  if (!await hasAccess(serverUrl)) {
    throw new Error(`Chrome isn't letting Sentlight connect to ${new URL(serverUrl).hostname}. Open Sentlight's settings and choose Allow access.`);
  }
  let res;
  try {
    res = await fetch(serverUrl + path, {
      method,
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, 'X-Sentlight-Version': chrome.runtime.getManifest().version, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    await recordResult(conn, 'offline');
    throw new Error("Can't reach your tracking server.");
  }
  const reply = await res.json().catch(() => null);
  const data = reply ?? {};
  // Sentlight's own errors are JSON with a message. Anything else, such as a Cloudflare error page,
  // means the request didn't reach Sentlight.
  if (res.status === 401 && data.error) await recordResult(conn, 'signin');
  else await recordResult(conn, (res.ok ? reply : data.error) ? 'ok' : 'offline');
  if (res.status === 401 && data.error) {
    throw Object.assign(new Error('Your Sentlight sign-in has ended. Open the extension settings and sign in again.'), { status: 401 });
  }
  if (!res.ok) throw Object.assign(new Error(data.error || 'The tracking server returned an error.'), { status: res.status, code: data.code });
  return data;
}

// Sent reports are saved and retried, so a brief outage can't lose one.
let queue = Promise.resolve();
function exclusive(task) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

const flushOutbox = () => exclusive(async () => {
  const conn = await connection();
  const { outbox = [] } = await load('outbox');
  const remaining = [];
  for (const item of outbox) {
    if (item.account !== conn.account) {
      remaining.push(item); // Wait until this account is connected again.
      continue;
    }
    try {
      await api('POST', `/api/messages/${item.id}/sent`, { sentAt: item.sentAt }, conn);
    } catch (err) {
      if (err.status !== 404) remaining.push(item); // 404 means the send was undone.
    }
  }
  if (outbox.length) await save({ outbox: remaining });
});

const ALERT_TITLES = { open: 'Likely opened', click: 'Link clicked', reminder: 'Time to follow up' };

const alertTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

const notify = (key, options) => chrome.notifications.create(key, {
  type: 'basic', iconUrl: chrome.runtime.getURL('icons/128.png'), ...options,
});

const countryName = (code) => {
  try { return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) ?? code; } catch { return code; }
};
const weeks = (days) => (days >= 14 ? `${Math.floor(days / 7)} weeks` : `${days} days`);

/** Hot leads say why they matter. Each is a pattern in likely activity, so it's a hint, never proof. */
function hotTitle(alert) {
  if (alert.sign === 'repeat') return `Hot lead: opened ${alert.reads} separate times`;
  if (alert.sign === 'forward') return 'Hot lead: may have been forwarded';
  return alert.first ? `Hot lead: first opened ${weeks(alert.quietDays)} after sending` : `Hot lead: opened again after ${weeks(alert.quietDays)}`;
}
const hotDetail = (alert) => (alert.sign === 'forward'
  ? (alert.country ? `Opened in ${countryName(alert.country)} for the first time` : 'Opened on more devices than usual')
  : '');

function describeAlert(alert) {
  // Never name one person for a group email, because it isn't known who opened it.
  const to = alert.recipients?.length > 1 ? `Group email to ${alert.recipients.length} people` : `To ${alert.recipient}`;
  if (alert.type === 'hot') {
    const details = [hotDetail(alert), alert.at ? alertTime.format(alert.at) : ''].filter(Boolean).join(', ');
    return { title: hotTitle(alert), message: `${alert.subject || '(no subject)'}\n${to}`, contextMessage: details, priority: 2 };
  }
  const again = alert.type === 'open' && alert.count > 1;
  const details = [
    again ? `${alert.count} likely opens` : '',
    alert.at ? alertTime.format(alert.at) : '',
  ].filter(Boolean).join(', ');
  return {
    title: again ? 'Likely opened again' : ALERT_TITLES[alert.type],
    message: `${alert.subject || '(no subject)'}\n${to}`,
    ...(details ? { contextMessage: details } : {}),
  };
}

const checkAlerts = () => exclusive(async () => {
  const conn = await connection();
  const before = (await load('seen')).seen;
  const since = before?.account === conn.account && before.version ? `?since=${before.version}` : '';
  const { unchanged, version, alerts } = await api('GET', `/api/alerts${since}`, null, conn);
  if (unchanged) return;
  const { seen, settings, account } = await load(['seen', 'settings', 'account']);
  if (account !== conn.account || !await isCurrent(conn)) return; // The account changed, or someone signed out.
  const { notifications: enabled, hotAlerts } = { ...DEFAULTS, ...settings };
  // An account's first check only records what already happened, to avoid a flood of old alerts.
  if (seen?.account === account && enabled) {
    const known = new Set(seen.keys);
    const fresh = [];
    for (const alert of alerts) {
      if (known.has(alert.key)) continue;
      if (alert.type !== 'hot' || hotAlerts) fresh.push(alert);
      // With hot leads turned off, show the plain alert each one replaced. Two signs can share one open.
      else if (alert.plain && !known.has(alert.plain.key)) {
        known.add(alert.plain.key);
        fresh.push({ ...alert, ...alert.plain });
      }
    }
    // With many at once, such as when Chrome starts, sum up the rest so none are missed.
    const shown = fresh.length > 5 ? fresh.slice(0, 4) : fresh;
    for (const alert of shown) await notify(alert.key, describeAlert(alert));
    if (fresh.length > shown.length) {
      await notify(`more:${Date.now()}`, {
        title: `${fresh.length - shown.length} more email alerts`, message: 'Open Sentlight to see them all',
      });
    }
  }
  await save({ seen: { account, version, keys: alerts.flatMap((a) => (a.plain ? [a.key, a.plain.key] : [a.key])) } });
});

const ADDRESS_CHECK = 60 * 60_000;

/** Saves the server's addresses, main one first, unless the account changed during the request. */
async function saveAddresses(baseUrls, account) {
  const valid = Array.isArray(baseUrls) && baseUrls.length > 0 && baseUrls.length <= 10 && baseUrls.every((value) => {
    try {
      const url = new URL(value);
      return url.origin === value && ['https:', 'http:'].includes(url.protocol);
    } catch {
      return false;
    }
  });
  if (!valid || (await load('account')).account !== account) return;
  await save({ baseUrls, baseUrl: baseUrls[0], addressesAt: Date.now() });
}

async function checkAddresses() {
  const { addressesAt = 0 } = await load('addressesAt');
  if (Date.now() - addressesAt < ADDRESS_CHECK) return;
  const conn = await connection();
  if (!conn.token) return;
  const { baseUrls } = await api('GET', '/api/status', null, conn);
  await saveAddresses(baseUrls, conn.account);
}

// ---------- Updates ----------

const HOUR = 60 * 60_000;
const REMIND_EVERY = 3 * 24 * HOUR;
const isVersion = (value) => typeof value === 'string' && /^\d{1,4}(\.\d{1,4}){1,3}$/.test(value);

function isOlder(version, latest) {
  const [a, b] = [version, latest].map((v) => v.split('.').map(Number));
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

/** The newer version that's ready, or null. It's compared each time, so updating clears every reminder. */
async function readyUpdate() {
  const { release } = await load('release');
  const current = chrome.runtime.getManifest().version;
  if (!release || !isOlder(current, release.version)) return null;
  const { version, notes, importantVersion } = release;
  // Covers important fixes in any version they skipped, not just the latest one.
  return { version, notes, important: isOlder(current, importantVersion) };
}

async function showBadge() {
  const update = await readyUpdate();
  // A lost connection often fixes itself, so it's only shown in Gmail.
  const blocked = ['access', 'signin'].includes(await findProblem());
  await chrome.action.setBadgeBackgroundColor({ color: '#c8402a' });
  await chrome.action.setBadgeText({ text: blocked ? '!' : update ? '1' : '' });
  await chrome.action.setTitle({
    title: blocked ? 'Sentlight is not connected. Select to reconnect' : update ? `Update Sentlight to ${update.version}` : 'Open Sentlight',
  });
  return update;
}

/** Only the version, notes and important version are used, and they're only ever shown as text. */
async function fetchRelease() {
  const { releaseAt = 0, serverUrl } = await load(['releaseAt', 'serverUrl']);
  if (!serverUrl || Math.abs(Date.now() - releaseAt) < HOUR || !await hasAccess(serverUrl)) return;
  const res = await fetch(`${serverUrl}/extension.json`, {
    credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error('No release details');
  const { version, notes, importantVersion } = await res.json();
  if (!isVersion(version) || !isVersion(importantVersion) || typeof notes !== 'string') throw new Error('Invalid release details');
  await save({ release: { version, notes: notes.slice(0, 160), importantVersion }, releaseAt: Date.now() });
}

let checkingUpdate = false; // Stops overlapping checks from showing a notification twice.
async function checkUpdate() {
  if (checkingUpdate) return;
  checkingUpdate = true;
  try {
    await fetchRelease().catch(() => {}); // Try again in a minute. Reminders still work without it.
    const update = await showBadge();
    const { settings, updateNotified: last } = await load(['settings', 'updateNotified']);
    if (!update || !{ ...DEFAULTS, ...settings }.notifications) return;
    if (last?.version === update.version && Date.now() - last.at < REMIND_EVERY) return;
    await save({ updateNotified: { version: update.version, at: Date.now() } });
    await clearUpdateNotifications(); // Chrome may not show a notification again if it replaces an old one.
    await notify(`update:${update.version}`, {
      title: update.important ? 'Important Sentlight update' : 'Sentlight update ready',
      message: update.notes,
      contextMessage: 'Select to see how to update. It takes about a minute',
    });
  } finally {
    checkingUpdate = false;
  }
}

async function clearUpdateNotifications() {
  for (const key of Object.keys(await chrome.notifications.getAll())) {
    if (key.startsWith('update:')) await chrome.notifications.clear(key);
  }
}

/** Hides the Gmail banner for a while. A newer version shows it again straight away. */
async function hideBanner(time) {
  const update = await readyUpdate();
  if (update) await save({ bannerHidden: { version: update.version, until: Date.now() + time } });
}

async function openUpdateSteps() {
  const { serverUrl, baseUrl } = await load(['serverUrl', 'baseUrl']);
  if (!serverUrl) return chrome.runtime.openOptionsPage();
  await hideBanner(HOUR); // Time to follow the steps
  await chrome.tabs.create({ url: `${baseUrl ?? serverUrl}/#update` });
}

async function tick() {
  await flushOutbox().catch(() => {});
  await checkAlerts().catch(() => {});
  await checkAddresses().catch(() => {});
  await checkUpdate().catch(() => {});
}

// Session storage keeps this while the background script sleeps. It's cleared when Chrome closes.
let cache = null;
let stale = false;

async function clearCache() {
  cache = null;
  await chrome.storage.session.remove('cache');
}

// Signing out removes email details from this browser, including any notifications still showing.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !(changes.token || changes.serverUrl)) return;
  await setHealth({}); // The new sign-in or address hasn't been tried yet.
  await showBadge();
  if (!changes.token) return;
  await clearCache();
  if (changes.token.newValue) return;
  for (const key of Object.keys(await chrome.notifications.getAll())) chrome.notifications.clear(key);
});

/** Keeps only what Gmail's check marks and hover card need. */
function forGmail({ id, recipient, recipients = [recipient], subject, status, sentAt, repliedAt, replyDetected, pixelToken, events }) {
  const counted = events.filter((e) => ['likely', 'possible'].includes(e.signal));
  const count = (kind, signal) => counted.filter((e) => e.kind === kind && e.signal === signal).length;
  return {
    id, recipients, subject, status, sentAt, repliedAt, replyDetected, pixelToken,
    opens: count('open', 'likely'),
    possibleOpens: count('open', 'possible'),
    clicks: count('click', 'likely'),
    activity: counted.length,
    recent: counted.slice(-5).reverse().map(({ kind, signal, at }) => ({ kind, signal, at })),
  };
}

/** Same as the server: entries are full addresses, or domains such as @example.com, which cover their subdomains. */
function matchesNeverTrack(email, entries) {
  const domain = email.slice(email.lastIndexOf('@') + 1);
  return entries.some((entry) => (entry.startsWith('@')
    ? domain === entry.slice(1) || domain.endsWith(`.${entry.slice(1)}`) : email === entry));
}

const handlers = {
  async getState() {
    const s = await load(['serverUrl', 'baseUrl', 'baseUrls', 'token', 'account', 'settings', 'bannerHidden']);
    const update = await readyUpdate();
    const hidden = update && s.bannerHidden?.version === update.version && Date.now() < s.bannerHidden.until;
    return {
      configured: Boolean(s.serverUrl && s.token && s.account),
      account: s.account ?? null,
      // Versions before 0.5 only saved one address.
      baseUrls: s.baseUrls ?? (s.baseUrl ? [s.baseUrl] : []),
      settings: { ...DEFAULTS, ...s.settings },
      update: hidden ? null : update,
      problem: await findProblem(),
    };
  },
  /**
   * Compares addresses here, so they aren't sent to the server if the email won't be tracked.
   * The list is always up to date, because someone may have just opted out.
   */
  async checkNeverTrack({ recipients }) {
    let lists;
    try {
      lists = await api('GET', '/api/never-track');
    } catch (err) {
      if (err.status === 404) return false; // A server without these lists
      throw err;
    }
    return recipients.some((email) => matchesNeverTrack(email, [...lists.own, ...lists.team]));
  },
  async replyDetected({ id }) {
    await api('POST', `/api/messages/${id}/reply-detected`, {});
    stale = true;
  },
  async prepare({ recipients, subject, links }) {
    const conn = await connection();
    const { settings } = await handlers.getState();
    const prepared = await api('POST', '/api/messages',
      {
        // An older server only knows `recipient`. Leaving it out for a group makes that server refuse the email
        // instead of recording it under one person.
        ...(recipients.length === 1 ? { recipient: recipients[0] } : { recipients }),
        subject, links, reminderDays: settings.reminderDays, everyOpen: settings.everyOpen,
      }, conn).catch((err) => {
        // It was added to a list after the check above.
        if (err.code === 'never-track') return { neverTrack: true };
        throw err;
      });
    if (prepared.neverTrack) return prepared;
    // Save any new address before it's added to the email.
    await saveAddresses(prepared.baseUrls, conn.account);
    return { ...prepared, account: conn.account };
  },
  async sent({ id, sentAt, account }) {
    await exclusive(async () => {
      const { outbox = [] } = await load('outbox');
      await save({ outbox: [...outbox, { id, sentAt, account }] });
    });
    stale = true;
    await flushOutbox();
  },
  restore: ({ linkTokens, discard }) => {
    stale = true;
    return api('POST', '/api/restore', { linkTokens, discard });
  },
  selfView: ({ pixelToken, linkToken }) => api('POST', '/api/self-view', { pixelToken, linkToken }),
  async list() {
    const conn = await connection();
    if (!conn.token) {
      await clearCache();
      return [];
    }
    cache ??= (await chrome.storage.session.get('cache')).cache ?? null;
    const same = cache?.account === conn.account;
    if (!same || stale || Date.now() - cache.at > 30_000) {
      const saved = cache;
      let data;
      try {
        data = await api('GET', `/api/messages${same ? `?since=${saved.version}` : ''}`, null, conn);
      } catch (err) {
        if (err.status !== 401) throw err;
        // Access was turned off. Keep the token, so Gmail still asks before sending an email without tracking.
        await clearCache();
        return [];
      }
      if (!await isCurrent(conn)) return [];
      cache = data.unchanged ? { ...saved, at: Date.now() } : {
        at: Date.now(),
        account: conn.account,
        version: data.version,
        messages: data.messages.map(forGmail),
      };
      stale = false;
      const { messages } = cache;
      await chrome.storage.session.set({ cache });
      // Someone may have signed out while this was being saved.
      if (!await isCurrent(conn)) {
        await clearCache();
        return [];
      }
      return messages;
    }
    return cache.messages;
  },
  async testNotification() {
    const level = await chrome.notifications.getPermissionLevel();
    if (level !== 'granted') throw new Error('Chrome is blocking notifications from Sentlight.');
    await notify('test', { title: 'Sentlight notifications work', message: "You'll see email alerts here" });
  },
  /** Chrome only asks for access, and people can only sign in, on the settings page. */
  async reconnect() {
    if (['access', 'signin'].includes(await findProblem())) return chrome.runtime.openOptionsPage();
    await api('GET', '/api/status');
    stale = true;
  },
  openUpdateSteps: () => openUpdateSteps(),
  hideUpdate: () => hideBanner(24 * HOUR),
  async openDashboard({ id }) {
    await openDashboard(id);
  },
};

async function openDashboard(id) {
  const { serverUrl, baseUrl, token } = await load(['serverUrl', 'baseUrl', 'token']);
  if (!serverUrl || !token) return chrome.runtime.openOptionsPage();
  const hash = /^[A-Za-z0-9_-]{22}$/.test(id ?? '') ? `#${id}` : '';
  await chrome.tabs.create({ url: `${baseUrl ?? serverUrl}/${hash}` });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // The script on the Sentlight website only reports the version, so it can't ask for anything.
  const allowed = ['https://mail.google.com', `chrome-extension://${chrome.runtime.id}`].includes(sender.origin);
  if (sender.id !== chrome.runtime.id || !allowed || !Object.hasOwn(handlers, message?.type)) return false;
  Promise.resolve()
    .then(() => handlers[message.type](message))
    .then((data) => reply({ ok: true, data }), (err) => reply({ ok: false, error: err.message }));
  return true;
});

// The badge is about the update, so selecting it shows the update steps.
chrome.action.onClicked.addListener(async () => {
  if (['access', 'signin'].includes(await findProblem())) return chrome.runtime.openOptionsPage();
  return await readyUpdate() ? openUpdateSteps() : openDashboard();
});
chrome.permissions.onRemoved.addListener(() => { showBadge(); });
chrome.permissions.onAdded.addListener(async () => {
  await setHealth({});
  await showBadge();
  stale = true;
  await tick(); // Connect now, not at the next check.
});
chrome.notifications.onClicked.addListener((key) => {
  chrome.notifications.clear(key);
  if (key.startsWith('update:')) return openUpdateSteps();
  openDashboard(key.split(':')[0]); // Opens the full list for test and summary notifications.
});

const schedule = () => chrome.alarms.create('tick', { periodInMinutes: 1 });
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  schedule();
  if (!await showBadge()) await clearUpdateNotifications();
  // Access keys from older versions no longer work, so remove any saved key and ask for a sign-in.
  const { key } = await load('key');
  if (key) await chrome.storage.local.remove('key');
  if (reason === 'install' || key) return chrome.runtime.openOptionsPage();
  // After an update, open settings if Chrome is blocking access, but only once for each version.
  const { version } = chrome.runtime.getManifest();
  const { accessShown } = await load('accessShown');
  if (accessShown === version || await findProblem() !== 'access') return;
  await save({ accessShown: version });
  await chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(schedule);
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === 'tick') tick(); });
