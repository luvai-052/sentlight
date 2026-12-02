const $ = (id) => document.getElementById(id);
const STATUS = {
  sent: 'No open detected', possible: 'Possible open', opened: 'Likely opened',
  clicked: 'Link clicked', replied: 'Replied',
};
const SIGNAL = { likely: 'Likely', possible: 'Possible', automated: 'Likely automated', ignored: 'Not counted' };
// Evidence marks show certainty by shape as well as color.
const STATUS_MARK = { sent: 'none', possible: 'possible', opened: 'likely', clicked: 'likely', replied: 'confirmed' };
const LEGEND = [
  ['likely', 'Likely', 'No signs of automation were found'],
  ['possible', 'Possible', 'A mail privacy service may have loaded the image'],
  ['automated', 'Automated or not counted', 'It looked automated, came from you, or happened before sending'],
  ['confirmed', 'Replied', 'You marked it, or Sentlight noticed a reply in Gmail'],
  ['none', 'No open detected', "This doesn't mean the email is unread"],
];
const FILTER_ICONS = { all: 'mail', hot: 'flame', due: 'clock', waiting: 'hourglass', engaged: 'open', replied: 'reply' };
const isHot = (m) => m.hot.length > 0 && !m.repliedAt;
const FILTERS = [
  ['all', 'All', () => true],
  ['hot', 'Hot leads', isHot],
  ['due', 'Follow up', (m) => m.isDue],
  ['waiting', 'No reply yet', (m) => !m.repliedAt],
  ['engaged', 'Opened or clicked', (m) => ['opened', 'clicked'].includes(m.status)],
  ['replied', 'Replied', (m) => m.repliedAt],
];
// A few searches get an answer from the post office.
const SEARCH_EGGS = {
  santa: 'Letters to the North Pole are outside our delivery area.',
  'dead letter': 'The dead letter office is empty. Nice work.',
  luvai: 'sent://luvai responded: 200 OK',
  'hello world': 'Hello. Your message was received.',
  lost: 'Not lost. Just not opened yet.',
};

