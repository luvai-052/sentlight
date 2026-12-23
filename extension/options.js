const $ = (id) => document.getElementById(id);
// Filled in for your team, so people only need their email and password.
const DEFAULT_SERVER = 'https://track.example.com'; // Set by npm run build
const CHECKS = ['trackByDefault', 'trackLinks', 'trackVisibleUrls', 'addNotice', 'notifications', 'hotAlerts', 'everyOpen'];
let saved = {};
// The saved sign-in no longer works. It's kept until someone signs in again or signs out, so Gmail keeps asking
// before it sends an email without tracking.
let ended = false;
const isSignedIn = () => Boolean(saved.token) && !ended;

function showAccount() {
  const connected = isSignedIn();
  $('signed-in').hidden = !saved.token;
  $('sign-in').hidden = connected;
  $('email').required = !connected;
  $('password').required = !connected;
  $('account').textContent = ended ? 'Your sign-in has ended' : saved.person ? `Signed in as ${saved.person}` : 'Signed in';
  $('server').textContent = saved.serverUrl ?? '';
  // New people only see what they need to sign in.
  $('settings').hidden = !connected;
  $('title').textContent = connected ? 'Gmail tracking settings' : ended ? 'Sign in again' : 'Sign in to Sentlight';
  $('account-title').hidden = !saved.token;
  $('save').textContent = connected ? 'Save settings' : 'Sign in';
}

/** The address in use, or the usual one if what's been typed isn't valid. */
function showWebsite() {
  let origin = DEFAULT_SERVER;
  try {
    const url = new URL($('serverUrl').value.trim());
    if (['https:', 'http:'].includes(url.protocol)) origin = url.origin;
  } catch { /* Use the usual address. */ }
  $('website').href = origin;
}
$('serverUrl').addEventListener('input', showWebsite);
// Browsers can't point to a problem in a closed section, so open it first.
$('serverUrl').addEventListener('invalid', () => { $('advanced').open = true; });

/** This setting is saved to the account, so it's the same in every browser. */
let ignoreTeam = null;
function showIgnoreTeam(value) {
  ignoreTeam = typeof value === 'boolean' ? value : null;
  $('ignoreTeam').checked = ignoreTeam ?? true;
  $('ignoreTeam').disabled = ignoreTeam === null;
}

async function load() {
  ended = false;
  saved = await chrome.storage.local.get(['serverUrl', 'token', 'person']);
  // After signing out, suggest the current address instead of an old one.
  $('serverUrl').value = saved.token ? saved.serverUrl : DEFAULT_SERVER;
  showWebsite();
  showAccount();
}

const originFor = (serverUrl) => {
  const { protocol, hostname } = new URL(serverUrl);
  return { origins: [`${protocol}//${hostname}/*`] };
};

async function showAccess() {
  $('access').hidden = !saved.token || await chrome.permissions.contains(originFor(saved.serverUrl));
}
$('allow-access').addEventListener('click', async () => {
  const allowed = await chrome.permissions.request(originFor(saved.serverUrl));
  await showAccess();
  if (!allowed || !$('access').hidden) {
    $('result').textContent = "Sentlight can't connect without access. If Chrome doesn't ask, open chrome://extensions, choose Details on Sentlight, then allow this site under Site access.";
  } else if (await checkSignIn()) {
    $('result').textContent = 'Connected. Refresh Gmail if it still says Not connected.';
  }
});

/** Shows what's wrong if it can't connect, and returns whether it did. */
async function checkSignIn() {
  if (!saved.token || !$('access').hidden) return false;
  try {
    showIgnoreTeam((await request(saved.serverUrl, '/api/status', { token: saved.token })).ignoreTeam);
    return true;
  } catch (err) {
    if (err.status === 401) {
      ended = true;
      showAccount();
      $('result').textContent = 'Your sign-in has ended. Sign in again.';
    } else {
      $('result').textContent = `${err.message} You're still signed in.`;
    }
    return false;
  }
}

async function init() {
  const { data } = await chrome.runtime.sendMessage({ type: 'getState' });
  for (const id of CHECKS) $(id).checked = data.settings[id];
  $('reminderDays').value = data.settings.reminderDays;
  await load();
  await showAccess();
  await checkSignIn();
}

