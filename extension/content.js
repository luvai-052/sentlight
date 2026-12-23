(() => {
  // Gmail has no public page API. If Gmail changes its layout, update these selectors.
  const GMAIL = {
    // g_editable marks the real message. Gemini's "Describe your message" box doesn't have it.
    body: 'div[contenteditable="true"][role="textbox"][g_editable="true"]',
    sendOnly: 'div[role="button"].aoO',
    send: 'div[role="button"].aoO, div[role="button"][data-tooltip^="Send"]:not([data-tooltip*="option" i])',
    subject: 'input[name="subjectbox"], input[name="subject"]',
    recipientFields: '[name="to"], [name="cc"], [name="bcc"]',
    quote: '.gmail_quote, blockquote',
    row: 'tr.zA',
    rowSubject: '.bog',
    openEmail: '.adn',
    openDate: '.g3',
    openSender: '.gD[email]',
    openText: '.a3s',
    openSubject: 'h2.hP',
    conversation: '[role="list"]',
  };
  const CLOSE_TIMEOUT = 5_000;
  const MAX_RECIPIENTS = 50; // Same as the server
  const NOTICE = 'This email uses open and link tracking.';

  let state = { configured: false, baseUrls: [], settings: {} };
  const choices = new WeakMap(); // compose body -> tracking on/off
  const busy = new WeakSet(); // compose bodies being sent
  const bypass = new WeakSet(); // send buttons we are clicking ourselves
  const cleaning = new WeakSet();
  const reported = new WeakSet();
  const loaded = new WeakSet();

  // After Sentlight is updated or reloaded, this copy can't reach it until Gmail is refreshed.
  const isStale = () => !chrome.runtime?.id;
  const STALE = 'Sentlight was updated or turned off. Wait for Gmail to save your draft, then refresh Gmail and send it from there.';

  async function call(type, data = {}) {
    if (isStale()) throw new Error(STALE);
    let res;
    try {
      res = await chrome.runtime.sendMessage({ ...data, type });
    } catch (err) {
      throw isStale() || /context invalidated/i.test(err.message) ? new Error(STALE) : err;
    }
    if (!res?.ok) throw new Error(res?.error || 'Sentlight is unavailable. Reload Gmail and try again.');
    return res.data;
  }

  async function refreshState() {
    try {
      const next = await call('getState');
      if (next.account !== state.account || !next.configured) {
        // Never show another account's details, or any after signing out.
        messages = [];
        hideCard();
      }
      state = next;
      if (!state.problem) problemHidden = null;
      showStatus();
      scheduleScan();
    } catch {
      // Keep the last known settings.
      if (isStale()) showStale();
    }
  }

  // ---------- Finding the compose window ----------

  /** The smallest area holding exactly one editor, a Send button and a subject or recipient field. */
  function composeFrom(node) {
    for (let root = node; root && root !== document.body; root = root.parentElement) {
      const bodies = root.querySelectorAll(GMAIL.body);
      if (bodies.length > 1) return null;
      if (bodies.length === 1) {
        const button = root.querySelector(GMAIL.send);
        if (button && root.querySelector(`${GMAIL.subject}, ${GMAIL.recipientFields}`)) {
          return { root, body: bodies[0], button };
        }
      }
    }
    return null;
  }

  const EMAIL = /[^\s@<>,;:"'()]+@[^\s@<>,;:"'()]+\.[^\s@<>,;:"'()]+/g;

  /** Returns null when unsure. Counting too many is safe, because it only prevents tracking. */
  function readRecipients({ root, body }) {
    const found = new Set();
    let unknown = false;
    const add = (text) => { for (const m of (text || '').match(EMAIL) || []) found.add(m.toLowerCase()); };
    const outside = (node) => !body.contains(node) && !node.closest('[name="from"]');

    for (const field of root.querySelectorAll(GMAIL.recipientFields)) {
      if (!outside(field)) continue;
      if ('value' in field) add(field.value);
      for (const input of field.querySelectorAll('input, textarea')) add(input.value);
      for (const chip of field.querySelectorAll('[role="option"]')) {
        const inner = chip.querySelector('[data-hovercard-id], [email]');
        const email = chip.getAttribute('data-hovercard-id') || chip.getAttribute('email') ||
          inner?.getAttribute('data-hovercard-id') || inner?.getAttribute('email') || '';
        if (email.includes('@')) add(email);
        else unknown = true; // Possibly a contact group, which can hide several people.
      }
    }
    for (const chip of root.querySelectorAll('[data-hovercard-id*="@"], [email*="@"]')) {
      if (outside(chip)) add(chip.getAttribute('data-hovercard-id') || chip.getAttribute('email'));
    }
    return unknown ? null : [...found].sort();
  }

  // ---------- Markers (tracking images and links) ----------

  function tokenFrom(value, kind) {
    for (const base of value ? state.baseUrls : []) {
      const prefix = `${base}/${kind}/`;
      const start = value.indexOf(prefix);
      const token = start < 0 ? null : /^([A-Za-z0-9_-]{22})(?:\.gif)?(?:$|[?#&])/.exec(value.slice(start + prefix.length));
      if (token) return token[1];
    }
    return null;
  }

  /** Every displayed tracking image, whichever of the server's addresses it uses. */
  function trackingImages() {
    if (!state.baseUrls.length) return [];
    return [...document.querySelectorAll(state.baseUrls.map((base) => `img[src*="${CSS.escape(base)}/o/"]`).join(','))];
  }

  function findMarkers(body) {
    const collect = (selector, attr, kind) => [...body.querySelectorAll(selector)]
      .map((node) => ({ node, token: tokenFrom(node.getAttribute(attr), kind) }))
      .filter((item) => item.token);
    return { pixels: collect('img[src]', 'src', 'o'), links: collect('a[href]', 'href', 'c') };
  }

  const changed = (body) => body.dispatchEvent(new InputEvent('input', { bubbles: true }));

  function removeNotices(body) {
    for (const node of body.querySelectorAll('div')) {
      if (!node.closest(GMAIL.quote) && node.childElementCount === 0 && node.textContent === NOTICE) node.remove();
    }
  }

  /** Restores the original content after Undo, in a reopened draft, or in quoted text. */
  async function clean(body) {
    const { pixels, links } = findMarkers(body);
    if (!pixels.length && !links.length) return;
    const own = pixels.filter((p) => !p.node.closest(GMAIL.quote));
    const data = await call('restore', {
      linkTokens: [...new Set(links.map((l) => l.token))].slice(0, 200),
      discard: [...new Set(own.map((p) => p.token))].slice(0, 200),
    });
    for (const { node, token } of links) if (data.links[token]) node.setAttribute('href', data.links[token]);
    for (const { node } of pixels) node.remove();
    if (own.length) removeNotices(body);
    changed(body);
  }

  function trackableLinks(body) {
    if (!state.settings.trackLinks) return [];
    return [...body.querySelectorAll('a[href]')].filter((a) => {
      if (a.closest(GMAIL.quote) || tokenFrom(a.getAttribute('href'), 'c')) return false;
      let url;
      try { url = new URL(a.getAttribute('href')); } catch { return false; }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 4096) return false;
      // A visible address that differs from its destination can look like phishing.
      const looksLikeUrl = /^(https?:\/\/|www\.)|^[\w-]+(\.[\w-]+)+([/?#]|$)/i.test(a.textContent.trim());
      return state.settings.trackVisibleUrls || !looksLikeUrl;
    }).slice(0, 100);
  }

  /** Adds tracking and returns a function that puts everything back. */
  function applyTracking(body, anchors, prepared) {
    const originals = anchors.map((a) => [a, a.getAttribute('href')]);
    anchors.forEach((a, i) => a.setAttribute('href', prepared.links[i]));

    const added = [];
    if (state.settings.addNotice) {
      const note = document.createElement('div');
      note.textContent = NOTICE;
      note.style.cssText = 'margin-top:16px;color:#666;font-size:12px';
      added.push(note);
    }
    const pixel = document.createElement('img');
    pixel.src = prepared.pixelUrl;
    pixel.alt = '';
    pixel.width = 1;
    pixel.height = 1;
    added.push(pixel);

    // Goes above quoted text, so it belongs to this email and not an earlier one.
    let quote = body.querySelector(GMAIL.quote);
    while (quote && quote.parentElement !== body) quote = quote.parentElement;
    for (const node of added) body.insertBefore(node, quote);
    changed(body);

    return () => {
      for (const [a, href] of originals) a.setAttribute('href', href);
      for (const node of added) node.remove();
      changed(body);
    };
  }

  // ---------- Sending ----------

  const EDIT = { label: 'Keep editing', value: 'edit' };
  const PLAIN = { label: 'Send without tracking', value: 'plain' };

  /** Returns the chosen value. Escape always means Keep editing. */
  function choose(title, text, { items = [], choices, primary }) {
    return new Promise((resolve) => {
      const dialog = document.createElement('dialog');
      dialog.className = 'slt-dialog';
      const heading = document.createElement('h2');
      heading.textContent = title;
      const copy = document.createElement('p');
      copy.textContent = text;
      dialog.append(heading, copy);
      if (items.length) {
        const list = document.createElement('ul');
        for (const item of items) {
          const row = document.createElement('li');
          row.textContent = item;
          list.append(row);
        }
        list.tabIndex = 0; // Lets keyboard users scroll a long list.
        list.setAttribute('aria-label', 'Recipients');
        dialog.append(list);
      }
      const row = document.createElement('div');
      // Chrome can delay the close event, so a choice takes effect on the click itself.
      const finish = (value) => {
        dialog.remove();
        resolve(value);
      };
      let keep;
      for (const choice of choices) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = choice.label;
        if (choice.value === primary) b.className = 'slt-primary';
        if (choice.value === EDIT.value) keep = b;
        b.addEventListener('click', () => finish(choice.value));
        row.append(b);
      }
      dialog.append(row);
      // Stop Gmail's keyboard shortcuts from reacting to keys pressed here.
      for (const type of ['keydown', 'keypress', 'keyup']) dialog.addEventListener(type, (e) => e.stopPropagation());
      dialog.addEventListener('cancel', () => finish(EDIT.value)); // Escape
      dialog.addEventListener('close', () => finish(EDIT.value));
      document.body.append(dialog);
      dialog.showModal();
      keep.focus();
    });
  }

  /** A brief message that doesn't cover Gmail's own messages. */
  function notify(text) {
    document.querySelector('.slt-toast')?.remove();
    const toast = document.createElement('div');
    toast.className = 'slt-toast';
    toast.setAttribute('role', 'status');
    toast.textContent = text;
    document.body.append(toast);
    setTimeout(() => toast.remove(), 10_000);
  }

  const PROBLEMS = {
    access: ['Sentlight isn\'t connected', 'Chrome is blocking Sentlight, so new emails can\'t be tracked. Choose Reconnect, then Allow access.', 'Reconnect'],
    signin: ['Sentlight isn\'t connected', 'Your sign-in has ended, so new emails can\'t be tracked. Choose Reconnect, then sign in with your Sentlight email and password.', 'Reconnect'],
    offline: ['Sentlight isn\'t connected', 'It can\'t reach its server, so new emails can\'t be tracked. Check your internet connection. Sentlight will keep trying.', 'Try again'],
  };
  let problemHidden = null; // The problem someone chose Later for. It shows again if the problem changes or comes back.

  /** A connection problem matters more than an update. */
  function showStatus() {
    const content = PROBLEMS[state.problem];
    if (!content || problemHidden === state.problem) return showUpdate(content ? null : state.update);
    const [title, text, action] = content;
    const { problem } = state;
    showBanner({
      key: `problem:${problem}`, important: true, title, text,
      buttons: [
        ['Later', () => { problemHidden = problem; showStatus(); }],
        [action, () => {
          call('reconnect').catch((err) => notify(err.message)).finally(() => { refreshState().then(refreshMessages); });
        }],
      ],
    });
  }

  /** A reminder that never blocks Gmail, takes focus or covers an email being written. */
  let updateBanner = null;
  let savingChoice = false; // Stops a refresh from showing the banner again before the choice is saved.
  function showUpdate(update) {
    if (update && savingChoice) return;
    const choice = (type) => () => {
      savingChoice = true;
      showBanner(null);
      call(type)
        .catch((err) => notify(err.message))
        .finally(() => { savingChoice = false; refreshState(); });
    };
    showBanner(update && {
      key: `${update.version}:${update.important}:${update.notes}`,
      important: update.important,
      title: update.important ? 'Important: update Sentlight' : 'Sentlight update ready',
      text: `${update.important ? 'This update includes an important fix. ' : ''}${update.notes}`,
      buttons: [['Later', choice('hideUpdate')], ['Update', choice('openUpdateSteps')]],
    });
  }

  /** Shown as soon as this copy stops working, so people find out before they press Send. */
  let staleHidden = false;
  function showStale() {
    if (staleHidden) return;
    showBanner({
      key: 'stale',
      title: 'Refresh Gmail to keep tracking',
      text: 'Sentlight was updated or turned off. If you\'re writing an email, wait for Gmail to save your draft first.',
      buttons: [
        ['Later', () => { staleHidden = true; showBanner(null); }],
        ['Refresh Gmail', () => location.reload()],
      ],
    });
  }

  /** The last button is the main one. */
  function showBanner(content) {
    if ((content?.key ?? '') === (updateBanner?.key ?? '') && (!content || updateBanner.node.isConnected)) return;
    updateBanner?.node.remove();
    updateBanner = null;
    if (!content || !document.body) return;

    const banner = document.createElement('section');
    banner.className = `slt-update${content.important ? ' slt-important' : ''}`;
    banner.setAttribute('aria-label', 'Sentlight');
    const title = document.createElement('strong');
    title.textContent = content.title;
    const text = document.createElement('p');
    text.textContent = content.text;
    const row = document.createElement('div');
    content.buttons.forEach(([label, action], i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      if (i === content.buttons.length - 1) b.className = 'slt-primary';
      b.addEventListener('click', action);
      row.append(b);
    });
    // Stop Gmail's keyboard shortcuts from reacting to keys pressed here.
    for (const type of ['keydown', 'keypress', 'keyup']) banner.addEventListener(type, (e) => e.stopPropagation());
    banner.append(title, text, row);
    document.body.append(banner);
    updateBanner = { key: content.key, node: banner };
  }

  const ask = async (title, text) =>
    await choose(title, text, { choices: [EDIT, PLAIN], primary: EDIT.value }) === PLAIN.value;

  /** Shows every address found, so a wrong one is noticed before anything is tracked. */
  const askGroup = (recipients) => choose(`Track this email to ${recipients.length} people?`,
    "Everyone gets the same email, so you'll see likely opens and clicks, but not who they came from. It hasn't been sent.",
    { items: recipients, choices: [EDIT, PLAIN, { label: 'Track as a group', value: 'group' }], primary: 'group' });

  function replaySend(button) {
    bypass.add(button);
    try {
      const options = { bubbles: true, cancelable: true, composed: true, view: window, button: 0 };
      button.dispatchEvent(new PointerEvent('pointerdown', options));
      button.dispatchEvent(new MouseEvent('mousedown', options));
      button.dispatchEvent(new PointerEvent('pointerup', options));
      button.dispatchEvent(new MouseEvent('mouseup', options));
      button.dispatchEvent(new MouseEvent('click', options));
    } finally {
      bypass.delete(button);
    }
  }

  /** Gmail removes or hides the editor once it accepts the email. */
  function waitForClose(body) {
    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const closed = !body.isConnected || body.getClientRects().length === 0;
        if (closed || Date.now() - started > CLOSE_TIMEOUT) {
          clearInterval(timer);
          resolve(closed);
        }
      }, 100);
    });
  }

  const isOn = (body) => state.configured && (choices.get(body) ?? Boolean(state.settings.trackByDefault));

  async function sendCompose(compose) {
    const { body, button } = compose;
    if (busy.has(body)) return;
    busy.add(body);
    let undo = null;
    let prepared = null;
    let neverTrack = false;
    try {
      try {
        await clean(body);
        if (isOn(body)) {
          const recipients = readRecipients(compose);
          let track = true;
          let anchors = [];
          let hrefs = [];
          neverTrack = Boolean(recipients?.length) && await call('checkNeverTrack', { recipients });
          if (neverTrack) {
            track = false;
          } else if (!recipients?.length || recipients.length > MAX_RECIPIENTS) {
            const reason = recipients?.length
              ? `Group tracking works with up to ${MAX_RECIPIENTS} recipients, and this email has ${recipients.length}.`
              : "Sentlight couldn't confirm every recipient. Contact groups can't be tracked, so add each address separately.";
            if (!await ask("This email can't be tracked", `${reason} It hasn't been sent.`)) return;
            track = false;
          } else if (recipients.length > 1) {
            const choice = await askGroup(recipients);
            if (choice === EDIT.value) return;
            track = choice === 'group';
          }
          if (track) {
            anchors = trackableLinks(body);
            hrefs = anchors.map((a) => a.getAttribute('href'));
            const subject = compose.root.querySelector(GMAIL.subject)?.value ?? '';
            prepared = await call('prepare', { recipients, subject, links: hrefs });
            if (prepared.neverTrack) {
              neverTrack = true;
              prepared = null;
            }
          }
          if (prepared) {
            // Recognise a new address before adding it, so Undo works for the first email that uses it.
            await refreshState();

            // The email may have been edited while the server was responding.
            const current = readRecipients(compose);
            const same = current?.join() === recipients.join() &&
              anchors.every((a, i) => body.contains(a) && a.getAttribute('href') === hrefs[i]);
            if (!body.isConnected || !same) throw new Error('The email changed while tracking was being added.');
            undo = applyTracking(body, anchors, prepared);
          }
        }
      } catch (err) {
        if (prepared) call('restore', { linkTokens: [], discard: [prepared.pixelToken] }).catch(() => {});
        prepared = null;
        if (!body.isConnected) return;
        if (isStale()) showStale();
        else {
          problemHidden = null; // It's affecting an email now, so show it again.
          refreshState();
        }
        const title = isStale() ? 'Refresh Gmail to keep tracking' : "Tracking couldn't be added";
        if (!await ask(title, `${err.message} Your email hasn't been sent.`)) return;
      }

      if (!body.isConnected || !button.isConnected) return;
      const sentAt = Date.now();
      replaySend(button);
      if (!prepared) {
        if (neverTrack && await waitForClose(body)) notify('Sent without tracking, because someone is on a Never track list.');
        return;
      }

      if (await waitForClose(body)) {
        call('sent', { id: prepared.id, sentAt, account: prepared.account }).catch(() => {});
      } else {
        // Gmail kept the email open, for example because an address was invalid.
        undo();
        notify("Gmail hasn't sent this email, so tracking was removed. Check for a message from Gmail, then try again.");
        call('restore', { linkTokens: [], discard: [prepared.pixelToken] }).catch(() => {});
      }
    } finally {
      busy.delete(body);
    }
  }

  // Never send silently without tracking just because Gmail's layout isn't recognised.
  const asking = new WeakSet();
  const expectsTracking = () => state.configured && Boolean(state.settings.trackByDefault);
  async function sendUnrecognised(button) {
    if (asking.has(button)) return;
    asking.add(button);
    try {
      const send = await ask("This email can't be tracked",
        "Sentlight doesn't recognise this Gmail window, so it can't add tracking. Your email hasn't been sent.");
      if (send && button.isConnected) replaySend(button);
    } finally {
      asking.delete(button);
    }
  }

  function shouldIntercept(compose) {
    if (!compose) return false;
    if (busy.has(compose.body) || isOn(compose.body)) return true;
    const { pixels, links } = findMarkers(compose.body);
    return pixels.length + links.length > 0;
  }

  function block(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onPointer(event) {
    const button = event.target instanceof Element ? event.target.closest(GMAIL.send) : null;
    if (!button || bypass.has(button) || event.button > 0) return;
    const compose = composeFrom(button);
    if (!compose || compose.button !== button) {
      if (!button.matches(GMAIL.sendOnly) || !expectsTracking()) return;
      block(event);
      if (event.type === 'click') sendUnrecognised(button);
      return;
    }
    if (!shouldIntercept(compose)) return;
    block(event);
    if (event.type === 'click') sendCompose(compose);
  }
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    window.addEventListener(type, onPointer, true);
  }

  /** The Send button closest to this element, but only if there's no doubt which one it is. */
  function nearestSend(node) {
    for (let root = node; root && root !== document.body; root = root.parentElement) {
      const buttons = root.querySelectorAll(GMAIL.sendOnly);
      if (buttons.length) return buttons.length === 1 ? buttons[0] : null;
    }
    return null;
  }

  // Keys are followed through keyup, because Gmail's buttons can react to either event.
  let heldKey = null;
  window.addEventListener('keydown', (event) => {
    if (!(event.target instanceof Element) || event.isComposing) return;
    const onButton = event.target.closest(GMAIL.send) && ['Enter', ' '].includes(event.key);
    const shortcut = event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey;
    if (!onButton && !shortcut) return;
    const compose = composeFrom(event.target);
    // In another text box, such as Gemini's, the shortcut isn't for sending this email.
    const editor = event.target.closest('[contenteditable="true"]');
    if (editor && compose && editor !== compose.body) return;
    if (!compose) {
      // Without a recognised editor, only act inside the box Gmail labels as the message.
      if (editor && !/message body/i.test(editor.getAttribute('aria-label') ?? '')) return;
      const button = event.target.closest(GMAIL.send) ?? nearestSend(event.target);
      if (!button?.matches(GMAIL.sendOnly) || !expectsTracking()) return;
      block(event);
      heldKey = event.key;
      if (!event.repeat) sendUnrecognised(button);
      return;
    }
    if (!shouldIntercept(compose)) return;
    block(event);
    heldKey = event.key;
    if (!event.repeat) sendCompose(compose);
  }, true);
  for (const type of ['keypress', 'keyup']) {
    window.addEventListener(type, (event) => {
      if (!heldKey || event.key !== heldKey) return;
      block(event);
      if (type === 'keyup') heldKey = null;
    }, true);
  }
  window.addEventListener('blur', () => { heldKey = null; });

  // ---------- Compose switch, own views and Sent labels ----------

  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

  function addToggle({ root, body, button }) {
    let toggle = root.querySelector('.slt-toggle');
    if (!toggle) {
      toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'slt-toggle';
      toggle.setAttribute('role', 'switch');
      toggle.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!state.configured) {
          call('openDashboard').catch(() => {});
          return;
        }
        choices.set(body, !isOn(body));
        scan();
      });
      const cell = button.closest('td');
      if (cell && root.contains(cell)) {
        const holder = document.createElement('td');
        holder.className = 'slt-cell';
        holder.append(toggle);
        cell.after(holder);
      } else {
        button.parentElement.after(toggle);
      }
    }
    const on = isOn(body);
    if (toggle.getAttribute('aria-checked') !== String(on)) toggle.setAttribute('aria-checked', String(on));
    const problem = on && Boolean(PROBLEMS[state.problem]);
    setText(toggle, !state.configured ? 'Set up tracking' : problem ? 'Not connected' : `Tracking ${on ? 'on' : 'off'}`);
    if (toggle.classList.contains('slt-problem') !== problem) toggle.classList.toggle('slt-problem', problem);
    const help = problem ? 'This email can\'t be tracked until Sentlight reconnects. Select to turn tracking off for this email' : '';
    if (toggle.title !== help) toggle.title = help;
  }

  function reportOwnViews() {
    for (const img of trackingImages()) {
      if (reported.has(img) || img.closest('[contenteditable="true"]')) continue;
      const pixelToken = tokenFrom(img.getAttribute('src'), 'o');
      if (!pixelToken) continue;
      reported.add(img);
      call('selfView', { pixelToken }).catch(() => reported.delete(img));
    }
  }

  function onOwnLink(event) {
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!anchor || anchor.closest('[contenteditable="true"]')) return;
    const linkToken = tokenFrom(anchor.getAttribute('href'), 'c');
    if (linkToken) call('selfView', { linkToken }).catch(() => {});
  }
  window.addEventListener('click', onOwnLink, true);
  window.addEventListener('auxclick', onOwnLink, true);

  const normalise = (subject) => (subject || '').replace(/^(\s*(re|fwd?):\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
  let messages = [];

  // ---------- Check marks and hover card ----------

  const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const badgeMessages = new WeakMap(); // badge -> the tracked emails it describes
  const times = (n) => (n === 1 ? 'once' : `${n} times`);

  const isGroup = (m) => m.recipients.length > 1;

  function summary(m) {
    if (m.opens) return `Likely opened ${times(m.opens)}`;
    if (m.clicks) return `Link clicked ${times(m.clicks)}`;
    if (m.possibleOpens) return `Possibly opened ${times(m.possibleOpens)}`;
    return 'No open detected';
  }

  /** Blue needs real evidence. Marking a reply yourself doesn't count as an open. */
  function checkState(m) {
    if (m.opens || m.clicks) return 'read';
    return m.possibleOpens ? 'maybe' : 'unread';
  }

  function node(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function checkIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 22 14');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of ['M1.5 7.5 5.5 11.5 14 2.5', 'M10 10.5 11 11.5 19.5 2.5']) {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  let card = null;
  let cardBadge = null;
  let cardTimer = null;

  function hideCard() {
    clearTimeout(cardTimer);
    cardBadge?.removeAttribute('aria-describedby');
    card?.remove();
    card = null;
    cardBadge = null;
  }

  // A short delay lets the pointer move from the check marks onto the card.
  function hideCardSoon() {
    clearTimeout(cardTimer);
    cardTimer = setTimeout(hideCard, 200);
  }

  function fillCard(list) {
    const parts = [];
    if (list.length === 1) {
      const [m] = list;
      parts.push(node('strong', 'slt-card-title', summary(m)));
      if (isGroup(m)) {
        parts.push(node('p', '', `Sent as a group to ${m.recipients.length} people`));
        const people = node('p', 'slt-card-people', m.recipients.slice(0, 5).join(', '));
        if (m.recipients.length > 5) people.textContent += ` and ${m.recipients.length - 5} more`;
        parts.push(people);
      } else parts.push(node('p', '', `Sent to ${m.recipients[0]}`));
      parts.push(node('p', '', dateTime.format(m.sentAt)));
      const rows = node('ul');
      if (m.repliedAt) rows.append(cardRow(m.replyDetected ? 'Reply detected' : 'Marked as replied', m.repliedAt, 'read'));
      for (const e of m.recent) {
        const label = e.kind === 'click' ? 'Link clicked' : e.signal === 'likely' ? 'Likely opened' : 'Possibly opened';
        rows.append(cardRow(label, e.at, e.signal === 'likely' ? 'read' : 'maybe'));
      }
      if (rows.childElementCount) parts.push(rows);
      const earlier = m.activity - m.recent.length;
      if (earlier > 0) parts.push(node('p', '', `${earlier} earlier ${earlier === 1 ? 'event' : 'events'} in the dashboard`));
      parts.push(node('p', 'slt-card-note', isGroup(m)
        ? "Group tracking can't show who opened this email or how many people did. One person may have opened it several times, and no open detected doesn't mean unread"
        : checkState(m) === 'unread'
        ? "The email may still have been read, because some mail apps block tracking"
        : "Opens and clicks are estimates. If the email was forwarded, it may have been someone else"));
    } else {
      parts.push(node('strong', 'slt-card-title', `${list.length} tracked emails match`),
        node('p', '', 'They share a recipient and have the same subject'));
      const rows = node('ul');
      for (const m of list.slice(0, 5)) rows.append(cardRow(summary(m), m.sentAt, checkState(m), 'Sent '));
      parts.push(rows);
      if (list.length > 5) parts.push(node('p', '', `${list.length - 5} more in the dashboard`));
    }
    card.replaceChildren(...parts);
  }

  function cardRow(label, at, rowState, prefix = '') {
    const row = node('li', `slt-${rowState}`);
    row.append(node('span', '', label), node('time', '', prefix + dateTime.format(at)));
    return row;
  }

  function placeCard() {
    const anchor = cardBadge.getBoundingClientRect();
    const box = card.getBoundingClientRect();
    const below = anchor.bottom + 8;
    const top = below + box.height + 8 <= innerHeight ? below : anchor.top - box.height - 8;
    // Stay on screen even if the check marks are partly or fully out of view.
    card.style.top = `${Math.max(8, Math.min(top, innerHeight - box.height - 8))}px`;
    card.style.left = `${Math.max(8, Math.min(anchor.left, innerWidth - box.width - 8))}px`;
  }

  function showCard(badge) {
    clearTimeout(cardTimer);
    const list = badgeMessages.get(badge);
    if (!list?.length || cardBadge === badge) return;
    hideCard();
    cardBadge = badge;
    card = node('div', 'slt-card');
    card.id = 'slt-card';
    card.setAttribute('role', 'tooltip');
    card.addEventListener('pointerenter', () => clearTimeout(cardTimer));
    card.addEventListener('pointerleave', hideCardSoon);
    fillCard(list);
    document.body.append(card);
    badge.setAttribute('aria-describedby', card.id);
    placeCard();
  }

  window.addEventListener('scroll', (event) => { if (card && !card.contains(event.target)) hideCard(); }, true);
  window.addEventListener('resize', hideCard);
  window.addEventListener('hashchange', hideCard);
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !card) return;
    event.preventDefault();
    event.stopImmediatePropagation(); // Otherwise Gmail would handle Escape too.
    hideCard();
  }, true);

  function createBadge() {
    const badge = node('button');
    badge.type = 'button';
    badge.append(checkIcon(), node('span', 'slt-count'));
    badge.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      hideCard();
      call('openDashboard', { id: badge.dataset.id }).catch(() => {});
    });
    for (const type of ['mousedown', 'mouseup', 'keydown']) badge.addEventListener(type, (e) => e.stopPropagation());
    badge.addEventListener('pointerenter', () => showCard(badge));
    badge.addEventListener('pointerleave', hideCardSoon);
    badge.addEventListener('focus', () => showCard(badge));
    badge.addEventListener('blur', hideCardSoon);
    return badge;
  }

  /** Adds, updates or removes the check marks next to `target`. Only changes what's different. */
  function updateBadge(host, target, matches) {
    let badge = host.querySelector('.slt-status');
    if (!matches.length) {
      if (badge && badge === cardBadge) hideCard();
      badge?.remove();
      return;
    }
    if (!badge) {
      badge = createBadge();
      badge.className = 'slt-status';
      target.before(badge);
    }
    // Several emails can share a person and subject. Show a count, not a guess.
    const single = matches.length === 1;
    const className = `slt-status slt-${single ? checkState(matches[0]) : 'several'}`;
    const id = single ? matches[0].id : '';
    const group = single && isGroup(matches[0]) ? `Group email to ${matches[0].recipients.length} people: ` : '';
    const label = single ? `${group}${summary(matches[0])}. Open in Sentlight` : `${matches.length} tracked emails match. Open Sentlight`;
    if (badge.className !== className) badge.className = className;
    if (badge.dataset.id !== id) badge.dataset.id = id;
    if (badge.getAttribute('aria-label') !== label) badge.setAttribute('aria-label', label);
    setText(badge.querySelector('.slt-count'), single ? '' : String(matches.length));
    const changedData = JSON.stringify(badgeMessages.get(badge)) !== JSON.stringify(matches);
    badgeMessages.set(badge, matches);
    if (changedData && badge === cardBadge) {
      fillCard(matches);
      placeCard();
    }
  }

  function labelRows() {
    if (!location.hash.startsWith('#sent')) return;
    for (const row of document.querySelectorAll(GMAIL.row)) {
      const subjectNode = row.querySelector(GMAIL.rowSubject);
      if (!subjectNode) continue;
      const people = new Set([...row.querySelectorAll('[email]')].map((n) => n.getAttribute('email').toLowerCase()));
      const subject = normalise(subjectNode.textContent);
      updateBadge(row, subjectNode, messages.filter((m) => m.recipients.some((email) => people.has(email)) &&
        (normalise(m.subject) || '(no subject)') === (subject || '(no subject)')));
    }
  }

  /** Tracking images in displayed emails, including copies quoted in replies, but not in emails being written. */
  const shownImages = () => trackingImages().filter((img) => !img.closest('[contenteditable="true"]'));

  // ---------- Replies ----------

  // Missing a real reply is better than stopping a reminder because of an automatic one.
  const AUTOMATIC = new RegExp([
    'out of (the )?office', 'out-of-office', 'automatic reply', 'auto-?reply', 'auto-?response', 'automated (reply|response|message)',
    'away from (the office|my desk|my e-?mail)', 'on ((annual|medical|maternity|paternity|parental|sick) )?leave\\b',
    'on (vacation|holiday)', '(limited|no) access to (my )?e-?mail', "(don't|do not) reply to this", 'delivery (status|failure|has failed)',
    'no longer (with|works? (at|for))', 'your (email|message) has been received', 'ticket (number|id|#)',
  ].join('|'), 'i');

  /** Gmail's page title ends with the signed-in account, such as "Subject - you@example.com - Gmail". */
  const signedInEmail = () => document.title.match(EMAIL)?.at(-1)?.toLowerCase() ?? null;

  /** Only used here to check for automatic replies. This text is never sent anywhere. */
  function isAutomatic(email) {
    const body = email.querySelector(GMAIL.openText);
    if (!body) return true; // Can't check, so don't count it.
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let text = '';
    while (walker.nextNode() && text.length < 1500) {
      if (!walker.currentNode.parentElement.closest(GMAIL.quote)) text += ` ${walker.currentNode.data}`;
    }
    const subject = [...document.querySelectorAll(GMAIL.openSubject)].map((node) => node.textContent).join(' ');
    return AUTOMATIC.test(`${subject} ${text}`.replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' '));
  }

  const detected = new Set();
  /**
   * Counts a reply only when an email from a recipient either quotes the tracked email,
   * or comes after it in the same conversation.
   */
  function detectReplies() {
    const me = signedInEmail();
    const waiting = new Map(messages.filter((m) => !m.repliedAt && !detected.has(m.id)).map((m) => [m.pixelToken, m]));
    if (!me || !state.configured || !waiting.size) return;

    const sentEarlier = new Map(); // conversation -> tracked emails already shown in it
    const images = new Map(); // displayed email -> its tracking images
    for (const img of shownImages()) {
      const email = img.closest(GMAIL.openEmail);
      if (email) images.set(email, [...(images.get(email) ?? []), img]);
    }
    for (const email of document.querySelectorAll(GMAIL.openEmail)) {
      if (!email.getClientRects().length) continue; // Part of another conversation that Gmail has hidden
      const sender = email.querySelector(GMAIL.openSender)?.getAttribute('email')?.toLowerCase();
      if (!sender) continue;
      const conversation = email.closest(GMAIL.conversation);
      const earlier = sentEarlier.get(conversation) ?? [];
      const found = (images.get(email) ?? []).map((img) => ({
        m: waiting.get(tokenFrom(img.getAttribute('src'), 'o')), quoted: Boolean(img.closest(GMAIL.quote)),
      })).filter(({ m }) => m);

      if (sender === me) {
        // Without a clear conversation, the order of emails on the page doesn't mean anything.
        if (conversation) sentEarlier.set(conversation, [...earlier, ...found.filter((f) => !f.quoted).map((f) => f.m)]);
        continue;
      }
      const answered = [...earlier, ...found.filter((f) => f.quoted).map((f) => f.m)]
        .filter((m) => m.recipients.includes(sender) && !detected.has(m.id));
      if (!answered.length || isAutomatic(email)) continue;
      for (const m of answered) {
        detected.add(m.id);
        call('replyDetected', { id: m.id }).then(refreshMessages, () => {
          // Try again later, but not on every scan.
          setTimeout(() => detected.delete(m.id), 60_000);
        });
      }
    }
  }

  /** Inside an opened email, the tracking image identifies the exact message. */
  function labelOpenEmails() {
    for (const img of shownImages()) {
      // Load once per image. Later updates use the regular refresh, even if the server is offline.
      if (!loaded.has(img)) {
        loaded.add(img);
        refreshMessages();
      }
      if (img.closest(GMAIL.quote)) continue;
      const host = img.closest(GMAIL.openEmail);
      const target = host?.querySelector(GMAIL.openDate);
      const token = tokenFrom(img.getAttribute('src'), 'o');
      if (target && token) updateBadge(host, target, messages.filter((m) => m.pixelToken === token));
    }
  }

  function scan() {
    const current = new Set();
    for (const body of document.querySelectorAll(GMAIL.body)) {
      const compose = composeFrom(body);
      if (!compose) continue;
      addToggle(compose);
      current.add(compose.root.querySelector('.slt-toggle'));
      const { pixels } = findMarkers(body);
      if (pixels.length && !busy.has(body) && !cleaning.has(body)) {
        // Also covers Undo. If this fails, cleanup runs again before sending.
        cleaning.add(body);
        clean(body).catch(() => {}).finally(() => setTimeout(() => cleaning.delete(body), 5000));
      }
    }
    if (isStale()) showStale();
    // Never leave "Tracking on" showing if the window is no longer recognised.
    for (const toggle of document.querySelectorAll('.slt-toggle')) {
      const lost = !current.has(toggle);
      if (toggle.disabled !== lost) toggle.disabled = lost;
      if (!lost) continue;
      if (toggle.getAttribute('aria-checked') !== 'false') toggle.setAttribute('aria-checked', 'false');
      if (toggle.classList.contains('slt-problem')) toggle.classList.remove('slt-problem');
      if (toggle.title) toggle.title = '';
      setText(toggle, "Can't track");
    }
    reportOwnViews();
    labelRows();
    labelOpenEmails();
    detectReplies();
    if (cardBadge && !cardBadge.isConnected) hideCard();
  }

  let timer = null;
  function scheduleScan() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; scan(); }, 250);
  }

  async function refreshMessages() {
    if (document.hidden || !state.configured) return;
    if (!location.hash.startsWith('#sent') && !shownImages().length) return;
    try { messages = await call('list'); } catch { /* Keep the last known labels. */ }
    scheduleScan();
  }

  async function refresh() {
    await refreshState();
    scheduleScan();
    refreshMessages();
  }

  new MutationObserver(scheduleScan).observe(document, { childList: true, subtree: true });
  window.addEventListener('hashchange', refreshMessages);
  window.addEventListener('focus', refresh);
  setInterval(refresh, 30_000);
  refresh();
})();