const countryName = (code) => {
  try { return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) ?? code; } catch { return code; }
};
const quietFor = (days) => (days >= 14 ? `${Math.floor(days / 7)} weeks` : `${days} days`);
/** Plain words for each hot-lead sign. They're patterns in likely activity, so they hint, never prove. */
function hotText(sign) {
  if (sign.type === 'repeat') return [`Opened ${sign.reads} separate times`, 'Several reads, hours or days apart, usually mean real interest'];
  if (sign.type === 'forward') {
    return ['May have been forwarded', sign.country
      ? `Opened in ${countryName(sign.country)} for the first time. It could also be someone travelling`
      : 'Opened on more devices than one person usually uses'];
  }
  return sign.first
    ? [`First opened ${quietFor(sign.quietDays)} after sending`, 'Someone came back to it, which is a good time to follow up']
    : [`Opened again after ${quietFor(sign.quietDays)}`, 'Someone came back to it, which is a good time to follow up'];
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

let messages = [];
let latestNext = null; // Where older emails start, or null if there aren't any
let olderNext; // Where to continue, once older emails have been loaded
let filter = 'all';
let updateRequested = false; // Set when a reminder in Chrome or Gmail opens the update steps
let selected = readHash();
let renderedDetail = '';
let me = null;
let version = null;
// Changes at every sign-in and sign-out, so late responses for another account are dropped.
let session = 0;
// Stops the walkthrough reopening while the server saves that it's been seen.
let tourDone = false;

/** Returns the selected email. `#update` opens the update steps instead. */
function readHash() {
  const value = location.hash.slice(1);
  if (value !== 'update') return value || null;
  updateRequested = true;
  history.replaceState(null, '', location.pathname);
  return null;
}

/** All content is added as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('aria-')) node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

// The email that was just marked as replied gets its postmark with a thump.
let stamping = null;

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const isGroup = (m) => m.recipients.length > 1;
const shortTo = (m) => (isGroup(m) ? `Group of ${m.recipients.length}: ${m.recipients.join(', ')}` : m.recipient);

// Every email card carries a stamp. Its ink matches the status: gold while waiting,
// airmail blue once it's been opened, post red once they reply.
const STAMP = {
  sent: ['gold', 'hourglass'], possible: ['blue', 'open'], opened: ['blue', 'open'],
  clicked: ['blue', 'open'], replied: ['red', 'reply'],
};
function stamp(status) {
  const [tone, name] = STAMP[status] ?? STAMP.sent;
  return el('div', { className: `post-stamp ${tone}`, 'aria-hidden': 'true' }, icon(name), el('span', {}, 'Sentlight'));
}

function postmark(thump) {
  const svg = icon('postmark');
  svg.setAttribute('class', `replied-postmark${thump ? ' thump' : ''}`);
  if (thump) stamping = null;
  return svg;
}

const mark = (type) => el('span', { className: `mark ${type}`, 'aria-hidden': 'true' });

function elapsed(ms) {
  if (ms < 0) return 'Before sending';
  const units = [[86_400_000, 'day'], [3_600_000, 'hour'], [60_000, 'minute'], [1000, 'second']];
  const [size, name] = units.find(([length]) => ms >= length) ?? units.at(-1);
  const n = Math.max(1, Math.floor(ms / size));
  return `${n} ${name}${n === 1 ? '' : 's'} after sending`;
}

/** The email's path, in time order, using only recorded activity. */
function journey(m) {
  const steps = [];
  for (const kind of ['open', 'click']) {
    const all = m.events.filter((e) => e.kind === kind && e.at >= m.sentAt);
    const signal = Object.keys(SIGNAL).find((name) => all.some((e) => e.signal === name));
    if (!signal) continue;
    // Show the strongest evidence of each kind. The full history is listed below it.
    const group = all.filter((e) => e.signal === signal);
    const many = group.length > 1;
    const noun = many ? `${kind}s` : kind;
    const label = signal === 'ignored' ? `${noun} not counted` : `${SIGNAL[signal].toLowerCase()} ${noun}`;
    const title = many ? `${group.length} ${label}` : label[0].toUpperCase() + label.slice(1);
    const time = elapsed(group[0].at - m.sentAt);
    steps.push({ at: group[0].at, type: signal, title, note: many ? `First: ${time}` : time });
  }
  if (m.repliedAt) {
    steps.push({ at: m.repliedAt, type: 'confirmed', title: m.replyDetected ? 'Reply detected' : 'Marked as replied', note: elapsed(m.repliedAt - m.sentAt) });
  }
  steps.sort((a, b) => a.at - b.at);
  if (!m.repliedAt) steps.push({ type: 'none', title: 'No reply marked', note: 'Mark it when they reply' });
  steps.unshift({ type: 'start', title: 'Sent', note: dateTime.format(m.sentAt) });

  return el('ol', { className: 'path', 'aria-label': 'Email journey' }, ...steps.map((step, i) => {
    // A dashed line leads to anything that isn't counted.
    const weak = ['automated', 'ignored', 'none'].includes(steps[i + 1]?.type);
    return el('li', { className: weak ? 'before-weak' : '' },
      mark(step.type), el('strong', {}, step.title), el('span', {}, step.note));
  }));
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'X-Sentlight': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong'), { status: res.status });
  return data;
}

function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

/** Removes everything on the page that belongs to the previous account. */
function clearAccount() {
  session += 1;
  tourDone = false;
  me = null;
  version = null;
  messages = [];
  notFound = null;
  latestNext = null;
  olderNext = undefined;
  renderedDetail = '';
  filter = 'all';
  $('search').value = '';
  $('account-name').textContent = '';
  $('team-open').hidden = true;
  $('password-open').hidden = true;
  $('messages').replaceChildren();
  $('filters').replaceChildren();
  $('detail').replaceChildren();
  $('team-list').replaceChildren();
  $('team-error').textContent = '';
  $('team-form').reset();
  renderNever({ own: [], team: [] });
  $('never-form').reset();
  $('never-error').textContent = '';
  clearSecrets();
  for (const id of ['details', 'reset', 'change', 'install', 'team', 'tour', 'never']) if ($(id).open) $(id).close();
}

function showLogin() {
  if (me) {
    selected = null;
    history.replaceState(null, '', location.pathname);
  }
  required = false;
  clearAccount();
  $('password').value = '';
  $('dashboard').hidden = true;
  $('login').hidden = false;
  $('email').focus();
}

function handleError(err) {
  if (err.status === 401) return showLogin();
  if (!me) {
    // Nothing has loaded yet, so show the reason on the sign-in page.
    showLogin();
    $('login-error').textContent = err.status ? err.message : "Can't reach the tracking server.";
  } else notice(err.status ? err.message : "Can't reach the tracking server. Showing the last update.");
}

async function refresh() {
  let current = session;
  try {
    let data;
    try {
      // The account and its emails come from one request, so they always match.
      data = await api('GET', `/api/messages${version ? `?since=${version}` : ''}`);
    } catch (err) {
      if (err.status !== 403) throw err;
      const { user } = await api('GET', '/api/status');
      if (current !== session) return;
      if (user.mustChangePassword) return requirePassword(user);
      throw err;
    }
    if (current !== session) return;
    const { status } = data;
    if (me && me.id !== status.user.id) {
      clearAccount();
      current = session; // This refresh belongs to the new account.
      selected = null;
      history.replaceState(null, '', location.pathname);
    }
    me = status.user;
    $('account-name').textContent = me.name;
    $('team-open').hidden = me.role !== 'admin';
    $('password-open').hidden = me.isOwner;
    if (me.role !== 'admin' && $('team').open) $('team').close();
    if (!data.unchanged) {
      mergeLatest(data);
      version = data.version;
    }
    $('login').hidden = true;
    $('dashboard').hidden = false;
    notice(status.trackingReady ? '' : "Email tracking is off because this server doesn't have a public HTTPS address yet.");
    await findSelected();
    if (current !== session) return;
    render();
    showRequestedUpdate();
    if (status.showWelcome && !tourDone && !document.querySelector('dialog[open]')) openTour();
  } catch (err) {
    if (current === session) handleError(err);
  }
}

/** Sorts by send time, then ID, the same way as the server. */
const isBefore = (m, next) => {
  const [sentAt, id] = next.split('.');
  return m.sentAt < Number(sentAt) || (m.sentAt === Number(sentAt) && m.id < id);
};

/** Updates the latest emails. Any older ones already loaded stay, even as new emails push them down the list. */
function mergeLatest(data) {
  const updated = new Map(data.messages.map((m) => [m.id, m]));
  const kept = data.next ? messages.filter((m) => !updated.has(m.id) && isBefore(m, data.next)) : [];
  messages = [...updated.values(), ...kept];
  latestNext = data.next;
}

/** Notifications and Gmail can link to an email that's older than the loaded list. */
let notFound = null;
async function findSelected() {
  const id = selected;
  if (!/^[\w-]{22}$/.test(id ?? '') || id === notFound || messages.some((m) => m.id === id)) return;
  const current = session;
  try {
    const found = await api('GET', `/api/messages/${id}`);
    if (current === session && !messages.some((m) => m.id === id)) messages = [...messages, found];
  } catch (err) {
    if (err.status === 401) throw err;
    if (err.status === 404) notFound = id; // Deleted, so don't keep asking.
  }
}

async function loadOlder() {
  const current = session;
  const next = olderNext ?? latestNext;
  $('older').disabled = true;
  try {
    const data = await api('GET', `/api/messages?before=${next}`);
    if (current !== session) return;
    if (data.status.user.id !== me?.id) return refresh(); // Another tab switched accounts.
    const loaded = new Set(messages.map((m) => m.id));
    messages = [...messages, ...data.messages.filter((m) => !loaded.has(m.id))];
    olderNext = data.next;
    render();
  } catch (err) {
    if (current === session) handleError(err);
  } finally {
    $('older').disabled = false;
  }
}
$('older').addEventListener('click', loadOlder);

async function change(id, method, body) {
  const current = session;
  try {
    const result = await api(method, `/api/messages/${id}`, body);
    if (current !== session) return;
    // Older emails aren't part of regular updates, so update this one here.
    messages = method === 'DELETE' ? messages.filter((m) => m.id !== id) : messages.map((m) => (m.id === id ? result : m));
    await refresh();
  } catch (err) {
    handleError(err);
  }
}

function select(id) {
  selected = id;
  history.replaceState(null, '', id ? `#${id}` : location.pathname);
  render();
  if (id) $('detail').focus();
}

function render() {
  $('filters').replaceChildren(...FILTERS.map(([key, label, match]) => el('button', {
    type: 'button', 'aria-pressed': String(filter === key), className: `tone-${key}`,
    onclick: () => { filter = key; render(); $('filters').querySelector('[aria-pressed="true"]').focus(); },
  }, icon(FILTER_ICONS[key]), el('span', {}, label), ' ',
  el('span', { className: 'count' }, String(messages.filter(match).length)))));

  const term = $('search').value.trim().toLowerCase();
  const match = FILTERS.find(([key]) => key === filter)[2];
  const visible = messages
    .filter((m) => match(m) && `${m.recipients.join(' ')} ${m.subject}`.toLowerCase().includes(term))
    .sort((a, b) => Number(b.isDue) - Number(a.isDue) || b.sentAt - a.sentAt);

  const focusedId = document.activeElement?.dataset?.id;
  $('messages').replaceChildren(...visible.map((m) => {
    const button = el('button', {
      type: 'button', className: 'row', 'aria-current': String(m.id === selected), onclick: () => select(m.id),
    },
    mark(STATUS_MARK[m.status]),
    el('span', { className: 'who' }, shortTo(m)), ' ',
    el('span', { className: `when${m.isDue ? ' due-now' : ''}` }, m.isDue ? 'Follow up' : shortDate.format(m.sentAt)), ' ',
    el('span', { className: 'subject' }, m.subject || '(no subject)'), ' ',
    isHot(m) ? el('span', { className: 'status hot-tag' }, icon('flame'), 'Hot lead') : el('span', { className: 'status' }, STATUS[m.status]));
    button.dataset.id = m.id;
    return el('li', {}, button);
  }));
  if (focusedId) $('messages').querySelector(`[data-id="${CSS.escape(focusedId)}"]`)?.focus();

  // There's nothing older to load once the last page has loaded, even as new emails arrive.
  const more = Boolean(olderNext === undefined ? latestNext : olderNext);
  $('older-area').hidden = !more;
  $('older-note').textContent = `Search and counts include the ${messages.length} emails loaded so far.`;
  $('empty').hidden = visible.length > 0;
  $('empty').textContent = messages.length
    ? (SEARCH_EGGS[term.trim()] ?? 'No emails match this search or filter.')
    : 'No tracked emails yet. Turn on tracking when you send an email in Gmail, and it will appear here.';
  renderDetail();
}

function renderDetail() {
  const m = messages.find((item) => item.id === selected);
  document.querySelector('.layout').classList.toggle('showing', Boolean(m));
  // Skip unchanged content so a refresh never interrupts someone using the controls.
  const snapshot = JSON.stringify(m ?? null);
  if (snapshot === renderedDetail) return;
  // Only animate when a different email opens, not on every update.
  const entering = m && !renderedDetail.startsWith(`{"id":"${m.id}"`);
  renderedDetail = snapshot;

  if (!m) {
    $('detail').replaceChildren(el('div', { className: 'journey guide glass' },
      el('div', { className: 'post-stamp blank', 'aria-hidden': 'true' }, el('span', {}, 'Stamp here'), el('span', {}, 'Lick & stick')),
      el('p', { className: 'meta' }, 'How to read the evidence'),
      el('h2', {}, messages.length ? 'Choose an email to follow its journey' : 'Your first tracked email will appear here'),
      el('ul', { className: 'legend' }, ...LEGEND.map(([type, title, text]) =>
        el('li', {}, mark(type), el('strong', {}, title), el('p', {}, text))))));
    return;
  }

  const days = el('select', { onchange: (e) => change(m.id, 'PATCH', { reminderDays: Number(e.target.value) }) });
  for (const n of [...new Set([0, 1, 2, 3, 5, 7, 14, m.reminderDays])].sort((a, b) => a - b)) {
    days.append(el('option', { value: n }, n ? `${n} day${n === 1 ? '' : 's'}` : 'Off'));
  }
  days.value = String(m.reminderDays);

  // Off also turns off this email's link and reminder notifications.
  const alerts = el('select', {
    onchange: (e) => change(m.id, 'PATCH', { muted: e.target.value === 'off', everyOpen: e.target.value === 'every' }),
  }, el('option', { value: 'first' }, 'First open'), el('option', { value: 'every' }, 'Every open'),
  el('option', { value: 'off' }, 'All alerts off'));
  alerts.value = m.muted ? 'off' : m.everyOpen ? 'every' : 'first';

  const timeline = [...m.events].reverse().map((e) => el('li', {},
    mark(e.signal),
    el('strong', {}, `${e.kind === 'open' ? 'Open' : 'Click'}: ${SIGNAL[e.signal].toLowerCase()}`),
    el('time', { dateTime: new Date(e.at).toISOString() }, dateTime.format(e.at)),
    el('p', {}, e.reason),
    e.country ? el('p', {}, `From ${countryName(e.country)}`) : null,
    e.url ? el('p', {}, e.url) : null));
  timeline.push(el('li', {},
    mark('start'),
    el('strong', {}, 'Sent'),
    el('time', { dateTime: new Date(m.sentAt).toISOString() }, dateTime.format(m.sentAt))));
  if (m.repliedAt) {
    timeline.unshift(el('li', {},
      mark('confirmed'),
      el('strong', {}, m.replyDetected ? 'Reply detected' : 'Marked as replied'),
      el('time', { dateTime: new Date(m.repliedAt).toISOString() }, dateTime.format(m.repliedAt)),
      m.replyDetected ? el('p', {}, "Sentlight noticed this when you opened the conversation in Gmail. If it's wrong, choose Mark as not replied, and it won't be marked automatically again.") : null));
  }

  const evidence = [
    m.hot.length && !m.repliedAt ? el('div', { className: 'hot' },
      el('p', { className: 'hot-title' }, icon('flame'), 'Hot lead'),
      el('ul', {}, ...[...m.hot].reverse().map((sign) => {
        const [title, text] = hotText(sign);
        return el('li', {}, el('strong', {}, title),
          el('time', { dateTime: new Date(sign.at).toISOString() }, dateTime.format(sign.at)), el('p', {}, text));
      }))) : null,
    m.isDue ? el('div', { className: 'due' },
      el('span', {}, icon('clock'), `No reply marked after ${m.reminderDays} day${m.reminderDays === 1 ? '' : 's'}`),
      el('button', { type: 'button', onclick: () => change(m.id, 'PATCH', { reminderDismissed: true }) }, 'Dismiss reminder')) : null,
    el('div', { className: 'actions' },
      el('button', {
        type: 'button', className: m.repliedAt ? '' : 'primary',
        onclick: () => { stamping = m.repliedAt ? null : m.id; change(m.id, 'PATCH', { replied: !m.repliedAt }); },
      }, m.repliedAt ? 'Mark as not replied' : 'Mark as replied'),
      el('label', {}, 'Open alerts', alerts),
      el('label', {}, 'Remind me after', days)),
    el('h3', {}, 'Activity'),
    isGroup(m) ? el('p', { className: 'group-note' },
      "This shows activity for the whole group. It can't show who opened the email or how many people did. One person may have opened it several times.") : null,
    el('ol', { className: 'timeline' }, ...timeline),
    el('p', { className: 'footnote' },
      "Opens and clicks are estimates. Some mail apps load images automatically, and others block them, so no open detected doesn't mean unread."),
    el('button', {
      type: 'button', className: 'danger',
      onclick: () => {
        if (confirm("Delete this email's tracking history? This can't be undone. The email and its links will keep working.")) {
          change(m.id, 'DELETE');
        }
      },
    }, 'Delete tracking history'),
  ];

  $('detail').replaceChildren(
    el('button', { type: 'button', className: 'back', onclick: () => select(null) }, icon('back'), 'Back to emails'),
    el('div', { className: `journey glass${entering ? ' enter' : ''}` },
      el('p', { className: 'meta' }, isGroup(m)
        ? `Sent as a group to ${m.recipients.length} people: ${m.recipients.join(', ')}` : `To ${m.recipient}`),
      stamp(m.status),
      el('h2', {}, m.subject || '(no subject)'),
      el('p', { className: 'result' }, mark(STATUS_MARK[m.status]), STATUS[m.status]),
      journey(m),
      m.repliedAt ? postmark(stamping === m.id) : null),
    el('div', { className: 'evidence sheet' }, ...evidence.filter(Boolean)));
  if (entering) $('detail').scrollTop = 0;
}

// ---------- Keys and team ----------

// A refresh must never close a window while a password is being saved or shown.
let saving = false;
let resetting = null;

function clearSecrets() {
  resetting = null;
  for (const id of ['details-password', 'details-email', 'reset-error', 'change-error']) $(id).textContent = '';
  for (const id of ['team-form', 'reset-form', 'change-form']) $(id).reset();
}

/** About 99 bits of randomness, without characters that look alike. */
function generatePassword() {
  const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const chars = [];
  while (chars.length < 20) {
    for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
      // Skip leftover values, so every character is equally likely.
      if (byte < 256 - (256 % letters.length) && chars.length < 20) chars.push(letters[byte % letters.length]);
    }
  }
  return chars.join('').replace(/(.{5})(?=.)/g, '$1-');
}
for (const form of ['team', 'reset']) {
  $(`${form}-generate`).addEventListener('click', () => { $(`${form}-password`).value = generatePassword(); });
}

