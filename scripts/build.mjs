// Builds your own copy of Sentlight from the source, sentlight.config.json and brand.json:
//   dist/public      the website, with your name, colour and logo
//   dist/extension   the Chrome extension, set up for your server and packed as a download
//   server/wrangler.jsonc  the Cloudflare settings
// Run it with `npm run build`. `npm run setup` and `npm run deploy` run it for you.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { isTimeZone } from '../server/src/origin.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const at = (...parts) => join(ROOT, ...parts);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

// The developer credit. It stays in every copy, whatever the brand is called.
export const CREDIT = 'Built on Sentlight by Luvai. More apps at luvai.dev.';

export const DEFAULT_BRAND = { name: 'Sentlight', accent: '', logo: '' };

export function loadBrand(file = at('brand.json')) {
  const brand = { ...DEFAULT_BRAND, ...(existsSync(file) ? readJson(file) : {}) };
  brand.name = String(brand.name || '').trim();
  // Only simple names, so they can go anywhere in the code and the pages without breaking them.
  if (!/^[\p{L}\p{N}][\p{L}\p{N} &.+-]{0,29}$/u.test(brand.name)) {
    throw new Error('brand.json: name must be 1 to 30 letters, numbers, spaces or & . + -');
  }
  if (brand.accent && !/^#[0-9a-f]{6}$/i.test(brand.accent)) throw new Error('brand.json: accent must look like #c8402a, or be empty');
  if (brand.logo) {
    brand.logo = resolve(ROOT, brand.logo);
    if (!/\.png$/i.test(brand.logo) || !existsSync(brand.logo)) throw new Error('brand.json: logo must be the path to a square PNG file, or empty');
  }
  return brand;
}

export function loadConfig(file = at('sentlight.config.json')) {
  if (!existsSync(file)) throw new Error('sentlight.config.json is missing. Run `npm run setup` first.');
  const config = { workerName: 'sentlight', oldUrls: [], retentionDays: 180, timeZone: 'UTC', cloudflareAccountId: '', ...readJson(file) };
  config.url = String(config.url || '').replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(config.url)) throw new Error('sentlight.config.json: url must look like https://track.example.com');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.ownerEmail || '')) throw new Error('sentlight.config.json: ownerEmail must be an email address');
  if (!/^[a-z0-9-]{1,54}$/.test(config.workerName)) throw new Error('sentlight.config.json: workerName must be lowercase letters, numbers and dashes');
  if (!isTimeZone(config.timeZone)) throw new Error('sentlight.config.json: timeZone must be a name such as Asia/Kolkata');
  for (const old of config.oldUrls) if (!/^https:\/\/[a-z0-9.-]+$/i.test(old)) throw new Error(`sentlight.config.json: ${old} in oldUrls isn't an address`);
  return config;
}

/** Swaps the product name in text people see. Code names such as X-Sentlight and SentlightServer stay. */
const rename = (text, name) => (name === 'Sentlight' ? text : text.replace(/(?<![\w-])Sentlight(?![\w-])/g, name));

const accentCss = (accent) => `
/* Brand colour from brand.json */
:root, :root:is(*) {
  --accent: ${accent};
  --accent-hover: color-mix(in oklab, ${accent} 88%, black);
  --accent-edge: color-mix(in oklab, ${accent} 62%, black);
}
`;

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === '.DS_Store') return [];
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}

/** A plain .zip file, so the build needs nothing but Node. */
export function zip(sourceDir, folderName) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const file of files(sourceDir).sort()) {
    const name = Buffer.from(`${folderName}/${relative(sourceDir, file).split('\\').join('/')}`);
    const data = readFileSync(file);
    const packed = deflateRawSync(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(8, 8); header.writeUInt32LE(0x00210000, 10); // 1 Jan 1980, so builds match
    header.writeUInt32LE(crc32(data), 14); header.writeUInt32LE(packed.length, 18); header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10); entry.writeUInt32LE(0x00210000, 12); entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(header, name, packed);
    central.push(entry, name);
    offset += header.length + name.length + packed.length;
  }
  const size = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

/** Reads release.json and checks it matches the extension's version. */
export function loadRelease() {
  const { version } = readJson(at('extension', 'manifest.json'));
  const release = readJson(at('release.json'));
  const isVersion = (v) => typeof v === 'string' && /^\d{1,4}(\.\d{1,4}){1,3}$/.test(v);
  const fail = (message) => { throw new Error(`release.json: ${message}`); };
  if (release.version !== version) fail(`version must be ${version}, the same as extension/manifest.json`);
  if (!isVersion(version) || !isVersion(release.importantVersion)) fail('version and importantVersion must look like 1.2.3');
  if (release.importantVersion.localeCompare(version, 'en', { numeric: true }) > 0) fail("importantVersion can't be newer than version");
  if (typeof release.notes !== 'string' || !release.notes.trim() || release.notes.length > 160) fail('notes must be 1 to 160 characters');
  return { version, notes: release.notes, importantVersion: release.importantVersion };
}

