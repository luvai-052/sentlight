(async () => {
  const stage = document.getElementById('stage');
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const check = (value, label) => { if (!value) throw new Error(label); };
  async function until(fn, label, ms = 4000) {
    for (const end = Date.now() + ms; Date.now() < end; await wait(50)) {
      const value = await fn();
      if (value) return value;
    }
    throw new Error(`Timed out: ${label}`);
  }
  const server = async (path) => (await realFetch(path, { headers: { Authorization: `Bearer ${mock.data.token}` } })).json();
  const find = async (subject) => (await server('/api/messages')).messages.find((m) => m.subject === subject);

  let sent = [];
  let events = [];

  /** Copies the structure the extension relies on, and sends on click or Cmd/Ctrl+Enter. */
  const GEMINI = `<tr><td><div class="YfAtle"><div class="Pv5YRd" contenteditable="true" role="textbox"
    aria-label="Describe your message" tabindex="0"></div></div></td></tr>`;
  function compose({ subject, to = ['sam@example.com'], html = 'Hello', rejects = false, gemini = true }) {
    const root = document.createElement('div');
    root.className = 'compose';
    // From real Gmail (1 Dec 2026): the editor, Gemini's box and Send share a table, below the recipients and subject.
    root.innerHTML = `<div class="anm" name="to" aria-label="To"></div><div class="anm" name="cc"></div><div class="anm" name="bcc"></div>
      <input class="aoT" name="subjectbox"><input type="hidden" name="from"><input type="hidden" name="subject">
      <table><tbody>
        <tr><td class="Ap"><div class="aO7"><div class="Am aiL Al editable LW-avf" contenteditable="true" role="textbox"
          g_editable="true" aria-label="Message Body" aria-multiline="true" tabindex="1"></div></div></td></tr>
        ${gemini ? GEMINI : ''}
        <tr><td><div role="button" tabindex="0" class="T-I J-J5-Ji aoO v7 T-I-atl" data-tooltip="Send \u202a(⌘Enter)\u202c">Send</div></td>
          <td><div role="listbox"><div class="J-J5-Ji J-Z-M-I-Jm" role="option">Sans Serif</div></div></td></tr>
      </tbody></table>`;
    for (const person of to) {
      const chip = document.createElement('div');
      chip.setAttribute('role', 'option');
      if (person.includes('@')) chip.setAttribute('data-hovercard-id', person);
      chip.textContent = person;
      root.querySelector('[name="to"]').append(chip);
    }
    root.querySelector('[name="subjectbox"]').value = subject;
    const body = root.querySelector('[g_editable]');
    body.innerHTML = html;
    const button = root.querySelector('.aoO');
    const gmailSend = () => {
      sent.push({ subject, html: body.innerHTML });
      if (!rejects) root.remove();
    };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) button.addEventListener(type, () => events.push(type));
    button.addEventListener('click', gmailSend);
    root.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) gmailSend(); });
    stage.append(root);
    return { root, body, button };
  }

  function press(button) {
    const options = { bubbles: true, cancelable: true, button: 0 };
    button.dispatchEvent(new PointerEvent('pointerdown', options));
    button.dispatchEvent(new MouseEvent('mousedown', options));
    button.dispatchEvent(new PointerEvent('pointerup', options));
    button.dispatchEvent(new MouseEvent('mouseup', options));
    button.dispatchEvent(new MouseEvent('click', options));
  }
  const dialog = () => document.querySelector('.slt-dialog');
  const choose = (label) => [...dialog().querySelectorAll('button')].find((b) => b.textContent === label).click();
  const firstSent = () => until(() => sent[0], 'email sent');
  const parse = (html) => new DOMParser().parseFromString(html, 'text/html');

  const tests = {
    'Switch appears and turns tracking off': async () => {
      const c = compose({ subject: 'off' });
      const toggle = await until(() => c.root.querySelector('.slt-toggle'), 'switch');
      check(toggle.textContent === 'Tracking on', 'on by default');
      toggle.click();
      check(toggle.getAttribute('aria-checked') === 'false', 'off after click');
      press(c.button);
      check(sent.length === 1 && sent[0].html === 'Hello', 'sent unchanged');
    },
    'Tracked email is sent once, with an image, notice and tracked link': async () => {
      const c = compose({ subject: 'tracked', html: '<p>Hi <a href="https://example.com/a?x=1&amp;y=2">our plan</a></p>' });
      press(c.button);
      press(c.button);
      check(sent.length === 0, 'waits for tracking');
      const doc = parse((await firstSent()).html);
      await wait(400);
      check(sent.length === 1, 'double click sends once');
      check(events.join() === 'pointerdown,mousedown,pointerup,mouseup', 'one full press reaches Gmail');
      check(doc.querySelectorAll('img[src*="/o/"]').length === 1, 'one image');
      check(doc.querySelector('a').href.startsWith(`${location.origin}/c/`), 'link tracked');
      check(doc.body.textContent.includes('This email uses open and link tracking.'), 'notice');
      const m = await until(() => find('tracked'), 'recorded as sent');
      check(m.recipient === 'sam@example.com' && m.status === 'sent', 'correct record with no false open');
    },
    'Cmd+Enter is tracked and sent once': async () => {
      const c = compose({ subject: 'keyboard' });
      c.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      c.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
      check((await firstSent()).html.includes('/o/'), 'tracked');
      await wait(300);
      check(sent.length === 1, 'sent once');
    },
    'Quoted links, visible addresses and other link types are unchanged': async () => {
      const c = compose({
        subject: 'links',
        html: '<a href="https://example.com/v">https://example.com/v</a> <a href="mailto:a@example.com">Mail</a> ' +
          '<a href="https://example.com/t">Text</a><div class="gmail_quote"><a href="https://example.com/q">Quoted</a></div>',
      });
      press(c.button);
      const doc = parse((await firstSent()).html);
      const hrefs = [...doc.querySelectorAll('a')].map((a) => a.getAttribute('href'));
      check(hrefs[0] === 'https://example.com/v' && hrefs[1] === 'mailto:a@example.com' && hrefs[3] === 'https://example.com/q', 'unchanged');
      check(hrefs[2].includes('/c/'), 'text link tracked');
      const order = doc.querySelector('img').compareDocumentPosition(doc.querySelector('.gmail_quote'));
      check(order & Node.DOCUMENT_POSITION_FOLLOWING, 'image is above the quote');
    },
    'Several recipients: lists everyone, and nothing happens until a choice is made': async () => {
      const c = compose({ subject: 'many', to: ['b@example.com', 'a@example.com'] });
      press(c.button);
      await until(dialog, 'dialog');
      check(dialog().querySelector('h2').textContent === 'Track this email to 2 people?', 'title');
      check([...dialog().querySelectorAll('li')].map((n) => n.textContent).join() === 'a@example.com,b@example.com', 'every address');
      check(dialog().textContent.includes('but not who they came from'), 'explains the limit');
      check([...dialog().querySelectorAll('button')].map((n) => n.textContent).join('|') ===
        'Keep editing|Send without tracking|Track as a group', 'three choices');
      check(document.activeElement.textContent === 'Keep editing', 'the safe choice has focus');
      check(sent.length === 0, 'not sent yet');
      choose('Keep editing');
      await wait(200);
      check(sent.length === 0 && c.body.innerHTML === 'Hello', 'still editing, unchanged');
      press(c.button);
      await until(dialog, 'second dialog');
      dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
      await wait(200);
      check(sent.length === 0 && !dialog(), 'Escape means Keep editing');
      press(c.button);
      await until(dialog, 'third dialog');
      choose('Send without tracking');
      check((await firstSent()).html === 'Hello', 'sent untracked');
      await wait(300);
      check(!await find('many'), 'not recorded');
    },
    'Track as a group: one email with one image, recorded for everyone': async () => {
      const c = compose({ subject: 'group', to: ['sam@example.com'], html: '<a href="https://example.com/g">Agenda</a>' });
      // Cc and Bcc count too.
      for (const [field, email] of [['cc', 'cc@example.com'], ['bcc', 'bcc@example.com']]) {
        c.root.querySelector(`[name="${field}"]`).innerHTML = `<div role="option" data-hovercard-id="${email}"></div>`;
      }
      press(c.button);
      await until(dialog, 'dialog');
      choose('Track as a group');
      const doc = parse((await firstSent()).html);
      await wait(400);
      check(sent.length === 1, 'one email');
      check(doc.querySelectorAll('img[src*="/o/"]').length === 1 && doc.querySelector('a').href.includes('/c/'), 'one image and a tracked link');
      check(!doc.body.innerHTML.includes('bcc@example.com'), 'the email never reveals Bcc');
      const m = await until(() => find('group'), 'recorded');
      check(m.recipients.join() === 'bcc@example.com,cc@example.com,sam@example.com', m.recipients.join());
    },
    'Group recipients changed at the last moment: asks again instead of recording the wrong people': async () => {
      const c = compose({ subject: 'group edited', to: ['a@example.com', 'b@example.com'] });
      const original = window.fetch;
      window.fetch = async (url, options) => {
        const response = await original(url, options);
        if (options?.method === 'POST' && String(url).endsWith('/api/messages')) {
          c.root.querySelector('[role="option"]').setAttribute('data-hovercard-id', 'c@example.com');
        }
        return response;
      };
      try {
        press(c.button);
        await until(dialog, 'dialog');
        choose('Track as a group');
        await until(() => dialog()?.textContent.includes('The email changed'), 'second dialog');
        check(sent.length === 0 && !c.body.querySelector('img'), 'not sent or tracked');
        choose('Keep editing');
      } finally {
        window.fetch = original;
      }
    },
    'A website without group tracking refuses the email, and it is not sent': async () => {
      const original = window.fetch;
      let body;
      window.fetch = async (url, options) => {
        if (options?.method !== 'POST' || !String(url).endsWith('/api/messages')) return original(url, options);
        body = JSON.parse(options.body);
        // The old website's rule.
        return typeof body.recipient === 'string' ? original(url, options)
          : new Response(JSON.stringify({ error: 'Enter one valid recipient' }), { status: 400 });
      };
      try {
        const c = compose({ subject: 'old website', to: ['a@example.com', 'b@example.com'] });
        press(c.button);
        await until(dialog, 'dialog');
        choose('Track as a group');
        await until(() => dialog()?.textContent.includes("Tracking couldn't be added"), 'explanation');
        check(!('recipient' in body) && body.recipients.length === 2, 'never sent as one person');
        check(sent.length === 0, 'not sent');
        choose('Keep editing');
        const one = compose({ subject: 'one person, old website' });
        press(one.button);
        check((await firstSent()).html.includes('/o/') && !('recipients' in body), 'one-person emails still work');
      } finally {
        window.fetch = original;
      }
    },
    'More than 50 recipients, or a contact group among them, cannot be tracked': async () => {
      const many = Array.from({ length: 51 }, (_, i) => `person${i}@example.com`);
      for (const [to, text] of [[many, 'up to 50 recipients'], [['a@example.com', 'b@example.com', 'Team list'], 'Contact groups']]) {
        const c = compose({ subject: 'too many', to });
        press(c.button);
        await until(dialog, 'dialog');
        check(dialog().textContent.includes(text), text);
        check(![...dialog().querySelectorAll('button')].some((b) => b.textContent === 'Track as a group'), 'no group choice');
        choose('Keep editing');
        await wait(100);
        c.root.remove();
      }
      check(sent.length === 0, 'nothing sent');
    },
    'Contact groups and missing recipients are not tracked': async () => {
      for (const to of [['Team list'], ['a@example.com', 'Team list'], []]) {
        const c = compose({ subject: 'unsure', to });
        press(c.button);
        await until(dialog, 'dialog');
        choose('Keep editing');
        await wait(100);
        c.root.remove();
      }
      check(sent.length === 0, 'nothing sent');
    },
    'Server offline: asks before sending without tracking': async () => {
      mock.offline = true;
      const c = compose({ subject: 'offline', html: '<a href="https://example.com/">Text</a>' });
      press(c.button);
      await until(dialog, 'dialog');
      check(sent.length === 0, 'not sent yet');
      choose('Send without tracking');
      check((await firstSent()).html === '<a href="https://example.com/">Text</a>', 'unchanged');
    },
    'Email edited while waiting: not tracked against the wrong person': async () => {
      const c = compose({ subject: 'edited' });
      const original = window.fetch;
      let changedDuringRequest = false;
      window.fetch = async (url, options) => {
        const response = await original(url, options);
        if (options?.method === 'POST' && String(url).endsWith('/api/messages')) {
          c.root.querySelector('[role="option"]').setAttribute('data-hovercard-id', 'other@example.com');
          changedDuringRequest = true;
        }
        return response;
      };
      try {
        press(c.button);
        await until(dialog, 'dialog');
        check(changedDuringRequest, 'recipient changed during the request');
        check(sent.length === 0, 'not sent');
        choose('Keep editing');
        check(!c.body.querySelector('img'), 'no tracking added');
      } finally {
        window.fetch = original;
      }
    },
    'Send rejected by Gmail: original email is restored': async () => {
      const html = '<a href="https://example.com/r">Text</a>';
      const c = compose({ subject: 'rejected', html, rejects: true });
      press(c.button);
      check((await firstSent()).html.includes('/o/'), 'tracking was added');
      await until(() => c.body.innerHTML === html, 'restored', 8000);
      check(document.querySelector('.slt-toast')?.textContent.includes("hasn't sent this email"), 'explains what happened');
      check(!await find('rejected'), 'no record');
    },
    'Undo restores the email and removes its record': async () => {
      const c = compose({ subject: 'undo', html: '<a href="https://example.com/u">Text</a>' });
      press(c.button);
      const { html } = await firstSent();
      await until(() => find('undo'), 'recorded');
      const reopened = compose({ subject: 'undo', html });
      await until(() => !reopened.body.querySelector('img'), 'image removed');
      check(reopened.body.innerHTML === '<a href="https://example.com/u">Text</a>', 'original content restored');
      check(!await find('undo'), 'record removed');
    },
    'Failed sent report is saved and retried': async () => {
      const c = compose({ subject: 'retry' });
      c.button.addEventListener('click', () => { mock.offline = true; });
      press(c.button);
      await firstSent();
      await until(() => mock.data.outbox?.length === 1, 'saved for retry');
      mock.offline = false;
      await tick();
      check(mock.data.outbox.length === 0, 'retry queue cleared');
      check(await find('retry'), 'recorded');
    },
    'Your own view is not counted, including through a Gmail image address': async () => {
      const c = compose({ subject: 'own view' });
      press(c.button);
      const src = parse((await firstSent()).html).querySelector('img').src;
      const m = await until(() => find('own view'), 'recorded');
      await realFetch(src);
      const img = document.createElement('img');
      img.src = `data:image/gif;base64,R0lGODlhAQABAAAAACw=#${src}`;
      stage.append(img);
      await until(async () => (await server(`/api/messages/${m.id}`)).events
        .some((e) => e.reason.startsWith('You were viewing')), 'marked as your view');
      check((await find('own view')).status === 'sent', 'not counted');
    },
    'Sent list shows a status, or a count when the match is unclear': async () => {
      const [unique, repeat] = ['unique', 'repeat'];
      for (const subject of [unique, repeat, repeat]) {
        sent = [];
        const c = compose({ subject });
        press(c.button);
        await firstSent();
        await wait(400);
      }
      const table = document.createElement('table');
      for (const [email, subject] of [['sam@example.com', unique], ['sam@example.com', repeat], ['other@example.com', unique]]) {
        const row = table.insertRow();
        row.className = 'zA';
        row.innerHTML = '<td><span class="who"></span></td><td><span class="bog"></span></td>';
        row.querySelector('.who').setAttribute('email', email);
        row.querySelector('.bog').textContent = subject;
      }
      stage.append(table);
      location.hash = '#sent';
      const labels = await until(() => {
        const found = [...table.rows].map((r) => r.querySelector('.slt-status')?.getAttribute('aria-label').split('. ')[0] ?? '');
        return found[0] && found[1] ? found : null;
      }, 'labels');
      check(labels.join('|') === 'No open detected|2 tracked emails match|', labels.join('|'));
      check(table.rows[0].querySelector('.slt-status.slt-unread svg'), 'two grey checks');
      check(table.rows[1].querySelector('.slt-several .slt-count').textContent === '2', 'count for an unclear match');
      table.querySelector('.slt-status').click();
      await until(() => mock.tabs.at(-1)?.includes('/#'), 'dashboard link');
    },
    'Alerts: old activity stays quiet, and new activity alerts once': async () => {
      const original = window.fetch;
      let alerts = [{ key: 'old:open', type: 'open', recipient: 'a', subject: 'b' }];
      window.fetch = async () => new Response(JSON.stringify({ alerts }), { status: 200 });
      try {
        delete mock.data.seen;
        mock.notifications = [];
        await checkAlerts();
        check(mock.notifications.length === 0, 'old activity stays quiet');
        alerts = [...alerts, { key: 'new:click', type: 'click', recipient: 'a', subject: 'b' }];
        await checkAlerts();
        await checkAlerts();
        check(mock.notifications.join() === 'new:click', 'one new alert');
      } finally {
        window.fetch = original;
      }
    },
  };

  const signIn = async (email, password) => (await (await realFetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, client: 'extension' }),
  })).json()).token;
  const OWNER = ['owner@mock.example', 'mock-gmail-test-password'];
  mock.data.token = await signIn(...OWNER);
  window.dispatchEvent(new Event('focus'));

  // The mock server keeps its in-memory data between page loads, so start each run empty.
  for (const { id } of (await server('/api/messages')).messages) {
    await realFetch(`/api/messages/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${mock.data.token}` } });
  }
  /** Creates a teammate on the server and returns their connection details. */
  async function teammate() {
    const post = (path, body) => realFetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sentlight': '1' }, body: JSON.stringify(body),
    });
    const email = `teammate-${Date.now()}@mock.example`;
    await post('/api/login', { email: 'owner@mock.example', password: 'mock-gmail-test-password' });
    const { user } = await (await post('/api/users', { name: 'Teammate', email, password: 'temporary-password' })).json();
    await post('/api/login', { email, password: 'temporary-password' });
    await post('/api/me/password', { current: 'temporary-password', password: 'chosen-test-password' });
    await post('/api/logout', {});
    return { token: await signIn(email, 'chosen-test-password'), account: `${location.origin}#${user.id}` };
  }

  tests['Switching accounts keeps send reports, labels and alerts separate'] = async () => {
    const owner = { token: mock.data.token, account: mock.data.account };
    const other = await teammate();
    const original = window.fetch;
    try {
      // Save a send report while offline, then switch accounts before it is delivered.
      const c = compose({ subject: 'switch' });
      c.button.addEventListener('click', () => { mock.offline = true; });
      press(c.button);
      await firstSent();
      await until(() => mock.data.outbox?.length === 1, 'report saved');
      check(mock.data.outbox[0].account === owner.account, 'report belongs to the sender');
      mock.offline = false;
      Object.assign(mock.data, other);
      await flushOutbox();
      check(mock.data.outbox.length === 1, "report isn't lost under the teammate's account");
      Object.assign(mock.data, owner);
      await flushOutbox();
      check(mock.data.outbox.length === 0 && await find('switch'), 'report delivered for the sender');

      // Labels saved for one account must not appear for another.
      stale = true;
      check((await handlers.list()).some((m) => m.subject === 'switch'), 'sender sees their email');
      Object.assign(mock.data, other);
      check((await handlers.list()).length === 0, "teammate doesn't see it");

      // A late alert response must not affect the newly connected account.
      const alert = { key: 'private:open', type: 'open', recipient: 'a', subject: 'b' };
      mock.notifications = [];
      mock.data.seen = { account: owner.account, keys: [] };
      Object.assign(mock.data, owner);
      window.fetch = async () => {
        Object.assign(mock.data, other);
        return new Response(JSON.stringify({ alerts: [alert] }), { status: 200 });
      };
      await checkAlerts();
      check(mock.notifications.length === 0 && mock.data.seen.account === owner.account, 'late alerts dropped');
      await checkAlerts();
      check(mock.notifications.length === 0 && mock.data.seen.account === other.account, 'first check stays quiet');
    } finally {
      window.fetch = original;
      mock.offline = false;
      Object.assign(mock.data, owner);
      stale = true;
    }
  };

  tests['A sign-in that has ended: asks before sending'] = async () => {
    const { token } = mock.data;
    try {
      await chrome.storage.local.set({ token: 'x'.repeat(43) });
      const c = compose({ subject: 'ended sign-in' });
      const toggle = await until(() => c.root.querySelector('.slt-toggle'), 'switch');
      press(c.button);
      await until(dialog, 'dialog');
      check(sent.length === 0, 'not sent');
      check(dialog().textContent.includes('Your Sentlight sign-in has ended'), 'clear explanation');
      await until(() => toggle.textContent === 'Not connected', 'the switch shows it straight away');
      choose('Keep editing');
      await chrome.storage.local.set({ token });
      window.dispatchEvent(new Event('focus'));
      await until(() => toggle.textContent === 'Tracking on', 'recovers after signing in again');
    } finally {
      await chrome.storage.local.set({ token });
    }
  };

  tests["Gemini's box appearing later doesn't stop tracking"] = async () => {
    const c = compose({ subject: 'late gemini', gemini: false });
    const toggle = await until(() => c.root.querySelector('.slt-toggle'), 'switch');
    const holder = document.createElement('table');
    holder.innerHTML = GEMINI;
    c.body.closest('tr').after(holder.querySelector('tr'));
    await wait(500);
    check(c.root.querySelectorAll('[contenteditable="true"]').length === 2, 'two text boxes');
    check(toggle.textContent === 'Tracking on' && !toggle.disabled, 'still on');
    press(c.button);
    check((await firstSent()).html.includes('/o/'), 'tracked');
    await until(() => find('late gemini'), 'recorded');
  };

  tests["Cmd+Enter in Gemini's box never sends the email through Sentlight"] = async () => {
    for (const recognised of [true, false]) {
      const c = compose({ subject: 'gemini shortcut' });
      if (!recognised) c.body.removeAttribute('g_editable');
      const box = c.root.querySelector('[aria-label="Describe your message"]');
      let reachedGemini = 0;
      box.addEventListener('keydown', (e) => { reachedGemini += 1; e.stopPropagation(); });
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      await wait(700);
      check(reachedGemini === 1, 'Gemini receives the shortcut');
      check(sent.length === 0 && c.body.innerHTML === 'Hello' && !dialog(), 'email untouched');
      c.root.remove();
    }
  };

  tests['An unrecognised window asks first and never says Tracking on'] = async () => {
    const c = compose({ subject: 'unrecognised' });
    const toggle = await until(() => c.root.querySelector('.slt-toggle'), 'switch');
    // Gmail changes its layout while the window is open.
    c.body.removeAttribute('g_editable');
    stage.append(document.createElement('i'));
    await until(() => toggle.textContent === "Can't track", 'accurate switch');
    check(toggle.disabled && toggle.getAttribute('aria-checked') === 'false', 'switch is off');
    press(c.button);
    press(c.button);
    await until(dialog, 'dialog');
    check(sent.length === 0 && document.querySelectorAll('.slt-dialog').length === 1, 'asks once, before sending');
    choose('Keep editing');
    await wait(100);
    c.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
    c.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    await until(dialog, 'dialog for the shortcut');
    check(sent.length === 0, 'the shortcut asks too');
    choose('Send without tracking');
    check((await firstSent()).html === 'Hello', 'sent unchanged');
    await wait(200);
    check(sent.length === 1, 'sent once');
  };

  tests['Other Send buttons, and windows with tracking off by default, are left alone'] = async () => {
    const other = document.createElement('div');
    other.setAttribute('role', 'button');
    other.setAttribute('data-tooltip', 'Send feedback');
    let clicks = 0;
    other.addEventListener('click', () => { clicks += 1; });
    stage.append(other);
    press(other);
    check(clicks === 1 && !dialog(), 'unrelated button works');
    const { trackByDefault } = mock.data.settings;
    try {
      mock.data.settings.trackByDefault = false;
      window.dispatchEvent(new Event('focus'));
      await wait(400);
      const c = compose({ subject: 'off by default' });
      c.body.removeAttribute('g_editable');
      press(c.button);
      check(sent.length === 1 && !dialog(), 'sends normally');
    } finally {
      mock.data.settings.trackByDefault = trackByDefault;
      window.dispatchEvent(new Event('focus'));
      await wait(400);
    }
  };

  const OLD = 'https://old.example.com';
  /** Runs a test with these saved addresses, then restores the originals. */
  async function withAddresses(values, work) {
    const { baseUrl, baseUrls, addressesAt } = mock.data;
    const original = window.fetch;
    Object.assign(mock.data, values);
    window.dispatchEvent(new Event('focus'));
    await wait(400);
    try {
      await work(original);
    } finally {
      window.fetch = original;
      Object.assign(mock.data, { baseUrl, baseUrls, addressesAt });
      window.dispatchEvent(new Event('focus'));
      await wait(400);
    }
  }

  tests['Own views count for both addresses, but not for lookalikes'] = async () => {
    await withAddresses({ baseUrls: [location.origin, OLD] }, async (original) => {
      const reports = [];
      window.fetch = async (url, options) => {
        if (!String(url).endsWith('/api/self-view')) return original(url, options);
        reports.push(JSON.parse(options.body).pixelToken[0]);
        return new Response('{"ok":true}');
      };
      const sources = [[location.origin, 'N'], [OLD, 'O'], [`${OLD}.evil.example`, 'E'], ['https://other.example', 'X']];
      for (const [base, letter] of sources) {
        const img = document.createElement('img');
        img.src = `data:image/gif;base64,R0lGODlhAQABAAAAACw=#${base}/o/${letter.repeat(22)}.gif`;
        stage.append(img);
      }
      await until(() => reports.length >= 2, 'reports');
      await wait(600);
      check(reports.sort().join() === 'N,O', reports.join());
    });
  };

  tests['Undo restores an email that uses the other address'] = async () => {
    await withAddresses({ baseUrls: [location.origin, OLD] }, async () => {
      const c = compose({ subject: 'old undo', html: '<a href="https://example.com/o">Text</a>' });
      press(c.button);
      const { html } = await firstSent();
      await until(() => find('old undo'), 'recorded');
      const reopened = compose({ subject: 'old undo', html: html.replaceAll(location.origin, OLD) });
      check(reopened.body.innerHTML.includes(OLD), 'uses the other address');
      await until(() => !reopened.body.querySelector('img'), 'image removed');
      check(reopened.body.innerHTML === '<a href="https://example.com/o">Text</a>', 'original restored');
      check(!await find('old undo'), 'record removed');
    });
  };

  tests['The first email after an address change is recognised straight away, without signing in again'] = async () => {
    const NEW = 'https://new.example.com';
    // Saved by a version that only knew one address.
    await withAddresses({ baseUrl: location.origin, baseUrls: undefined }, async (original) => {
      const { token, account } = mock.data;
      window.fetch = async (url, options) => {
        const res = await original(url, options);
        if (options?.method !== 'POST' || !String(url).endsWith('/api/messages')) return res;
        const text = (await res.text()).replaceAll(location.origin, NEW);
        return new Response(JSON.stringify({ ...JSON.parse(text), baseUrls: [NEW, location.origin] }), { status: 201 });
      };
      const c = compose({ subject: 'new address', html: '<a href="https://example.com/n">Text</a>' });
      press(c.button);
      const { html } = await firstSent();
      check(html.includes(`${NEW}/o/`) && html.includes(`${NEW}/c/`), 'uses the new address');
      check(mock.data.baseUrls.join() === `${NEW},${location.origin}` && mock.data.baseUrl === NEW, 'both addresses saved');
      check(mock.data.token === token && mock.data.account === account, 'still signed in to the same account');
      await until(() => find('new address'), 'recorded');
      const reopened = compose({ subject: 'new address', html });
      await until(() => !reopened.body.querySelector('img'), 'Undo recognises it');
      check(reopened.body.innerHTML === '<a href="https://example.com/n">Text</a>', 'original restored');
    });
  };

  tests['Addresses are checked hourly, and bad or late answers are ignored'] = async () => {
    await withAddresses({ baseUrls: [location.origin], addressesAt: 0 }, async () => {
      let calls = 0;
      let answer = [location.origin, OLD];
      let during = () => {};
      window.fetch = async () => {
        calls += 1;
        during();
        return new Response(JSON.stringify({ baseUrls: answer }));
      };
      await checkAddresses();
      check(mock.data.baseUrls.join() === `${location.origin},${OLD}`, 'saved');
      await checkAddresses();
      check(calls === 1, 'at most once an hour');
      for (const bad of [undefined, [], ['javascript:alert(1)'], ['https://a.example/path'], [5], 'https://a.example']) {
        mock.data.addressesAt = 0;
        answer = bad;
        await checkAddresses();
        check(mock.data.baseUrls.join() === `${location.origin},${OLD}`, `ignored: ${JSON.stringify(bad)}`);
      }
      const { account } = mock.data;
      mock.data.addressesAt = 0;
      answer = ['https://late.example'];
      during = () => { mock.data.account = 'someone-else'; };
      await checkAddresses();
      mock.data.account = account;
      check(!mock.data.baseUrls.includes('https://late.example'), 'ignored after the account changed');
    });
  };

  const AT = Date.UTC(2026, 10, 30, 9, 0);
  const tracked = (extra) => ({
    id: 'A'.repeat(22), recipient: 'sam@example.com', subject: 'Checks', status: 'sent', sentAt: AT, repliedAt: null,
    pixelToken: 'P'.repeat(22), events: [], ...extra,
  });
  const activity = (...list) => list.map(([kind, signal], i) => ({ kind, signal, at: AT + (i + 1) * 60_000 }));

  /** Makes the server return these emails, through the real background script. */
  async function withMessages(list, work) {
    const original = window.fetch;
    window.fetch = async (url, options) => (String(url).includes('/api/messages')
      ? new Response(JSON.stringify({ version: `owner.${Math.random()}.0`, messages: list() }), { status: 200 })
      : original(url, options));
    try {
      await work();
    } finally {
      window.fetch = original;
      stale = true;
    }
  }
  async function reload() {
    stale = true;
    window.dispatchEvent(new Event('focus'));
    await wait(450);
  }
  function sentRow() {
    const table = document.createElement('table');
    table.innerHTML = '<tr class="zA"><td><span email="sam@example.com"></span></td><td><span class="bog">Checks</span></td></tr>';
    stage.append(table);
    location.hash = '#sent';
    return () => table.querySelector('.slt-status');
  }
  const hoverCard = () => document.querySelector('.slt-card');

  tests['Check marks turn blue only with evidence'] = async () => {
    let current = tracked();
    await withMessages(() => [current], async () => {
      const badge = sentRow();
      for (const [extra, expected] of [
        [{}, 'unread'],
        [{ events: activity(['open', 'automated'], ['open', 'ignored'], ['click', 'automated']) }, 'unread'],
        [{ status: 'replied', repliedAt: AT + 1 }, 'unread'],
        [{ events: activity(['open', 'possible']) }, 'maybe'],
        [{ events: activity(['open', 'possible'], ['open', 'likely']) }, 'read'],
        [{ events: activity(['click', 'likely']) }, 'read'],
      ]) {
        current = tracked(extra);
        await reload();
        await until(() => badge()?.classList.contains(`slt-${expected}`), expected);
      }
      const colors = [...badge().querySelectorAll('path')].map((p) => getComputedStyle(p).stroke);
      check(colors.length === 2 && colors[0] === colors[1] && colors[0] === 'rgb(11, 107, 203)', `blue: ${colors}`);
    });
  };

  tests['Hover card shows who it was sent to, how many times and when'] = async () => {
    const list = activity(['open', 'automated'], ['open', 'possible'], ['open', 'likely'], ['open', 'likely'],
      ['click', 'likely'], ['open', 'likely'], ['open', 'likely']);
    await withMessages(() => [tracked({ recipient: 'sam@example.com', events: list })], async () => {
      const badge = sentRow();
      await reload();
      (await until(badge, 'check marks')).dispatchEvent(new PointerEvent('pointerenter'));
      const card = await until(hoverCard, 'card');
      const text = card.textContent;
      const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      check(card.querySelector('.slt-card-title').textContent === 'Likely opened 4 times', 'count excludes automated and possible opens');
      check(text.includes('Sent to sam@example.com'), 'recipient');
      check(text.includes(format.format(list.at(-1).at)), 'latest time');
      check(card.querySelectorAll('li').length === 5 && text.includes('1 earlier event'), 'five most recent, then a count');
      check(text.includes('may have been someone else'), 'forwarding note');
      check(badge().getAttribute('aria-describedby') === card.id, 'available to screen readers');
      const box = card.getBoundingClientRect();
      check(box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight, 'fits on screen');

      // Moving onto the card keeps it open. Leaving it closes it.
      badge().dispatchEvent(new PointerEvent('pointerleave'));
      card.dispatchEvent(new PointerEvent('pointerenter'));
      await wait(300);
      check(hoverCard() === card, 'stays open');
      card.dispatchEvent(new PointerEvent('pointerleave'));
      await until(() => !hoverCard(), 'closes');
    });
  };

  tests['Group hover card and notifications never say who opened it'] = async () => {
    const people = ['sam@example.com', ...Array.from({ length: 6 }, (_, i) => `person${i}@example.com`)];
    const group = tracked({ recipients: people, events: activity(...Array.from({ length: 4 }, () => ['open', 'likely'])) });
    await withMessages(() => [group], async () => {
      const badge = sentRow();
      await reload();
      await until(() => badge()?.classList.contains('slt-read'), 'blue checks');
      check(badge().getAttribute('aria-label').startsWith('Group email to 7 people: Likely opened 4 times'), 'label');
      badge().dispatchEvent(new PointerEvent('pointerenter'));
      const text = (await until(hoverCard, 'card')).textContent;
      check(text.includes('Sent as a group to 7 people') && text.includes('and 2 more'), 'recipients');
      check(text.includes("can't show who opened this email or how many people did"), 'explains the limit');
      badge().dispatchEvent(new PointerEvent('pointerleave'));
      await until(() => !hoverCard(), 'card closes');
    });

    const originalFetch = window.fetch;
    const originalCreate = chrome.notifications.create;
    const shown = [];
    chrome.notifications.create = async (key, options) => { shown.push(options.message); };
    try {
      mock.data.seen = { account: mock.data.account, keys: [] };
      window.fetch = async () => new Response(JSON.stringify({ version: 'owner.1.0', alerts: [
        { key: 'g:open', type: 'open', recipient: people[0], recipients: people, subject: 'Agenda' },
        { key: 'o:open', type: 'open', recipient: 'one@example.com', recipients: ['one@example.com'], subject: 'Hi' },
      ] }));
      await checkAlerts();
      check(shown[0] === 'Agenda\nGroup email to 7 people' && shown[1] === 'Hi\nTo one@example.com', shown.join(' / '));
    } finally {
      window.fetch = originalFetch;
      chrome.notifications.create = originalCreate;
    }
  };

  tests['Signing out, or losing access, clears email details'] = async () => {
    const saved = { token: mock.data.token, account: mock.data.account };
    let status = 200;
    await withMessages(() => [tracked({ events: activity(['open', 'likely']) })], async () => {
      const inner = window.fetch;
      window.fetch = async (url, options) => (status === 401 && String(url).includes('/api/')
        ? new Response('{}', { status: 401 }) : inner(url, options));
      try {
        const badge = sentRow();
        await reload();
        await until(() => badge()?.classList.contains('slt-read'), 'blue checks');
        check(JSON.stringify(mock.session).includes('sam@example.com'), 'details are cached while signed in');

        mock.notifications = ['private:open'];
        await chrome.storage.local.remove(['token', 'person']);
        await reload();
        await until(() => !badge(), 'check marks removed after signing out');
        check(!JSON.stringify(mock.session).includes('sam@example.com'), 'cached details removed after signing out');
        check(mock.notifications.length === 0, 'notifications removed after signing out');
        check((await handlers.list()).length === 0, 'nothing listed after signing out');

        await chrome.storage.local.set(saved);
        await reload();
        await until(() => badge()?.classList.contains('slt-read'), 'blue checks after signing in again');
        status = 401;
        await reload();
        await until(() => !badge(), 'check marks removed after access is turned off');
        check(!JSON.stringify(mock.session).includes('sam@example.com'), 'cached details removed after access is turned off');
        check(mock.data.token === saved.token, 'still asks before sending an email without tracking');
      } finally {
        window.fetch = inner;
        await chrome.storage.local.set(saved);
        await reload();
      }
    });
  };

  tests['Only Gmail and the extension can ask the background for data'] = async () => {
    try {
      for (const origin of ['https://track.sentlight.example', 'https://evil.example', 'https://mail.google.com.evil.example', 'null']) {
        mock.senderOrigin = origin;
        check(await chrome.runtime.sendMessage({ type: 'list' }) === undefined, `${origin} is refused`);
      }
      for (const origin of ['https://mail.google.com', 'chrome-extension://mock']) {
        mock.senderOrigin = origin;
        check((await chrome.runtime.sendMessage({ type: 'getState' })).ok, `${origin} is allowed`);
      }
    } finally {
      delete mock.senderOrigin;
    }
  };

  tests['Sign-ins at the old address move to the new one, with nothing lost'] = async () => {
    const saved = structuredClone(mock.data);
    const old = 'https://old.sentlight.example';
    const now = 'https://track.sentlight.example';
    try {
      Object.assign(mock.data, {
        serverUrl: old, baseUrl: old, baseUrls: [old], account: `${old}#owner`, token: 'T',
        outbox: [{ id: '1', sentAt: 1, account: `${old}#owner` }, { id: '2', sentAt: 2, account: 'https://other.example#owner' }],
        seen: { account: `${old}#owner`, version: 'owner.15.0', keys: ['k'] }, addressesAt: 5, releaseAt: 5,
      });
      await moveOldSignIn();
      const d = mock.data;
      check(d.serverUrl === now && d.baseUrl === now && d.account === `${now}#owner` && d.token === 'T', 'address and sign-in');
      check(d.baseUrls.join() === `${now},${old}`, 'still recognises the old address in earlier emails');
      check(d.outbox[0].account === `${now}#owner` && d.outbox[1].account === 'https://other.example#owner', 'send reports');
      check(d.seen.account === `${now}#owner` && d.seen.keys[0] === 'k' && d.seen.version === 'owner.15.0', 'old alerts stay quiet');
      check(d.addressesAt === 0 && d.releaseAt === 0, 'checks for updates straight away');
      const after = JSON.stringify(d);
      await moveOldSignIn();
      check(JSON.stringify(d) === after, 'only moves once');
      Object.assign(d, { serverUrl: 'https://other.example', account: 'https://other.example#a' });
      await moveOldSignIn();
      check(d.serverUrl === 'https://other.example' && d.account === 'https://other.example#a', 'other servers are left alone');
    } finally {
      for (const key of Object.keys(mock.data)) if (!(key in saved)) delete mock.data[key];
      Object.assign(mock.data, saved);
    }
  };

  tests["If Chrome blocks access, it's explained and nothing is sent"] = async () => {
    const original = window.fetch;
    let requests = 0;
    window.fetch = async (...args) => { requests += 1; return original(...args); };
    try {
      mock.accessBlocked = true;
      const error = await api('GET', '/api/alerts').then(() => null, (err) => err.message);
      check(error.includes('choose Allow access') && requests === 0, error);
      await showBadge();
      check(mock.badge === '!' && mock.iconTitle.includes('not connected'), 'badge');
      mock.tabs = [];
      mock.clickIcon();
      await until(() => mock.tabs[0] === 'options', 'the icon opens settings');
    } finally {
      mock.accessBlocked = false;
      window.fetch = original;
      await showBadge();
    }
    check(mock.badge === '', 'badge cleared');
  };

  tests['After an update, Gmail says to refresh before and during sending'] = async () => {
    const { id, sendMessage } = chrome.runtime;
    const banner = () => document.querySelector('.slt-update');
    const c = compose({ subject: 'stale' });
    await until(() => c.root.querySelector('.slt-toggle'), 'switch');
    try {
      chrome.runtime.id = undefined;
      chrome.runtime.sendMessage = async () => { throw new Error('Extension context invalidated.'); };
      stage.append(document.createElement('i')); // Any change to the page starts a scan.
      await until(banner, 'banner appears without pressing Send');
      check(banner().textContent.includes('Refresh Gmail to keep tracking') && banner().textContent.includes('save your draft'), 'explains what to do');
      press(c.button);
      await until(dialog, 'asks before sending');
      const text = dialog().textContent;
      check(text.includes('Refresh Gmail to keep tracking') && !/context invalidated/i.test(text), text);
      check(sent.length === 0, "hasn't been sent");
      choose('Keep editing');
      await wait(200);
      check(sent.length === 0 && c.root.isConnected && !c.body.querySelector('img'), 'draft unchanged');
      [...banner().querySelectorAll('button')].find((b) => b.textContent === 'Later').click();
      stage.append(document.createElement('i'));
      await wait(500);
      check(!banner(), 'Later hides it');
    } finally {
      chrome.runtime.id = id;
      chrome.runtime.sendMessage = sendMessage;
      c.root.remove();
    }
  };

  tests['Never track lists send the whole email untracked, without asking'] = async () => {
    const original = window.fetch;
    let lists = { own: ['sam@example.com'], team: ['@acme.example'] };
    let created = 0;
    let sentAddresses = false;
    let reply = () => new Response(JSON.stringify(lists), { status: 200 });
    window.fetch = async (url, options) => {
      const path = new URL(url, location.href).pathname;
      if (path === '/api/never-track') {
        sentAddresses ||= Boolean(options.body) || String(url).includes('?');
        return reply();
      }
      if (path === '/api/messages' && options?.method === 'POST') created += 1;
      return original(url, options);
    };
    const sendTo = async (subject, to) => {
      sent = [];
      document.querySelector('.slt-toast')?.remove();
      press(compose({ subject, to }).button);
      await until(() => sent[0] || dialog(), 'sent or asked');
    };
    const isPlain = () => sent[0] && !parse(sent[0].html).querySelector('img') && !sent[0].html.includes('/c/');
    try {
      for (const [name, to] of [['person', ['Sam@Example.com']], ['subdomain', ['a@mail.acme.example']], ['group', ['x@client.example', 'a@acme.example']]]) {
        await sendTo(name, to);
        check(isPlain() && !dialog(), `${name}: sent untracked without asking`);
        await until(() => document.querySelector('.slt-toast')?.textContent.includes('Never track list'), `${name}: explains why`);
      }
      check(created === 0 && !sentAddresses, "addresses weren't sent to the server");
      await sendTo('lookalike', ['a@notacme.example']);
      check(created === 1 && parse(sent[0].html).querySelector('img'), 'similar domains are still tracked');

      // Without the list, don't guess.
      reply = () => new Response('{}', { status: 500 });
      await sendTo('unavailable', ['new@client.example']);
      check(dialog() && !sent.length, 'asks first if the list is unavailable');
      choose('Keep editing');
      await until(() => !dialog(), 'closed');
      stage.replaceChildren();

      // Added after the check: the server refuses it.
      reply = () => new Response(JSON.stringify({ own: [], team: [] }), { status: 200 });
      const inner = window.fetch;
      window.fetch = async (url, options) => (new URL(url, location.href).pathname === '/api/messages' && options?.method === 'POST'
        ? new Response(JSON.stringify({ error: 'x', code: 'never-track' }), { status: 409 }) : inner(url, options));
      await sendTo('just added', ['new@client.example']);
      check(isPlain() && !dialog(), 'just added: sent untracked');
      window.fetch = inner;

      // A server from before this feature.
      reply = () => new Response('{}', { status: 404 });
      await sendTo('older server', ['new@client.example']);
      check(parse(sent[0].html).querySelector('img'), 'older server: still tracked');
    } finally {
      window.fetch = original;
    }
  };

  tests['Replies are only detected when the evidence is clear'] = async () => {
    const title = document.title;
    const token = 'P'.repeat(22);
    const ME = 'me@mock.example';
    const image = `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=#${location.origin}/o/${token}.gif">`;
    const quoteOf = `<div class="gmail_quote">On Tue, I wrote: out of office ${image}</div>`;
    let message;
    let reported = [];
    let bodies = [];
    const view = (emails, { list = true, subject = 'Checks' } = {}) => {
      stage.replaceChildren();
      const heading = document.createElement('h2');
      heading.className = 'hP';
      heading.textContent = subject;
      const box = document.createElement('div');
      if (list) box.setAttribute('role', 'list');
      for (const { from, html = 'Thanks, sounds good', text = true, hidden = false } of emails) {
        const email = document.createElement('div');
        email.className = 'adn';
        email.innerHTML = `<span class="gD" email="${from}"></span><span class="g3">9:00</span><div class="${text ? 'a3s' : ''}">${html}</div>`;
        if (hidden) email.style.display = 'none';
        box.append(email);
      }
      stage.append(heading, box);
    };
    let n = 0;
    const run = async (name, emails, expected, options = {}) => {
      // A new ID each time, because each email is only reported once.
      message = tracked({ id: String(n++).padStart(22, 'r'), recipients: ['sam@example.com', 'maya@example.com'], ...options.message });
      reported = [];
      document.title = options.title ?? `Checks - ${ME} - Gmail`;
      stage.replaceChildren();
      await reload();
      view(emails, options);
      await reload();
      await wait(400);
      check(reported.length === (expected ? 1 : 0), `${name}: expected ${expected ? 'a' : 'no'} reply, got ${reported.length}`);
      if (expected) check(reported[0] === message.id, `${name}: right email`);
    };
    const mine = { from: ME, html: `Hello ${image}` };
    const reply = { from: 'Sam@Example.com' };
    await withMessages(() => [message], async () => {
      const inner = window.fetch;
      window.fetch = async (url, options) => {
        const match = /\/api\/messages\/([^/]+)\/reply-detected$/.exec(url);
        if (!match) return inner(url, options);
        reported.push(match[1]);
        bodies.push(options.body);
        return new Response('{"ok":true}', { status: 200 });
      };
      location.hash = '#inbox/replies';
      try {
        // Clear replies
        await run('after my email', [mine, reply], true);
        await run('quotes my email', [{ ...reply, html: `Yes ${quoteOf}` }], true);
        await run('quoted, without a clear conversation', [{ ...reply, html: `Yes ${quoteOf}` }], true, { list: false });
        await run('several replies', [mine, reply, { from: 'maya@example.com' }], true);
        await run('Workspace title with an address in the subject', [mine, reply], true, { title: `For x@y.example - ${ME} - Acme Mail` });
        // Not replies
        await run('only my email', [mine], false);
        await run('my own follow-up', [mine, { from: ME, html: 'Any news?' }], false);
        await run('I was also a recipient', [mine, { from: ME }], false, { message: { recipients: ['sam@example.com', ME] } });
        await run('earlier email from them', [reply, mine], false);
        await run('someone who was not a recipient', [mine, { from: 'other@example.com', html: `FYI ${quoteOf}` }], false);
        await run('a similar address', [mine, { from: 'sam@example.com.evil.example' }], false);
        await run('a hidden conversation', [mine, { ...reply, hidden: true }], false);
        await run('order without a clear conversation', [mine, reply], false, { list: false });
        await run('someone else sent the original', [{ ...mine, from: 'other@example.com' }, reply], false);
        await run('text that cannot be checked', [mine, { ...reply, text: false }], false);
        await run('unknown signed-in account', [mine, reply], false, { title: 'Gmail' });
        await run('already marked as replied', [mine, reply], false, { message: { repliedAt: AT + 1000 } });
        for (const html of ["I'm currently out of the office", 'I am on annual leave until Monday', 'This is an automated response', 'Limited access to email',
          'Thank you. Your message has been received', 'Please do not reply to this email', 'Sam no longer works at Acme', 'I\u2019m on holiday', 'Please don\u2019t reply to this']) {
          await run(html, [mine, { ...reply, html }], false);
        }
        await run('automatic subject', [mine, reply], false, { subject: 'Automatic reply: Checks' });
        // A real reply after an automatic one still counts.
        await run('automatic, then real', [mine, { ...reply, html: 'Out of office' }, reply], true);
        check(bodies.every((body) => body === '{}'), 'no email text or addresses are sent');

        // A failed report isn't retried on every page change.
        let attempts = 0;
        window.fetch = async (url, options) => {
          if (!String(url).endsWith('/reply-detected')) return inner(url, options);
          attempts += 1;
          return new Response('{}', { status: 500 });
        };
        message = tracked({ id: String(n++).padStart(22, 'r'), recipients: ['sam@example.com'] });
        stage.replaceChildren();
        await reload();
        view([mine, reply]);
        await reload();
        for (let i = 0; i < 5; i++) { stage.append(document.createElement('i')); await wait(300); }
        check(attempts === 1, `${attempts} attempts`);
      } finally {
        window.fetch = inner;
        document.title = title;
      }
    });
  };

  tests['Connection problems are only reported when they affect the current sign-in'] = async () => {
    const saved = { token: mock.data.token, serverUrl: mock.data.serverUrl };
    const originalFetch = window.fetch;
    const originalNow = Date.now;
    let skip = 0;
    let reply;
    Date.now = () => originalNow() + skip;
    window.fetch = async () => reply();
    const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status });
    const html = (status) => () => new Response('<h1>error code: 1027</h1>', { status });
    const request = () => api('GET', '/api/status').catch(() => {});
    const after = async (next, ms = 0) => { reply = next; skip += ms; await request(); return findProblem(); };
    const recovered = () => after(json({ ok: true }));
    try {
      check(await recovered() === null, 'connected');

      // Outages, including error pages that aren't from Sentlight
      for (const [name, bad] of [['offline', () => { throw new TypeError('offline'); }], ['Cloudflare limit', html(429)],
        ['server error page', html(500)], ['turned off address', html(404)], ['Wi-Fi sign-in page', html(200)], ['not from Sentlight', html(401)]]) {
        check(await after(bad) === null, `${name}: ignored at first`);
        check(await after(bad, 59_000) === null, `${name}: ignored for a minute`);
        check(await after(bad, 2_000) === 'offline', `${name}: reported after a minute`);
        check(await recovered() === null, `${name}: clears`);
      }
      // An interruption that ends starts the minute again.
      await after(html(500));
      await after(json({ ok: true }), 50_000);
      check(await after(html(500), 50_000) === null, 'separate interruptions are not added together');
      await recovered();

      // Sentlight's own replies mean it's connected.
      for (const status of [400, 403, 404, 409, 413, 500, 503]) {
        await after(json({ error: 'x' }, status));
        check(await after(json({ error: 'x' }, status), 120_000) === null, `${status} from Sentlight is still connected`);
      }

      check(await after(json({ error: 'Sign in required' }, 401)) === 'signin', 'ended sign-in is reported straight away');
      await showBadge();
      check(mock.badge === '!', 'badge');
      check(await after(html(500), 120_000) === 'signin', 'an outage does not hide it');
      health = null; // Chrome restarts the background script.
      check(await findProblem() === 'signin', 'remembered after a restart');
      mock.accessBlocked = true;
      check(await findProblem() === 'access', 'blocked access is shown first');
      mock.accessBlocked = false;
      await chrome.storage.local.set({ token: 'new'.padEnd(43, 'x') });
      await until(async () => await findProblem() === null, 'a new sign-in starts again');

      // A late answer for the earlier sign-in doesn't affect the new one.
      let finish;
      reply = () => new Promise((done) => { finish = done; });
      const late = request();
      await until(() => finish, 'request started');
      await chrome.storage.local.set({ token: 'newer'.padEnd(43, 'x') });
      await wait(50);
      finish(json({ error: 'Sign in required' }, 401)());
      await late;
      check(await findProblem() === null, 'late answer ignored');

      await after(json({ error: 'Sign in required' }, 401));
      await chrome.storage.local.remove('token');
      check(await findProblem() === null, 'no problem after signing out');
      check(!JSON.stringify(mock.session.health ?? {}).includes('xxx'), "the sign-in isn't saved here");
    } finally {
      mock.accessBlocked = false;
      Date.now = originalNow;
      window.fetch = originalFetch;
      await chrome.storage.local.set(saved);
      await setHealth({});
      stale = true;
    }
  };

  tests['Not connected only replaces Tracking on, and matters more than an update'] = async () => {
    const banner = () => document.querySelector('.slt-update');
    const pick = (label) => [...banner().querySelectorAll('button')].find((b) => b.textContent === label).click();
    const focus = async () => { window.dispatchEvent(new Event('focus')); await wait(700); };
    const c = compose({ subject: 'not connected' });
    const toggle = await until(() => c.root.querySelector('.slt-toggle'), 'switch');
    try {
      mock.data.releaseAt = Date.now();
      mock.data.release = { version: '99.0', notes: 'New', importantVersion: '0.1' };
      await focus();
      check(banner().textContent.includes('update ready'), 'update shown while connected');
      mock.accessBlocked = true;
      await focus();
      check(toggle.textContent === 'Not connected' && toggle.classList.contains('slt-problem') && toggle.title, 'warning beside Send');
      check(banner().textContent.includes("isn't connected") && document.querySelectorAll('.slt-update').length === 1, 'replaces the update');
      check(!banner().contains(document.activeElement), "doesn't take focus");
      toggle.click();
      check(toggle.textContent === 'Tracking off' && !toggle.classList.contains('slt-problem') && !toggle.title, 'can still be turned off');
      toggle.click();
      check(toggle.textContent === 'Not connected', 'back on');

      pick('Later');
      await focus();
      check(!banner() && toggle.textContent === 'Not connected', 'Later hides the message, but not the warning');
      mock.accessBlocked = false;
      await focus();
      check(toggle.textContent === 'Tracking on' && !toggle.title && banner().textContent.includes('update ready'), 'recovers');
      mock.accessBlocked = true;
      await focus();
      check(banner()?.textContent.includes("isn't connected"), 'shown again if the problem comes back');
      mock.tabs = [];
      pick('Reconnect');
      await until(() => mock.tabs[0] === 'options', 'Reconnect opens settings');
    } finally {
      mock.accessBlocked = false;
      delete mock.data.release;
      c.root.remove();
      await focus();
    }
    check(!banner(), 'message cleared');
  };

  tests['Update reminders use the icon, a notification and a Gmail banner'] = async () => {
    const originalFetch = window.fetch;
    const originalCreate = chrome.notifications.create;
    const originalNow = Date.now;
    const DAY = 86_400_000;
    const banner = () => document.querySelector('.slt-update');
    const press2 = (label) => [...banner().querySelectorAll('button')].find((b) => b.textContent === label).click();
    const focus = async () => { window.dispatchEvent(new Event('focus')); await wait(400); };
    const shown = [];
    let skip = 0;
    let requests = 0;
    let release = { version: '0.8.0', notes: 'Same', importantVersion: '0.7.0' };
    let status = 200;
    Date.now = () => originalNow() + skip;
    chrome.notifications.create = async (key, options) => { shown.push({ key, ...options }); mock.notifications.push(key); };
    window.fetch = async (url, options) => {
      if (!String(url).endsWith('/extension.json')) return originalFetch(url, options);
      requests += 1;
      check(options.credentials === 'omit' && !options.headers, 'no sign-in details are sent');
      return new Response(typeof release === 'string' ? release : JSON.stringify(release), { status });
    };
    const clear = () => { for (const k of ['release', 'releaseAt', 'updateNotified', 'bannerHidden']) delete mock.data[k]; };
    try {
      clear();
      mock.notifications = [];
      await checkUpdate();
      await focus();
      check(mock.badge === '' && !shown.length && !banner() && requests === 1, 'quiet when up to date');
      await checkUpdate();
      check(requests === 1, 'checks at most once an hour');

      // A new version: text only, even if it contains HTML.
      release = { version: '0.8.1', notes: '<img src=x onerror="window.hacked=1">Faster', importantVersion: '0.7.0' };
      skip += 61 * 60_000;
      await Promise.all([checkUpdate(), checkUpdate()]);
      check(requests === 2 && mock.badge === '1' && mock.iconTitle.includes('0.8.1'), 'badge');
      check(shown.length === 1 && shown[0].title === 'Sentlight update ready', `one notification, not ${shown.length}`);
      await focus();
      check(banner()?.querySelector('p').textContent === release.notes && !banner().querySelector('img'), 'notes are text');
      check(!banner().classList.contains('slt-important') && !banner().contains(document.activeElement), 'calm, and never takes focus');
      await focus();
      check(document.querySelectorAll('.slt-update').length === 1, 'one banner');

      // Later hides it for a day. The badge stays.
      press2('Later');
      check(!banner(), 'hidden straight away');
      await focus();
      check(!banner() && mock.badge === '1', 'stays hidden');
      skip += DAY + 1000;
      await checkUpdate();
      await focus();
      check(banner() && shown.length === 1, 'banner returns after a day, without another notification');
      skip += 2 * DAY;
      await checkUpdate();
      check(shown.length === 2 && mock.notifications.filter((k) => k.startsWith('update:')).length === 1, 'reminds after 3 days');

      // Every reminder opens the update steps.
      for (const open of [() => press2('Update'), () => mock.clickIcon(), () => mock.clickNotification('update:0.8.1')]) {
        mock.tabs = [];
        open();
        await until(() => mock.tabs.length === 1, 'opens a tab');
        check(mock.tabs[0].endsWith('/#update'), mock.tabs[0]);
      }
      await focus();
      check(!banner(), 'hidden while they update');

      // A newer version shows again at once. An important fix still counts if a later update isn't important.
      release = { version: '0.8.3', notes: 'Small fix', importantVersion: '0.8.2' };
      skip += 61 * 60_000;
      await checkUpdate();
      await focus();
      check(shown.length === 3 && shown[2].title === 'Important Sentlight update', 'important notification');
      check(banner().classList.contains('slt-important') && banner().textContent.includes('important fix'), 'important banner');

      // Bad replies never replace the last good details, and reminders keep working.
      for (const bad of ['<html>', '{}', 'null', { version: '9', notes: '', importantVersion: '1.0' }, { version: '9.0', notes: 1, importantVersion: '1.0' }]) {
        release = bad;
        skip += 61 * 60_000;
        await checkUpdate();
        check(mock.data.release.version === '0.8.3' && mock.badge === '1', JSON.stringify(bad));
      }
      status = 500;
      skip += 3 * DAY;
      await checkUpdate();
      check(shown.length === 4, 'still reminds when the website is unavailable');

      // With notifications off, the badge and banner still appear.
      mock.data.settings = { ...mock.data.settings, notifications: false };
      skip += 4 * DAY;
      await checkUpdate();
      await focus();
      check(shown.length === 4 && mock.badge === '1' && banner(), 'respects the notification setting');

      // Updating clears everything.
      mock.version = '0.8.3';
      await checkUpdate();
      await focus();
      check(mock.badge === '' && !banner() && mock.iconTitle === 'Open Sentlight', 'cleared after updating');
      mock.tabs = [];
      mock.clickIcon();
      await until(() => mock.tabs.length === 1, 'opens the dashboard');
      check(!mock.tabs[0].includes('#update') && !window.hacked, 'the icon works normally again');
    } finally {
      Date.now = originalNow;
      window.fetch = originalFetch;
      chrome.notifications.create = originalCreate;
      delete mock.version;
      mock.data.settings = { ...mock.data.settings, notifications: true };
      clear();
      mock.data.releaseAt = Date.now(); // Keeps later tests quiet.
      stale = true;
      await focus();
    }
  };

  tests['The extension tells the server its version'] = async () => {
    const original = window.fetch;
    const sent = [];
    window.fetch = async (url, options) => { sent.push(options?.headers?.['X-Sentlight-Version']); return original(url, options); };
    try {
      stale = true;
      await handlers.list();
      check(sent.length && sent.every((v) => v === '0.8.0'), sent.join());
    } finally {
      window.fetch = original;
    }
  };

  tests['Turning off hot-lead alerts brings back the plain alert, once'] = async () => {
    const originalFetch = window.fetch;
    const originalCreate = chrome.notifications.create;
    const settings = mock.data.settings;
    const shown = [];
    chrome.notifications.create = async (key, options) => { shown.push({ key, ...options }); };
    const person = { recipient: 'a@example.com', recipients: ['a@example.com'], subject: 'S' };
    const plain = { key: 'm:open', type: 'open', at: Date.now(), count: 1 };
    const hot = { key: 'm:hot:revived:1', type: 'hot', sign: 'revived', quietDays: 20, first: true, at: plain.at, ...person, plain };
    let alerts;
    let n = 0;
    window.fetch = async () => new Response(JSON.stringify({ version: `owner.${n += 1}.0`, alerts }));
    try {
      for (const [hotAlerts, title] of [[false, 'Likely opened'], [true, 'Hot lead: first opened 2 weeks after sending']]) {
        shown.length = 0;
        mock.data.settings = { ...settings, notifications: true, hotAlerts };
        mock.data.seen = { account: mock.data.account, keys: [] };
        alerts = [hot, { ...hot, key: 'm:hot:forward:1', sign: 'forward', country: 'DE' }];
        await checkAlerts();
        check(shown[0]?.title === title && shown.length === (hotAlerts ? 2 : 1), `${hotAlerts}: ${shown.map((s) => s.title).join()}`);
        const before = shown.length;
        mock.data.settings = { ...mock.data.settings, hotAlerts: !hotAlerts };
        await checkAlerts();
        alerts = [{ ...plain, ...person }]; // Once they reply, the server only sends the plain one.
        await checkAlerts();
        check(shown.length === before, `shown again: ${shown.map((s) => s.title).join()}`);
      }
    } finally {
      mock.data.settings = settings;
      window.fetch = originalFetch;
      chrome.notifications.create = originalCreate;
    }
  };

  tests['Hover card says whether a reply was detected or marked'] = async () => {
    for (const [replyDetected, label] of [[true, 'Reply detected'], [false, 'Marked as replied']]) {
      await withMessages(() => [tracked({ status: 'replied', repliedAt: AT + 1000, replyDetected })], async () => {
        const badge = sentRow();
        await reload();
        (await until(badge, 'check marks')).dispatchEvent(new PointerEvent('pointerenter'));
        const card = await until(hoverCard, 'card');
        check(card.textContent.includes(label), card.textContent);
        card.remove();
        stage.replaceChildren();
      });
    }
  };

  tests['Notifications show repeat opens, sum up extras and can be tested'] = async () => {
    const originalFetch = window.fetch;
    const originalCreate = chrome.notifications.create;
    const shown = [];
    chrome.notifications.create = async (key, options) => { shown.push({ key, ...options }); };
    try {
      const alert = (i, extra = {}) => ({ key: `a${i}:open`, type: 'open', at: Date.now(), count: 1, recipient: 'a@example.com', recipients: ['a@example.com'], subject: `S${i}`, ...extra });
      let alerts = [alert(0, { key: 'a0:open:9', count: 3 })];
      window.fetch = async () => new Response(JSON.stringify({ version: `owner.${alerts.length}.0`, alerts }));
      mock.data.seen = { account: mock.data.account, keys: [] };
      await checkAlerts();
      check(shown[0].title === 'Likely opened again' && shown[0].contextMessage.startsWith('3 likely opens, '), JSON.stringify(shown[0]));
      shown.length = 0;
      mock.data.seen = { account: mock.data.account, keys: [] };
      alerts = Array.from({ length: 7 }, (_, i) => alert(i));
      await checkAlerts();
      check(shown.length === 5 && shown[4].title === '3 more email alerts', shown.map((s) => s.title).join());
      await checkAlerts();
      check(shown.length === 5, 'shown once');

      shown.length = 0;
      mock.senderOrigin = 'chrome-extension://mock'; // The settings page
      check((await chrome.runtime.sendMessage({ type: 'testNotification' })).ok && shown[0].key === 'test', 'test sent');
      mock.notificationLevel = 'denied';
      const denied = await chrome.runtime.sendMessage({ type: 'testNotification' });
      check(!denied.ok && denied.error.includes('blocking') && shown.length === 1, 'blocked notifications are explained');
    } finally {
      mock.notificationLevel = 'granted';
      delete mock.senderOrigin;
      window.fetch = originalFetch;
      chrome.notifications.create = originalCreate;
    }
  };

  tests['A Sent row that could be a group or a one-person email shows a count'] = async () => {
    const group = tracked({ id: 'G'.repeat(22), recipients: ['maya@example.com', 'sam@example.com'], events: activity(['open', 'likely']) });
    let list = [group];
    await withMessages(() => list, async () => {
      const badge = sentRow();
      await reload();
      await until(() => badge()?.classList.contains('slt-read'), "group found by a recipient who isn't first");
      list = [group, tracked()];
      await reload();
      await until(() => badge()?.classList.contains('slt-several'), 'count, not a guess');
    });
  };

  tests['Card works by keyboard, and Escape closes only the card'] = async () => {
    await withMessages(() => [tracked()], async () => {
      const badge = sentRow();
      await reload();
      (await until(badge, 'check marks')).dispatchEvent(new FocusEvent('focus'));
      await until(hoverCard, 'card');
      let reachedGmail = 0;
      const listener = () => { reachedGmail += 1; };
      document.addEventListener('keydown', listener);
      const press = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      press();
      check(!hoverCard() && reachedGmail === 0, 'only the card closes');
      press();
      check(reachedGmail === 1, 'Gmail gets the next Escape');
      document.removeEventListener('keydown', listener);
    });
  };

  tests['Opened emails match the exact message, and text is never treated as code'] = async () => {
    const mine = tracked({ recipient: '<img src=x>@example.com', events: activity(['open', 'likely']) });
    const sameSubject = tracked({ id: 'B'.repeat(22), pixelToken: 'Q'.repeat(22) });
    await withMessages(() => [mine, sameSubject], async () => {
      location.hash = '#inbox/thread';
      const email = (token, quoted = false) => {
        const box = document.createElement('div');
        box.className = 'adn';
        const image = `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=#${location.origin}/o/${token}.gif">`;
        box.innerHTML = `<span class="g3">9:00</span>${quoted ? `<div class="gmail_quote">${image}</div>` : image}`;
        stage.append(box);
        return box;
      };
      const [exact, other, unknown, quoted] = [email('P'.repeat(22)), email('Q'.repeat(22)), email('Z'.repeat(22)), email('P'.repeat(22), true)];
      await until(() => exact.querySelector('.slt-read'), 'exact match');
      check(other.querySelector('.slt-unread'), 'the other email keeps its own result');
      check(!unknown.querySelector('.slt-status'), "no marks on a teammate's email");
      check(!quoted.querySelector('.slt-status'), 'no marks from a quoted image');
      exact.querySelector('.slt-status').dispatchEvent(new PointerEvent('pointerenter'));
      const card = await until(hoverCard, 'card');
      check(!card.querySelector('img') && card.textContent.includes('<img src=x>@example.com'), 'shown as text');
      exact.remove();
      await until(() => !hoverCard(), 'card closes when its email is removed');
    });
  };

  tests['Offline: opened emails do not cause constant retries'] = async () => {
    let calls = 0;
    const original = window.fetch;
    window.fetch = async () => { calls += 1; throw new TypeError('offline'); };
    try {
      stale = true;
      location.hash = '#inbox/offline';
      const box = document.createElement('div');
      box.className = 'adn';
      box.innerHTML = `<span class="g3">9:00</span><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=#${location.origin}/o/${'R'.repeat(22)}.gif">`;
      stage.append(box);
      await wait(2000);
      check(calls > 0, 'tried at first');
      // After that, only one regular 30-second update (2 requests) may happen. Constant retries would make about 12.
      calls = 0;
      await wait(3000);
      check(calls <= 2, `${calls} requests in 3 seconds after the first tries`);
    } finally {
      window.fetch = original;
    }
  };

  await wait(300);
  let passed = 0;
  const failures = [];
  for (const [name, run] of Object.entries(tests)) {
    sent = [];
    events = [];
    mock.offline = false;
    location.hash = '';
    const item = document.createElement('li');
    try {
      await run();
      passed += 1;
      item.className = 'pass';
      item.textContent = `Passed: ${name}`;
    } catch (err) {
      failures.push(`${name}: ${err.message}`);
      item.className = 'fail';
      item.textContent = `Failed: ${name} (${err.message})`;
    }
    document.getElementById('results').append(item);
    if (dialog()) choose('Keep editing');
    await wait(100);
    stage.replaceChildren();
  }
  compose({ subject: 'Example email' });
  document.getElementById('summary').textContent = `Finished: ${passed} passed, ${failures.length} failed`;
})();