function showDetails(user, password) {
  $('details-title').textContent = `Sign-in details for ${user.name}`;
  $('details-site').textContent = location.origin;
  $('details-email').textContent = user.email;
  $('details-password').textContent = password;
  $('details-status').textContent = '';
  $('details').showModal();
  $('details-copy').focus();
}

// The temporary password can't be shown again, so Escape must not close this window.
$('details').addEventListener('cancel', (event) => event.preventDefault());
$('details').addEventListener('keydown', (event) => { if (event.key === 'Escape') event.preventDefault(); });
$('details-done').addEventListener('click', () => {
  $('details-password').textContent = '';
  $('details').close();
});
$('details-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(`Sentlight: ${$('details-site').textContent}\nEmail: ${$('details-email').textContent}\nTemporary password: ${$('details-password').textContent}\n\nSign in within 3 days and choose your own password. Then follow the steps on the site to add Sentlight to Gmail.`);
    $('details-status').textContent = 'Copied';
  } catch {
    $('details-status').textContent = "Couldn't copy automatically. Select each detail to copy it.";
  }
});

// ---------- Choosing a password ----------

let required = false;

function openChange(user) {
  $('change-form').reset();
  $('change-error').textContent = '';
  $('change-email').value = user.email ?? '';
  $('change-title').textContent = required ? 'Choose your password' : 'Change your password';
  $('change-hint').textContent = required
    ? 'Replace your temporary password to start using Sentlight.'
    : "You'll be signed out everywhere else, including the extension.";
  $('change-current-label').textContent = required ? 'Temporary password' : 'Current password';
  $('change-cancel').textContent = required ? 'Sign out' : 'Cancel';
  if (!$('change').open) $('change').showModal();
  $('change-current').focus();
}

