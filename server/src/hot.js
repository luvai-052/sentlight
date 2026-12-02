// Hot-lead signs: patterns in an email's likely activity that suggest real interest.
// Like classify.js, this only depends on saved data, never the current time.
const DAY = 86_400_000;
export const SESSION_GAP = 5 * 60_000; // Mail apps can load an image several times, so a burst counts as one read.
export const HOT_READS = 3;
export const QUIET_DAYS = 14;

/**
 * events: classified events, oldest first, with `device` and `country` where known.
 * Returns signs in time order: { type: 'repeat' | 'forward' | 'revived', at, eventId, ...details }.
 */
export function hotSigns(events, sentAt, recipientCount = 1) {
  const likely = events.filter((e) => e.signal === 'likely' && e.at >= sentAt).sort((a, b) => a.at - b.at);
  const signs = [];

  // Opened again and again: separate reads, not one mail app loading the image twice.
  // In a group email each person may read it once, so every extra person needs one more read.
  const needed = HOT_READS + recipientCount - 1;
  let reads = 0;
  let last = null;
  for (const e of likely.filter((item) => item.kind === 'open')) {
    if (last === null || e.at - last >= SESSION_GAP) {
      reads += 1;
      if (reads === needed) signs.push({ type: 'repeat', at: e.at, eventId: e.id, reads });
    }
    last = e.at;
  }

  // Possibly forwarded: a new country, or more devices than the recipients would usually use.
  // Gmail and privacy services hide the reader's device and place, so only direct loads count here.
  const places = new Set();
  const devices = new Set();
  for (const e of likely) {
    if (!e.device) continue;
    const newPlace = Boolean(e.country) && places.size > 0 && !places.has(e.country);
    if (e.country) places.add(e.country);
    devices.add(e.device);
    if ((newPlace && places.size > recipientCount) || devices.size > recipientCount * 2) {
      signs.push({ type: 'forward', at: e.at, eventId: e.id, country: newPlace ? e.country : null });
      break;
    }
  }

  // Back after a quiet spell: the first sign of life in two weeks or more.
  let previous = sentAt;
  for (const e of likely) {
    const quiet = e.at - previous;
    if (quiet >= QUIET_DAYS * DAY) {
      signs.push({ type: 'revived', at: e.at, eventId: e.id, quietDays: Math.floor(quiet / DAY), first: previous === sentAt });
    }
    previous = e.at;
  }

  return signs.sort((a, b) => a.at - b.at);
}
