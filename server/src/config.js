import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPublicHttps, isTimeZone, isValidOwner, parseOtherUrls } from './origin.js';
import { MAX_PASSWORD, MIN_PASSWORD } from './passwords.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig(env = process.env) {
  const dataDir = resolve(env.DATA_DIR || join(root, 'data'));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = Number(env.PORT || 8787);

  const url = new URL(env.BASE_URL || `http://localhost:${port}`);
  if (url.pathname !== '/' || url.search || url.hash || url.username) {
    throw new Error('BASE_URL must be just an origin, for example https://track.example.com');
  }

  const retentionDays = Number(env.RETENTION_DAYS || 180);
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new Error('RETENTION_DAYS must be a whole number of at least 1');
  }

  const timeZone = env.TIME_ZONE || 'UTC';
  if (!isTimeZone(timeZone)) throw new Error('TIME_ZONE must be a name such as Asia/Kolkata');

  const ownerEmail = (env.OWNER_EMAIL || 'owner@sentlight.local').trim().toLowerCase();
  let ownerPassword = (env.OWNER_PASSWORD || '').trim();
  let passwordFile = null;
  if (!ownerPassword) {
    passwordFile = join(dataDir, 'owner-password.txt');
    if (!existsSync(passwordFile)) {
      writeFileSync(passwordFile, randomBytes(18).toString('base64url') + '\n', { mode: 0o600 });
    }
    ownerPassword = readFileSync(passwordFile, 'utf8').trim();
  }
  if (!isValidOwner(ownerEmail, ownerPassword)) {
    throw new Error(`Set OWNER_EMAIL to a valid email, and OWNER_PASSWORD to ${MIN_PASSWORD} to ${MAX_PASSWORD} characters`);
  }

  return {
    port, passwordFile, retentionDays, timeZone,
    owner: { email: ownerEmail, password: ownerPassword },
    host: env.HOST || '127.0.0.1',
    baseUrl: url.origin,
    otherUrls: parseOtherUrls(env.OTHER_URLS, url.origin),
    trackingReady: isPublicHttps(url.origin),
    dbPath: join(dataDir, 'sentlight.db'),
  };
}