/** Shown instead of the dashboard until a temporary password is replaced. */
function requirePassword(user) {
  if (required && $('change').open && $('change-email').value === user.email) return;
  clearAccount();
  required = true;
  $('dashboard').hidden = true;
  $('login').hidden = false;
  openChange(user);
}

$('password-open').addEventListener('click', () => { required = false; openChange(me); });
$('change').addEventListener('cancel', (event) => { if (required || saving) event.preventDefault(); });
$('change').addEventListener('keydown', (event) => { if (event.key === 'Escape' && (required || saving)) event.preventDefault(); });
$('change').addEventListener('close', () => $('change-form').reset());
$('change-cancel').addEventListener('click', () => {
  if (saving) return;
  if (required) $('logout').click();
  else $('change').close();
});
$('change-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (saving) return;
  $('change-error').textContent = '';
  if ($('change-new').value !== $('change-again').value) {
    $('change-error').textContent = "The new passwords don't match";
    $('change-again').focus();
    return;
  }
  saving = true;
  session += 1; // Ignore refreshes that started with the old session.
  const current = session;
  try {
    await api('POST', '/api/me/password', { current: $('change-current').value, password: $('change-new').value });
    if (current !== session) return;
    session += 1;
    const firstTime = required;
    required = false;
    $('change').close();
    await refresh();
    // New people see the walkthrough first. After a password reset, go straight to the install steps.
    if (firstTime && me && !$('tour').open && !installedVersion()) openInstall();
  } catch (err) {
    if (current !== session) return;
    if (err.status === 401) {
      showLogin();
      $('login-error').textContent = 'Your sign-in ended. Sign in again.';
    } else $('change-error').textContent = err.status ? err.message : "Can't reach the tracking server.";
  } finally {
    saving = false;
  }
});

