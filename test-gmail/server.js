// Runs the real extension scripts on a mock Gmail page, using the real server code and in-memory data.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { buildExtension, DEFAULT_BRAND } from '../scripts/build.mjs';
import { createApp } from '../server/src/app.js';
import { openDatabase } from '../server/src/node.js';
import { createPasswords } from '../server/src/passwords.js';

// The tests use an extension built for a made-up server, the same way npm run build makes yours.
buildExtension({ url: 'https://track.sentlight.example', oldUrls: ['https://old.sentlight.example'] },
  DEFAULT_BRAND, fileURLToPath(new URL('./.build/extension', import.meta.url)));
import { createStore } from '../server/src/store.js';

const PORT = Number(process.env.PORT || 8790);
// Local tests only. Uses a weaker password check to keep the tests fast.
const owner = { email: 'owner@mock.example', password: 'mock-gmail-test-password' };
const passwords = createPasswords({ N: 1024, p: 1 });
const app = createApp({
  store: createStore(openDatabase(':memory:'), owner), passwords, baseUrl: `http://localhost:${PORT}`,
  otherUrls: ['https://old.example.com'], trackingReady: true,
});
const files = {
  '/mock': ['./index.html', 'text/html; charset=utf-8'],
  '/mock/tests.js': ['./tests.js', 'text/javascript'],
  '/mock/chrome.js': ['./chrome.js', 'text/javascript'],
  '/mock/background.js': ['./.build/extension/background.js', 'text/javascript'],
  '/mock/content.js': ['./.build/extension/content.js', 'text/javascript'],
  '/mock/content.css': ['./.build/extension/content.css', 'text/css'],
  '/mock/options.html': ['./.build/extension/options.html', 'text/html; charset=utf-8'],
  '/mock/options.js': ['./.build/extension/options.js', 'text/javascript'],
  '/mock/options.css': ['./.build/extension/options.css', 'text/css'],
  '/mock/fonts/geist.woff2': ['./.build/extension/fonts/geist.woff2', 'font/woff2'],
  '/mock/fonts/bricolage.woff2': ['./.build/extension/fonts/bricolage.woff2', 'font/woff2'],
};

createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (!Object.hasOwn(files, path)) return app(req, res);
  const [file, type] = files[path];
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(readFileSync(new URL(file, import.meta.url)));
}).listen(PORT, '127.0.0.1', () => console.log(`Mock Gmail tests: http://localhost:${PORT}/mock`));
