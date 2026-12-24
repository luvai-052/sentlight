// npm run setup: asks a few questions, then puts your own email tracker on Cloudflare.
// Safe to run again. It keeps your answers, and never touches your data.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { isTimeZone } from '../server/src/origin.js';
import { build, loadBrand, ROOT } from './build.mjs';

const CONFIG = join(ROOT, 'sentlight.config.json');
const BRAND = join(ROOT, 'brand.json');
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

const [major] = process.versions.node.split('.').map(Number);
if (major < 24) {
  console.error(red(`Sentlight needs Node 24 or later. You have ${process.version}. Get it from https://nodejs.org`));
  process.exit(1);
}
if (!existsSync(join(ROOT, 'node_modules', 'wrangler'))) {
  console.error(red('Run `npm install` first, then `npm run setup` again.'));
  process.exit(1);
}

const saved = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, 'utf8')) : {};
const brand = loadBrand();
// Reads answers line by line, so it works when typed and when piped in.
const rl = createInterface({ input: process.stdin, terminal: false });
const lines = rl[Symbol.asyncIterator]();

async function ask(question, fallback, check) {
  for (;;) {
    process.stdout.write(`${bold(question)}${fallback ? dim(` (${fallback})`) : ''}: `);
    const { value, done } = await lines.next();
    if (done) { console.error(red('\nSetup stopped before all the questions were answered.')); process.exit(1); }
    if (!process.stdin.isTTY) process.stdout.write('\n');
    const answer = value.trim() || fallback || '';
    const problem = check?.(answer);
    if (!problem) return answer;
    console.log(red(problem));
  }
}

/** Asks for a password without showing it. */
function askSecret(question) {
  return new Promise((done) => {
    process.stdout.write(`${bold(question)}: `);
    const input = process.stdin;
    let value = '';
    input.setRawMode?.(true);
    input.resume();
    const onData = (chunk) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          input.setRawMode?.(false);
          input.off('data', onData);
          process.stdout.write('\n');
          return done(value);
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u007f') value = value.slice(0, -1);
        else value += ch;
      }
    };
    input.on('data', onData);
  });
}

const wrangler = (args, options = {}) => spawnSync(
  process.execPath, [join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), ...args],
  { cwd: join(ROOT, 'server'), encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', ...accountEnv() }, ...options },
);
let accountId = saved.cloudflareAccountId || '';
const accountEnv = () => (accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {});

console.log(`\n${bold('✉  Set up your own email tracker')}\n${dim('Press Enter to keep the answer in brackets.')}\n`);

const name = await ask('Name for your tracker, shown to your team', brand.name, (v) =>
  (/^[\p{L}\p{N}][\p{L}\p{N} &.+-]{0,29}$/u.test(v) ? '' : 'Use up to 30 letters, numbers, spaces or & . + -'));
const ownerEmail = await ask('Your email, for signing in as the admin', saved.ownerEmail, (v) =>
  (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? '' : 'That doesn\'t look like an email address'));
console.log(dim('\nTracking links in your emails will use this address. A domain you have on Cloudflare looks most'));
console.log(dim('trustworthy, for example https://track.yourcompany.com. Leave it empty to use a free workers.dev address.'));
const url = (await ask('Web address', saved.url, (v) =>
  (!v || /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/i.test(v.replace(/\/+$/, '')) ? '' : 'Use an address like https://track.yourcompany.com, or leave it empty'))).replace(/\/+$/, '');