// ---------- Extension ----------

let release = null; // The latest extension's version, notes and importantVersion
let showUpdateSteps = false;

async function loadRelease() {
  try {
    const res = await fetch('/extension.json');
    if (res.ok) release = await res.json();
  } catch { /* Everything still works without it. */ }
}

/** Set by the extension when it's installed, so the website can tell. */
function installedVersion() {
  const version = document.documentElement.dataset.sentlightExtension ?? '';
  return /^\d+(\.\d+){1,3}$/.test(version) ? version : null;
}

function isOlder(version, latest) {
  const [a, b] = [version, latest].map((v) => v.split('.').map(Number));
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

const isOutdated = () => Boolean(installedVersion() && release && isOlder(installedVersion(), release.version));

function renderInstall() {
  const installed = installedVersion();
  const outdated = isOutdated();
  $('install-label').textContent = outdated ? 'Update the extension' : installed ? 'Extension installed' : 'Get the extension';
  $('install-open').classList.toggle('attention', !installed || outdated);

  $('install-title').textContent = showUpdateSteps ? 'Update Sentlight' : 'Add Sentlight to Gmail';
  $('update-steps').hidden = !showUpdateSteps;
  $('install-steps').hidden = showUpdateSteps;
  $('install-switch').textContent = showUpdateSteps ? 'Installing Sentlight for the first time?' : 'Updating Sentlight?';
  let status = 'It takes about 2 minutes. If you just installed it, reload this page to check.';
  if (outdated) status = `You have version ${installed}. Version ${release.version} is ready.`;
  else if (installed) {
    status = `Version ${installed} is installed in this browser and up to date.${showUpdateSteps ? ' Refresh Gmail if you just updated.'
      : " If you haven't signed in to it yet, do step 5."}`;
  } else if (showUpdateSteps) status = release ? `The latest version is ${release.version}.` : 'Download the latest version below.';
  $('install-status').textContent = status;

  const important = outdated && isOlder(installed, release.importantVersion ?? '0.0');
  const notes = showUpdateSteps && release?.notes;
  $('install-notes').hidden = !notes;
  $('install-notes').classList.toggle('important', important);
  $('install-notes').textContent = notes ? `${important ? 'Important update' : "What's new"}: ${notes}` : '';
}

async function openInstall({ update = false } = {}) {
  showUpdateSteps = update || isOutdated();
  renderInstall();
  if (!$('install').open) $('install').showModal();
  // The page may have been open since before this version was released.
  await loadRelease();
  if (isOutdated()) showUpdateSteps = true;
  renderInstall();
}

function showRequestedUpdate() {
  if (!updateRequested || !me || document.querySelector('dialog[open]')) return;
  updateRequested = false;
  openInstall({ update: true });
}

$('install-open').addEventListener('click', () => openInstall());
$('install-switch').addEventListener('click', () => {
  showUpdateSteps = !showUpdateSteps;
  renderInstall();
  $('install').scrollTop = 0;
});
$('install-close').addEventListener('click', () => $('install').close());
for (const button of document.querySelectorAll('.copy-address')) {
  button.addEventListener('click', async () => {
    const input = button.previousElementSibling;
    try {
      await navigator.clipboard.writeText(input.value);
      button.textContent = 'Copied';
    } catch {
      input.select();
      button.textContent = 'Selected';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 2000);
  });
}
loadRelease().then(renderInstall);

// ---------- Built by Luvai, and a few easter eggs ----------
// None of these track or send anything. They only change this page for a moment.

let eggTimer = null;
function egg(text) {
  clearTimeout(eggTimer);
  $('egg').textContent = text;
  $('egg').classList.add('show');
  eggTimer = setTimeout(() => $('egg').classList.remove('show'), 3200);
}

// For anyone who opens the console.
console.log(
  '%c ✉  sent://luvai %c\n\nLooking under the hood? Every pixel here was franked by hand.\nTry the Konami code, or click the Sentlight logo a few times.',
  'font: 600 14px monospace; color: #fff; background: #c8402a; padding: 4px 8px; border-radius: 4px;',
  'font: 12px monospace;',
);

// The Konami code turns on express post: the airmail stripes start moving.
const KONAMI = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'b', 'a'];
let konami = 0;
document.addEventListener('keydown', (e) => {
  konami = e.key === KONAMI[konami] ? konami + 1 : (e.key === KONAMI[0] ? 1 : 0);
  if (konami < KONAMI.length) return;
  konami = 0;
  document.documentElement.classList.add('express');
  egg("Express post unlocked. Your emails were already instant, but now it looks like it.");
  setTimeout(() => document.documentElement.classList.remove('express'), 8000);
});