/** The Chrome extension, pointed at one server. */
export function buildExtension({ url, oldUrls = [] }, brand, out) {
  rmSync(out, { recursive: true, force: true });
  cpSync(at('extension'), out, { recursive: true, filter: (src) => !src.endsWith('.DS_Store') });
  const edit = (name, change) => writeFileSync(join(out, name), change(readFileSync(join(out, name), 'utf8')));
  const replaceOnce = (text, pattern, value, name) => {
    if (!pattern.test(text)) throw new Error(`Can't find ${pattern} in extension/${name}`);
    return text.replace(pattern, value);
  };

  edit('background.js', (t) => {
    t = replaceOnce(t, /^const SERVER = '[^']*';/m, `const SERVER = '${url}';`, 'background.js');
    t = replaceOnce(t, /^const OLD_SERVERS = \[[^\]]*\];/m, `const OLD_SERVERS = ${JSON.stringify(oldUrls).replaceAll('"', "'")};`, 'background.js');
    return rename(t, brand.name);
  });
  edit('options.js', (t) => rename(replaceOnce(t, /^const DEFAULT_SERVER = '[^']*';/m, `const DEFAULT_SERVER = '${url}';`, 'options.js'), brand.name));
  for (const name of ['content.js', 'site.js', 'options.html']) edit(name, (t) => rename(t, brand.name));
  if (brand.accent) {
    edit('options.css', (t) => t + accentCss(brand.accent));
    edit('content.css', (t) => t.replaceAll('#c8402a', brand.accent).replaceAll('#94301f', `color-mix(in oklab, ${brand.accent} 62%, black)`));
  }
  if (brand.logo) for (const size of [16, 48, 128]) copyFileSync(brand.logo, join(out, 'icons', `${size}.png`));

  const manifest = readJson(join(out, 'manifest.json'));
  manifest.name = `${brand.name} for Gmail`;
  manifest.description = `Track your sent emails with honest open and click signals, on your own server. ${CREDIT}`.slice(0, 132);
  manifest.host_permissions = [`${url}/*`];
  manifest.content_scripts.find((c) => c.js.includes('site.js')).matches = [`${url}/*`];
  manifest.action.default_title = `Open ${brand.name}`;
  manifest.author = 'Luvai';
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** The website. */
export function buildPublic(brand, out) {
  rmSync(out, { recursive: true, force: true });
  cpSync(at('server', 'public'), out, {
    recursive: true,
    filter: (src) => !/(\.DS_Store|sentlight-extension\.zip|extension\.json)$/.test(src),
  });
  for (const name of ['index.html', 'app.js']) {
    const file = join(out, name);
    let text = rename(readFileSync(file, 'utf8'), brand.name);
    if (brand.logo && name === 'index.html') {
      text = text.replace(/<svg class="icon logo"( aria-hidden="true")?><use href="#i-logo"\/><\/svg>/g, '<img class="icon logo" src="/icon-128.png" alt="">');
    }
    writeFileSync(file, text);
  }
  if (brand.accent) writeFileSync(join(out, 'styles.css'), readFileSync(join(out, 'styles.css'), 'utf8') + accentCss(brand.accent));
  if (brand.logo) for (const name of ['favicon.png', 'icon-128.png']) copyFileSync(brand.logo, join(out, name));
}

/** Cloudflare's settings. Never rename the database class after the first deploy. */
export function wranglerConfig(config) {
  const custom = !config.url.endsWith('.workers.dev');
  return {
    name: config.workerName,
    main: 'src/worker.js',
    compatibility_date: '2026-08-01',
    compatibility_flags: ['nodejs_compat'],
    workers_dev: !custom,
    ...(custom ? { routes: [{ pattern: new URL(config.url).hostname, custom_domain: true }] } : {}),
    preview_urls: false,
    assets: { directory: '../dist/public', binding: 'ASSETS', run_worker_first: true },
    durable_objects: { bindings: [{ name: 'SENTLIGHT', class_name: 'SentlightServer' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['SentlightServer'] }],
    vars: {
      RETENTION_DAYS: String(config.retentionDays),
      TIME_ZONE: config.timeZone,
      BASE_URL: config.url,
      OTHER_URLS: config.oldUrls.join(','),
      OWNER_EMAIL: config.ownerEmail,
    },
    observability: { enabled: false },
  };
}

/** The website with the extension as a download. Without an address, only the website. */
export function buildSite(config, brand, out = at('dist')) {
  const release = loadRelease();
  mkdirSync(out, { recursive: true });
  buildPublic(brand, join(out, 'public'));
  rmSync(join(out, 'extension'), { recursive: true, force: true });
  if (config) {
    buildExtension(config, brand, join(out, 'extension'));
    writeFileSync(join(out, 'public', 'sentlight-extension.zip'), zip(join(out, 'extension'), `${brand.name} Extension`));
    writeFileSync(join(out, 'public', 'extension.json'), `${JSON.stringify(release, null, 2)}\n`);
  }
  return release;
}

export function build({ config = loadConfig(), brand = loadBrand(), quiet = false } = {}) {
  const release = buildSite(config, brand);
  writeFileSync(at('server', 'wrangler.jsonc'),
    `// Made by \`npm run build\` from sentlight.config.json. Edit that file instead.\n${JSON.stringify(wranglerConfig(config), null, 2)}\n`);
  if (!quiet) console.log(`Built ${brand.name} ${release.version} for ${config.url}`);
  return release;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    build();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
