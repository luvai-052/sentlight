// The parts that only work in Node: a database file and dashboard files on disk.
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => db.prepare(sql),
    transaction(work) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    close: () => db.close(),
  };
}

// The built website (npm run build) has your brand. Without a build, the plain source is used.
const built = new URL('../../dist/public/', import.meta.url);
const source = new URL('../public/', import.meta.url);
const file = (name, type) => {
  const where = [built, source].map((dir) => new URL(name, dir)).find((url) => existsSync(url));
  return where ? { type, body: readFileSync(where) } : null;
};
export const dashboardFiles = () => Object.fromEntries(Object.entries({
  '/': file('index.html', 'text/html; charset=utf-8'),
  '/app.js': file('app.js', 'text/javascript; charset=utf-8'),
  '/styles.css': file('styles.css', 'text/css; charset=utf-8'),
  '/favicon.png': file('favicon.png', 'image/png'),
  '/icon-128.png': file('icon-128.png', 'image/png'),
  '/fonts/bricolage.woff2': file('fonts/bricolage.woff2', 'font/woff2'),
  '/fonts/geist.woff2': file('fonts/geist.woff2', 'font/woff2'),
  '/fonts/geist-mono.woff2': file('fonts/geist-mono.woff2', 'font/woff2'),
  '/extension.json': file('extension.json', 'application/json'),
  '/sentlight-extension.zip': file('sentlight-extension.zip', 'application/zip'),
}).filter(([, value]) => value));