// Click the logo five times and the envelope gets posted, then comes back.
let logoClicks = 0;
let logoTimer = null;
document.querySelector('.sidebar .brand').addEventListener('click', () => {
  clearTimeout(logoTimer);
  logoTimer = setTimeout(() => { logoClicks = 0; }, 1500);
  if (++logoClicks < 5) return;
  logoClicks = 0;
  const brand = document.querySelector('.sidebar .brand');
  brand.classList.remove('posted');
  void brand.offsetWidth;
  brand.classList.add('posted');
  egg('Return to sender. Address unknown.');
});

// ---------- Developed by Luvai ----------

// Both jokes only change this page. Nothing is tracked or sent.
let stampTimer = null;
$('stamp').addEventListener('click', () => {
  clearTimeout(stampTimer);
  $('stamp').classList.remove('stamped');
  $('stamp-note').textContent = '';
  void $('stamp').offsetWidth; // Restarts the animation, so it can be stamped again.
  $('stamp').classList.add('stamped');
  $('stamp-note').textContent = 'Luvai saw that 👀';
  stampTimer = setTimeout(() => { $('stamp-note').textContent = "Kidding. This one isn't tracked."; }, 2200);
});
$('receipt').addEventListener('click', () => $('receipt').classList.toggle('seen'));

// ---------- Walkthrough ----------

let tourStep = 0;

/** Read again for each step, in case the extension has just been installed. */
function tourSteps() {
  const installed = installedVersion();
  return [
    installed
      ? ['Sentlight works in Gmail', "You've already added the Chrome extension to this browser, so you're almost ready."]
      : ['First, you need the Chrome extension', "Sentlight can't track your emails without it. Use Chrome on a computer. We'll show you how to install it after this."],
    ['Send emails as usual', 'When you write an email in Gmail, check that it says Tracking on beside Send. You can turn tracking off for any email.'],
    ['See what happens next', 'Look for these check marks in your Sent folder, and hover over them for details. You can also see your results here, and get Chrome notifications.'],
  ];
}

