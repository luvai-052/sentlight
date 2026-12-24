// npm start: runs the server without Cloudflare, for Docker, Railway or any computer with Node.
// Builds the website and extension from the server's own settings first, so they always match its address.
import { isPublicHttps, parseOtherUrls } from '../server/src/origin.js';
import { buildSite, loadBrand } from './build.mjs';

try {
  const url = process.env.BASE_URL ? new URL(process.env.BASE_URL).origin : '';
  const ready = Boolean(url) && isPublicHttps(url);
  const brand = loadBrand();
  buildSite(ready ? { url, oldUrls: parseOtherUrls(process.env.OTHER_URLS, url) } : null, brand);
  console.log(ready ? `Built ${brand.name} for ${url}` : 'The extension download needs BASE_URL to be a public HTTPS address.');
  await import('../server/index.js');
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
