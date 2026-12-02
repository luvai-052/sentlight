// npm run deploy: builds your copy and puts it on Cloudflare. Your data stays where it is.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { build, loadConfig, ROOT } from './build.mjs';

try {
  const config = loadConfig();
  build({ config });
  const result = spawnSync(process.execPath, [join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'deploy', ...process.argv.slice(2)], {
    cwd: join(ROOT, 'server'), stdio: 'inherit',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', ...(config.cloudflareAccountId ? { CLOUDFLARE_ACCOUNT_ID: config.cloudflareAccountId } : {}) },
  });
  process.exit(result.status ?? 1);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