function renderTour() {
  const steps = tourSteps();
  const last = tourStep === steps.length - 1;
  document.querySelectorAll('.tour-scene').forEach((scene, i) => { scene.hidden = i !== tourStep; });
  $('tour-count').textContent = `${tourStep + 1} of ${steps.length}`;
  [$('tour-title').textContent, $('tour-text').textContent] = steps[tourStep];
  $('tour-back').hidden = tourStep === 0;
  $('tour-skip').hidden = last;
  $('tour-next').textContent = !last ? 'Next' : installedVersion() ? 'Done' : 'Install the extension';
}

function openTour() {
  tourStep = 0;
  renderTour();
  $('tour').showModal();
}

/** Only runs when someone finishes or skips, so signing out partway through doesn't count. */
function finishTour() {
  tourDone = true;
  $('tour').close();
  // If this fails, the walkthrough shows again next time.
  api('POST', '/api/me/welcomed', {}).catch(() => {});
}
$('tour-open').addEventListener('click', openTour);
$('tour-skip').addEventListener('click', finishTour);
$('tour').addEventListener('cancel', finishTour); // Escape
$('tour-back').addEventListener('click', () => {
  tourStep -= 1;
  renderTour();
  if (tourStep === 0) $('tour-next').focus(); // Back is now hidden.
});
$('tour-next').addEventListener('click', () => {
  if (tourStep < tourSteps().length - 1) {
    tourStep += 1;
    return renderTour();
  }
  finishTour();
  if (!installedVersion()) openInstall();
});

// ---------- Never track ----------

function renderNever(lists) {
  const admin = me?.role === 'admin';
  $('never-list-label').hidden = !admin;
  if (!admin) $('never-list').value = 'own';
  $('never-team-hint').textContent = admin ? 'Everyone can see this list. Only admins can change it' : 'Your admins manage this list';
  for (const list of ['own', 'team']) {
    const rows = lists[list].map((entry) => el('li', {},
      el('span', {}, entry),
      list === 'own' || admin ? el('button', {
        type: 'button', 'aria-label': `Remove ${entry}`,
        onclick: () => {
          if (list === 'team' && !confirm(`Remove ${entry} from the team's list? New emails to it can then be tracked, unless it's also on someone's own list.`)) return;
          changeNever('DELETE', { list, entry });
        },
      }, 'Remove') : null));
    $(`never-${list}`).replaceChildren(...(rows.length ? rows : [el('li', { className: 'none' }, 'Nothing here yet')]));
  }
}

/** Returns whether it worked. Late results for another account are dropped. */
async function changeNever(method, body) {
  const current = session;
  $('never-error').textContent = '';
  try {
    const lists = await api(method, '/api/never-track', body);
    if (current !== session) return false;
    renderNever(lists);
    return true;
  } catch (err) {
    if (current !== session) return false;
    if (err.status === 401) showLogin();
    else $('never-error').textContent = err.status ? err.message : "Can't reach the tracking server.";
    return false;
  }
}

$('never-open').addEventListener('click', () => {
  renderNever({ own: [], team: [] });
  $('never').showModal();
  changeNever('GET');
});
$('never-close').addEventListener('click', () => $('never').close());
$('never-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (await changeNever('POST', { list: $('never-list').value, entry: $('never-entry').value })) {
    $('never-entry').value = '';
    $('never-entry').focus();
  }
});

// ---------- Team ----------

/** Runs a team action, then reloads the list. Late results for another account are dropped. */
async function teamAction(work) {
  const current = session;
  $('team-error').textContent = '';
  try {
    const result = await work();
    if (current !== session) return;
    if (result?.password) showDetails(result.user, result.password);
    const [{ users }] = await Promise.all([api('GET', '/api/users'), loadRelease()]);
    if (current === session) renderTeam(users);
  } catch (err) {
    if (current !== session) return;
    if (err.status === 401) showLogin();
    else $('team-error').textContent = err.status ? err.message : "Can't reach the tracking server.";
  }
}

const ACTIVITY = { active: 'Active', inactive: 'Not active', new: 'Not started' };
const daysAgo = (n) => (n === 0 ? 'today' : n === 1 ? 'yesterday' : `${n} days ago`);

/** Says what to follow up on, such as someone who still needs the extension. */
function activityDetail({ mustChangePassword, passwordExpired, isOwner, activity: a }) {
  if (passwordExpired) return 'Their temporary password has expired. Reset it so they can sign in';
  if (a.trackedDaysAgo !== null) {
    return `Last tracked email ${daysAgo(a.trackedDaysAgo)}${a.extensionDaysAgo === null ? ''
      : `. Extension last connected ${daysAgo(a.extensionDaysAgo)}`}`;
  }
  if (a.extensionDaysAgo !== null) return `No tracked emails yet. Extension last connected ${daysAgo(a.extensionDaysAgo)}`;
  return mustChangePassword && !isOwner ? "Hasn't chosen their own password yet" : "Extension hasn't connected yet";
}

/** Returns null if their extension hasn't connected recently, or the latest version isn't known. */
function versionDetail({ extensionVersion: v }) {
  if (!v || !release) return null;
  if (v === 'unknown') return { outdated: true, text: 'Extension older or unknown, needs update' };
  const outdated = isOlder(v, release.version);
  return { outdated, text: `Extension ${v}, ${outdated ? 'needs update' : 'up to date'}` };
}

