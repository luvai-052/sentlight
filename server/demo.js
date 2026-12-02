// Runs the dashboard on this computer with fictional, in-memory data. Nothing is saved.
import { createServer } from 'node:http';
import { createApp } from './src/app.js';
import { dashboardFiles, openDatabase } from './src/node.js';
import { createStore, OWNER } from './src/store.js';

const EMAIL = 'owner@demo.example';
const PASSWORD = 'local-demo-password'; // Only for this demo
const PORT = Number(process.env.PORT || 8788);
const HOUR = 3_600_000;
const real = Date.now();
let clock = real;
let live = false;
const now = () => (live ? Date.now() : clock);
const store = createStore(openDatabase(':memory:'), { email: EMAIL, password: PASSWORD }, now);
const box = store.mailbox(OWNER);
store.users.create({ name: 'Maya Example', email: 'maya@demo.example', role: 'admin', passwordHash: null });
store.users.create({ name: 'Theo Example', email: 'theo@demo.example', role: 'member', passwordHash: null });

function add(hoursAgo, to, subject, links, activity) {
  clock = real - hoursAgo * HOUR;
  const sentAt = clock;
  const m = box.create({ recipients: [to].flat(), subject, links, reminderDays: 3 });
  box.markSent(m.id, sentAt);
  for (const [secondsLater, action] of activity) {
    clock = sentAt + secondsLater * 1000;
    action(m);
  }
}
const open = (client = 'gmail-proxy', from = {}) => (m) => store.recordOpen(m.pixelToken, client, false, from);
const MAC = { ua: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0 Safari/537.36', country: 'IN' };
const ELSEWHERE = { ua: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Edg/140.0', country: 'DE' };
const click = (i = 0) => (m) => store.recordClick(m.links[i].token, 'direct');
const ownView = (m) => box.selfView({ pixelToken: m.pixelToken });

add(100, 'maya@northfield.example', 'Workshop proposal and dates', ['https://example.com/proposal'], [
  [2, open('direct')], [4100, open()], [4160, click()], [90000, open()],
]);
add(80, 'accounts@harbour.example', 'Invoice 1042', [], []);
add(30, 'theo@lumen.example', 'Notes from our call', ['https://example.com/notes', 'https://example.com/plan'], [
  [600, open('privacy-proxy')], [900, click(0)], [901, click(1)],
]);
add(26, 'priya@studio.example', 'Portfolio review', ['https://example.com/portfolio'], [
  [1800, open()], [1900, click()], [9000, (m) => box.replyDetected(m.id)],
]);
add(8, ['sam@fieldwork.example', 'maya@northfield.example', 'theo@lumen.example'], 'Team planning agenda', [], [
  [900, open()], [2400, open()], [5000, open('privacy-proxy')], [9000, open()],
]);
add(5, 'jordan@atlas.example', 'Quick question about the venue', [], [
  [300, open()], [305, ownView], [5400, open()],
]);
add(1, 'sam@fieldwork.example', 'Introduction', [], [[3, open('scanner')]]);
// Hot leads: read three separate times, possibly forwarded, and opened again after weeks
add(50, 'lena@kestrel.example', 'Pricing for the spring cohort', [], [
  [1200, open()], [20000, open()], [150000, open()],
]);
add(20, 'arjun@meridian.example', 'Rollout plan and quote', ['https://example.com/quote'], [
  [900, open('direct', MAC)], [3600, click()], [40000, open('direct', ELSEWHERE)],
]);
add(26 * 24, 'noor@tidewater.example', 'Following up on the pilot', [], [
  [7200, open()], [25 * 86400, open()],
]);
// Example activity for the team screen
const [, maya, theo] = store.users.list();
clock = real - 12 * 24 * HOUR;
const old = store.mailbox(maya.id).create({ recipients: ['sam@fieldwork.example'], subject: 'Hello', links: [], reminderDays: 0 });
store.mailbox(maya.id).markSent(old.id, clock);
clock = real - HOUR;
store.users.extensionSeen(store.users.internal(OWNER));
store.users.extensionSeen(store.users.internal(theo.id));
for (const [id, version] of [[OWNER, '0.8.0'], [maya.id, '0.7.5'], [theo.id, null]]) {
  const { token } = store.sessions.create(id, 'extension');
  store.sessions.seen(token, store.sessions.find(token, 'extension'), version);
}
box.neverTrack.add('friend@personal.example');
store.teamNeverTrack.add('@demo.example');
store.teamNeverTrack.add('legal@northfield.example');
live = true;

const app = createApp({ store, baseUrl: `http://localhost:${PORT}`, trackingReady: false, files: dashboardFiles() });
createServer(app).listen(PORT, '127.0.0.1', () => {
  console.log(`Demo dashboard: http://localhost:${PORT}`);
  console.log('The demo email and password are at the top of demo.js');
});