async function request(origin, path, { method = 'GET', token, body } = {}) {
  let res;
  try {
    res = await fetch(origin + path, {
      method, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: {
        ...(token ? { Authorization: `Bearer ${token}`, 'X-Sentlight-Version': chrome.runtime.getManifest().version } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Can't reach that server. Check the address, then try again.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw Object.assign(new Error(data?.error || "That address isn't a Sentlight server."), { status: res.status });
  }
  return data;
}

/** Signs in and returns what to save. The password is never stored. */
async function signIn() {
  const url = new URL($('serverUrl').value.trim());
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Use an address that starts with https://');
  }
  // Ask for access to this one server only.
  const allowed = await chrome.permissions.request(originFor(url.origin));
  if (!allowed) throw new Error('Chrome needs your permission to connect to this server.');

  const login = await request(url.origin, '/api/login', {
    method: 'POST', body: { email: $('email').value, password: $('password').value, client: 'extension' },
  });
  const status = login?.token && await request(url.origin, '/api/status', { token: login.token });
  if (status?.app !== 'sentlight' || !status.user?.id) throw new Error("That address isn't a Sentlight server.");
  return {
    trackingReady: status.trackingReady,
    ignoreTeam: status.ignoreTeam,
    values: {
      serverUrl: url.origin, baseUrl: status.baseUrl, baseUrls: status.baseUrls ?? [status.baseUrl],
      addressesAt: Date.now(), token: login.token, person: status.user.name,
      // Saved alerts and send reports are tied to this account, so switching accounts is safe.
      account: `${url.origin}#${status.user.id}`,
    },
  };
}

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const result = $('result');
  $('save').disabled = true;
  result.textContent = isSignedIn() ? 'Saving…' : 'Signing in…';
  try {
    const settings = Object.fromEntries(CHECKS.map((id) => [id, $(id).checked]));
    settings.reminderDays = Number($('reminderDays').value);
    if (isSignedIn()) {
      await chrome.storage.local.set({ settings });
      if (ignoreTeam !== null && $('ignoreTeam').checked !== ignoreTeam) {
        try {
          const changed = await request(saved.serverUrl, '/api/me/settings', {
            method: 'POST', token: saved.token, body: { ignoreTeam: $('ignoreTeam').checked },
          });
          showIgnoreTeam(changed.ignoreTeam);
        } catch (err) {
          showIgnoreTeam(ignoreTeam);
          throw new Error(`Your other settings were saved, but the teammates setting wasn't. ${err.message}`);
        }
      }
      result.textContent = 'Settings saved.';
    } else {
      const { values, trackingReady, ignoreTeam: teamSetting } = await signIn();
      await chrome.storage.local.set({ ...values, settings });
      await load();
      await showAccess();
      showIgnoreTeam(teamSetting);
      result.textContent = trackingReady
        ? "You're signed in. Refresh Gmail, and you're ready to go. You can change your settings above."
        : "Signed in, but this server can't track emails yet. Ask your admin to set BASE_URL to its public HTTPS address.";
    }
  } catch (err) {
    result.textContent = err instanceof TypeError ? 'Enter a valid server address.' : err.message;
  } finally {
    $('password').value = '';
    $('save').disabled = false;
  }
});

$('test-alert').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'testNotification' });
  $('test-result').textContent = res?.ok
    ? "Sent. If you don't see it, open System Settings > Notifications on a Mac, or Settings > System > Notifications on Windows. Allow notifications for Google Chrome, and turn off Focus or Do Not Disturb."
    : res?.error || "Couldn't send a test notification.";
});

$('sign-out').addEventListener('click', async () => {
  const { serverUrl, token } = saved;
  $('sign-out').disabled = true;
  // Sign out here even if the server can't be reached.
  await chrome.storage.local.remove(['token', 'person']);
  let ended = true;
  try { await request(serverUrl, '/api/logout', { method: 'POST', token, body: {} }); } catch { ended = false; }
  await load();
  $('sign-out').disabled = false;
  $('result').textContent = ended ? 'Signed out.'
    : "Signed out on this computer, but the server couldn't confirm it. To end this sign-in everywhere, change your password.";
});

init();