function renderTeam(users) {
  const withAccess = users.filter((u) => u.active);
  const count = (status) => withAccess.filter((u) => u.activity.status === status).length;
  $('team-summary').textContent = `${count('active')} active, ${count('inactive')} not active, ${count('new')} not started`;
  const outdated = withAccess.filter((u) => versionDetail(u)?.outdated).length;
  if (outdated) $('team-summary').textContent += `. ${outdated} ${outdated === 1 ? 'needs' : 'need'} to update the extension`;
  $('team-list').replaceChildren(...users.map((user) => {
    const path = `/api/users/${user.id}`;
    const action = (label, question, work, className = '') => el('button', {
      type: 'button', className, 'aria-label': `${label}: ${user.name}`,
      onclick: () => { if (!question || confirm(question)) teamAction(work); },
    }, label);

    const extension = user.active ? versionDetail(user) : null;
    const role = user.isOwner ? 'Owner' : user.role === 'admin' ? 'Admin' : 'Member';
    const person = el('div', { className: 'person' },
      el('strong', {}, user.id === me.id ? `${user.name} (you)` : user.name),
      el('span', {}, user.email ?? 'Needs an email and password'),
      el('span', {}, user.active ? role : `${role}, access off`),
      !user.active ? null : el('span', { className: `activity is-${user.activity.status}` },
        el('b', {}, ACTIVITY[user.activity.status]), el('span', {}, activityDetail(user)),
        extension && el('span', { className: extension.outdated ? 'outdated' : '' }, extension.text)));
    if (user.isOwner || user.id === me.id) return el('li', {}, person);

    const actions = el('div', { className: 'actions' });
    if (user.active) {
      actions.append(
        user.role === 'admin'
          ? action('Make member', `Remove admin access from ${user.name}?`, () => api('PATCH', path, { role: 'member' }))
          : action('Make admin', `Make ${user.name} an admin? They'll be able to manage accounts and reset other people's passwords.`,
            () => api('PATCH', path, { role: 'admin' })),
        action('Reset password', '', () => openReset(user)),
        action('Turn off access', `Turn off access for ${user.name}? They won't be able to sign in or track emails, and new activity won't be recorded. Links they've already sent will keep working.`,
          () => api('PATCH', path, { active: false })));
    } else {
      actions.append(
        action('Turn on access', `Turn on access for ${user.name}? They'll need to sign in again with their last password. If someone else may know it, reset it right after turning access on.`,
          () => api('PATCH', path, { active: true })),
        action('Delete', `Delete ${user.name}'s account and tracking history? This can't be undone. Links they've already sent will keep working.`,
          () => api('DELETE', path), 'danger'));
    }
    return el('li', {}, person, actions);
  }));
}

$('team-open').addEventListener('click', () => {
  $('team').showModal();
  teamAction(async () => null);
});
$('team-close').addEventListener('click', () => $('team').close());
$('team-form').addEventListener('submit', (event) => {
  event.preventDefault();
  teamAction(async () => {
    const password = $('team-password').value;
    const { user } = await api('POST', '/api/users', {
      name: $('team-name').value, email: $('team-email').value, role: $('team-role').value, password,
    });
    $('team-form').reset();
    return { user, password };
  });
});

function openReset(user) {
  resetting = user.id;
  $('reset-form').reset();
  $('reset-error').textContent = '';
  $('reset-title').textContent = `Reset password for ${user.name}`;
  $('reset-email').value = user.email ?? '';
  $('reset').showModal();
}
$('reset-cancel').addEventListener('click', () => $('reset').close());
$('reset').addEventListener('close', () => $('reset-form').reset());
$('reset-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (saving) return;
  saving = true;
  const current = session;
  const password = $('reset-password').value;
  $('reset-error').textContent = '';
  try {
    const { user } = await api('POST', `/api/users/${resetting}/password`, { email: $('reset-email').value, password });
    if (current !== session) return;
    $('reset').close();
    await teamAction(async () => ({ user, password }));
  } catch (err) {
    if (current !== session) return;
    if (err.status === 401) showLogin();
    else $('reset-error').textContent = err.status ? err.message : "Can't reach the tracking server.";
  } finally {
    saving = false;
  }
});

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('login-error').textContent = '';
  try {
    await api('POST', '/api/login', { email: $('email').value, password: $('password').value });
    $('password').value = '';
    required = false;
    clearAccount();
    await refresh();
  } catch (err) {
    $('login-error').textContent = err.status ? err.message : "Can't reach the tracking server.";
  }
});
$('logout').addEventListener('click', async () => {
  try {
    await api('POST', '/api/logout', {});
    required = false;
    showLogin();
  } catch (err) {
    handleError(err);
  }
});
$('search').addEventListener('input', render);
addEventListener('hashchange', async () => {
  selected = readHash();
  render();
  if (!me) return;
  showRequestedUpdate();
  try { await findSelected(); } catch (err) { return handleError(err); }
  render();
});
// Each refresh uses part of Cloudflare's daily limits. The extension also checks every minute.
let refreshedAt = Date.now();
function autoRefresh() {
  const open = ['details', 'reset', 'change'].some((id) => $(id).open);
  if (document.hidden || $('dashboard').hidden || saving || open || Date.now() - refreshedAt < 59_000) return;
  refreshedAt = Date.now();
  refresh();
}
setInterval(autoRefresh, 60_000);
document.addEventListener('visibilitychange', autoRefresh);
refresh();
