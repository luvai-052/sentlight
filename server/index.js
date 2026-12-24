import { createServer } from 'node:http';
import { createApp } from './src/app.js';
import { loadConfig } from './src/config.js';
import { dashboardFiles, openDatabase } from './src/node.js';
import { createStore } from './src/store.js';

const config = loadConfig();
const store = createStore(openDatabase(config.dbPath), config.owner, Date.now, { timeZone: config.timeZone });
store.purge(config.retentionDays);
setInterval(() => store.purge(config.retentionDays), 12 * 3_600_000).unref();

const server = createServer(createApp({ ...config, store, files: dashboardFiles() }));
server.listen(config.port, config.host, () => {
  console.log(`Sentlight is running on ${config.host}:${config.port}`);
  console.log(`Public address: ${config.baseUrl}`);
  console.log(`Owner sign-in email: ${config.owner.email}`);
  if (config.passwordFile) console.log(`Owner password is saved in: ${config.passwordFile}`);
  if (!config.trackingReady) {
    console.log('Email tracking is off until BASE_URL is a public HTTPS address. The dashboard still works.');
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => { store.close(); process.exit(0); });
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