const accent = await ask('Button colour, as a hex code', brand.accent || '#c8402a', (v) =>
  (/^#[0-9a-f]{6}$/i.test(v) ? '' : 'Use a hex colour such as #c8402a'));
const logo = await ask('Logo, as the path to a square PNG (optional)', brand.logo ? brand.logo.replace(`${ROOT}/`, '') : '', (v) =>
  (!v || (/\.png$/i.test(v) && existsSync(resolve(ROOT, v))) ? '' : "Can't find that PNG file"));
const timeZone = await ask('Time zone, for when a new day starts on the Team page',
  saved.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', (v) =>
    (isTimeZone(v) ? '' : 'Use a name like Asia/Kolkata or America/New_York'));

writeFileSync(BRAND, `${JSON.stringify({ name, accent: accent.toLowerCase() === '#c8402a' ? '' : accent, logo }, null, 2)}\n`);

// --dry-run stops here: it saves your answers and builds, without touching Cloudflare.
if (process.argv.includes('--dry-run')) {
  const config = { ...saved, url: url || saved.url || 'https://sentlight.your-subdomain.workers.dev', ownerEmail,
    workerName: saved.workerName || 'sentlight', oldUrls: saved.oldUrls || [], retentionDays: saved.retentionDays || 180, timeZone };
  writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
  build({ config, brand: loadBrand(BRAND) });
  console.log(dim('Dry run: nothing was deployed.'));
  process.exit(0);
}

// Signing in to Cloudflare opens a browser window, once.
console.log(`\n${bold('Checking your Cloudflare sign-in…')}`);
let who = wrangler(['whoami']);
if (!/You are logged in/i.test(who.stdout)) {
  console.log('A browser window will open. Sign in to Cloudflare (a free account is fine) and allow access.');
  wrangler(['login'], { stdio: 'inherit' });
  who = wrangler(['whoami']);
  if (!/You are logged in/i.test(who.stdout)) {
    console.error(red('Not signed in to Cloudflare. Run `npm run setup` again when you\'re ready.'));
    process.exit(1);
  }
}
const accounts = [...who.stdout.matchAll(/│\s*(.+?)\s*│\s*([0-9a-f]{32})\s*│/g)].map(([, label, id]) => ({ label, id }));
if (!accountId && accounts.length > 1) {
  accounts.forEach((a, i) => console.log(`  ${i + 1}. ${a.label}`));
  const pick = await ask('Which Cloudflare account should it go in? Enter the number', '1', (v) =>
    (accounts[Number(v) - 1] ? '' : `Enter a number from 1 to ${accounts.length}`));
  accountId = accounts[Number(pick) - 1].id;
} else if (!accountId && accounts.length === 1) {
  accountId = accounts[0].id;
}

const config = {
  url: url || saved.url || '',
  ownerEmail,
  workerName: saved.workerName || 'sentlight',
  cloudflareAccountId: accountId,
  oldUrls: saved.oldUrls || [],
  retentionDays: saved.retentionDays || 180,
  timeZone,
};
const save = () => writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`);

function deploy() {
  build({ config, brand: loadBrand(BRAND), quiet: true });
  const result = wrangler(['deploy'], { stdio: ['inherit', 'pipe', 'inherit'] });
  if (result.status !== 0) {
    console.error(result.stdout);
    console.error(red('Deploying to Cloudflare failed. The message above says why.'));
    process.exit(1);
  }
  return result.stdout;
}

console.log(`\n${bold('Deploying to Cloudflare…')}`);
if (!config.url) {
  // A workers.dev address is only known after the first deploy, so deploy once to find it, then again with it.
  config.url = 'https://placeholder.workers.dev';
  const output = deploy();
  const found = output.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];
  if (!found) {
    console.error(red('Cloudflare didn\'t give a workers.dev address. Open Workers in the Cloudflare dashboard once to choose a subdomain, then run setup again.'));
    process.exit(1);
  }
  config.url = found;
}
save();
deploy();

rl.close();
console.log(`\n${bold('Choose your admin password')} ${dim('(12 to 128 characters. It isn\'t shown or saved on this computer.)')}`);
for (;;) {
  const password = await askSecret('Password');
  if (password.length < 12 || password.length > 128) { console.log(red('Use 12 to 128 characters.')); continue; }
  if (password !== await askSecret('Type it again')) { console.log(red('Those didn\'t match. Try again.')); continue; }
  const result = wrangler(['secret', 'put', 'OWNER_PASSWORD'], { input: password });
  if (result.status !== 0) {
    console.error(result.stderr || result.stdout);
    console.error(red('Saving the password on Cloudflare failed. Run `npm run setup` again.'));
    process.exit(1);
  }
  break;
}
process.stdin.pause();

console.log(`
${bold(`✓ ${name} is live at ${config.url}`)}

  1. Open ${config.url} and sign in as ${ownerEmail}.
  2. Choose Team to add your teammates. Each person gets their own sign-in.
  3. Choose Get the extension, and follow the steps to add it to Chrome.

${dim('Changed something? Run `npm run deploy`. Your data stays where it is.')}
${dim('Built on Sentlight by Luvai · More apps at https://luvai.dev')}
`);
