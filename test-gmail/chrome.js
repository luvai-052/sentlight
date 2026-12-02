// A small stand-in for the Chrome extension APIs used by background.js and content.js.
const mock = {
  offline: false,
  tabs: [],
  session: {},
  notifications: [],
  data: {
    serverUrl: location.origin, baseUrl: location.origin, token: '',
    account: `${location.origin}#owner`,
    settings: { trackByDefault: true, trackLinks: true, trackVisibleUrls: false, addNotice: true, notifications: true, reminderDays: 3 },
  },
};
const realFetch = window.fetch.bind(window);
window.fetch = (...args) => (mock.offline ? Promise.reject(new TypeError('offline')) : realFetch(...args));

const noop = { addListener() {} };
const storageListeners = [];
const storageChanged = (changes) => { for (const fn of storageListeners) fn(changes, 'local'); };
let onMessage;
window.chrome = {
  storage: {
    onChanged: { addListener: (fn) => storageListeners.push(fn) },
    session: {
      remove: async (keys) => { for (const k of [keys].flat()) delete mock.session[k]; },
      get: async (key) => (key in mock.session ? { [key]: structuredClone(mock.session[key]) } : {}),
      set: async (values) => { Object.assign(mock.session, structuredClone(values)); },
    },
    local: {
      setAccessLevel: async () => {},
      get: async (keys) => structuredClone(Object.fromEntries([keys].flat().filter((k) => k in mock.data).map((k) => [k, mock.data[k]]))),
      set: async (values) => {
        const changes = Object.fromEntries(Object.entries(values).map(([k, newValue]) => [k, { oldValue: mock.data[k], newValue }]));
        Object.assign(mock.data, structuredClone(values));
        storageChanged(changes);
      },
      remove: async (keys) => {
        const changes = Object.fromEntries([keys].flat().filter((k) => k in mock.data).map((k) => [k, { oldValue: mock.data[k] }]));
        for (const k of [keys].flat()) delete mock.data[k];
        storageChanged(changes);
      },
    },
  },
  runtime: {
    id: 'mock',
    getManifest: () => ({ version: mock.version ?? '0.8.0' }),
    getURL: (path) => path,
    openOptionsPage: () => mock.tabs.push('options'),
    onMessage: { addListener: (fn) => { onMessage = fn; } },
    onInstalled: noop,
    onStartup: noop,
    sendMessage: (message) => new Promise((resolve) => { 
      if (!onMessage(message, { id: 'mock', origin: mock.senderOrigin ?? 'https://mail.google.com' }, resolve)) resolve(undefined);
    }),
  },
  tabs: { create: async ({ url }) => { mock.tabs.push(url); } },
  notifications: {
    create: async (key) => { mock.notifications.push(key); },
    getPermissionLevel: async () => mock.notificationLevel ?? 'granted',
    getAll: async () => Object.fromEntries(mock.notifications.map((key) => [key, true])),
    clear: async (key) => { mock.notifications = mock.notifications.filter((k) => k !== key); },
    onClicked: { addListener: (fn) => { mock.clickNotification = fn; } },
  },
  permissions: {
    contains: async () => !mock.accessBlocked,
    request: async () => { mock.accessBlocked = false; return true; },
    onAdded: noop,
    onRemoved: noop,
  },
  action: {
    onClicked: { addListener: (fn) => { mock.clickIcon = fn; } },
    setBadgeText: async ({ text }) => { mock.badge = text; },
    setBadgeBackgroundColor: async () => {},
    setTitle: async ({ title }) => { mock.iconTitle = title; },
  },
  alarms: { create() {}, onAlarm: noop },
};
