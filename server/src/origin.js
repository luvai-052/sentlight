import { MAX_PASSWORD, MIN_PASSWORD } from './passwords.js';

/** Links go into other people's inboxes, so only a public HTTPS origin is usable. */
export function isPublicHttps(origin) {
  const { protocol, hostname } = new URL(origin);
  if (protocol !== 'https:') return false;
  if (hostname === 'localhost' || /\.(localhost|local|test|internal)$/.test(hostname)) return false;
  if (hostname.startsWith('[')) return false;
  if (/^(0|10|127)\./.test(hostname) || /^192\.168\./.test(hostname) ||
      /^169\.254\./.test(hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) return false;
  return true;
}

/** Checks the owner's sign-in from the server settings. */
export function isValidOwner(email, password) {
  const validEmail = typeof email === 'string' && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email.trim());
  const length = typeof password === 'string' ? password.trim().length : 0;
  return validEmail && length >= MIN_PASSWORD && length <= MAX_PASSWORD;
}

/** Whether this is a time zone name such as Asia/Kolkata. */
export function isTimeZone(value) {
  if (!value || typeof value !== 'string') return false;
  try { return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: value })); } catch { return false; }
}

/** Reads OTHER_URLS: more addresses that reach this server, separated by commas. New emails never use them. */
export function parseOtherUrls(value, baseUrl) {
  const origins = (value || '').split(',').map((item) => item.trim()).filter(Boolean).map((item) => {
    const url = new URL(item);
    if (!['https:', 'http:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.username) {
      throw new Error('OTHER_URLS must only contain addresses such as https://track.example.com');
    }
    return url.origin;
  });
  return [...new Set(origins)].filter((origin) => origin !== baseUrl);
}
