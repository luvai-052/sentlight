export const SELF_WINDOW = 30_000;
export const INSTANT_WINDOW = 10_000;
const BURST_WINDOW = 2_000;

/** Reduce a user agent to a coarse category. The raw value is never stored. */
export function clientType(ua = '') {
  const s = ua.trim();
  if (!s) return 'scanner';
  if (/GoogleImageProxy/i.test(s)) return 'gmail-proxy';
  if (/bot\b|crawl|spider|scanner|preview|curl|wget|python|go-http|java\/|headless|barracuda|mimecast|proofpoint|symantec/i.test(s)) return 'scanner';
  if (s === 'Mozilla/5.0') return 'privacy-proxy';
  return 'direct';
}

const isNear = (event, view) => Math.abs(view.at - event.at) <= SELF_WINDOW;

/** Whether a teammate was viewing the email. Each person chooses if these opens and clicks count. */
export const hasTeamView = (event, views) => views.some((v) => v.team && isNear(event, v));
export const TEAM_RESULT = { signal: 'ignored', reason: 'A teammate was viewing this email at about the same time' };

const result = (signal, reason) => ({ signal, reason });

/** signal: ignored | automated | possible | likely. Always paired with a plain reason. */
export function classify(event, message, selfViews, siblings) {
  if (!message.sent_at || event.at < message.sent_at) {
    return result('ignored', 'Happened before the email was sent');
  }
  if (event.own) return result('ignored', 'Loaded by your own Gmail window');
  if (selfViews.some((v) => !v.team && isNear(event, v))) {
    return result('ignored', 'You were viewing this email at about the same time');
  }
  if (event.client === 'scanner') {
    return result('automated', 'Looks like a security scanner or other automated tool');
  }
  const delay = event.at - message.sent_at;
  if (delay < INSTANT_WINDOW) {
    const s = Math.max(1, Math.round(delay / 1000));
    return result('automated', `Happened ${s} second${s === 1 ? '' : 's'} after sending, which is unusually fast`);
  }
  if (event.kind === 'click') {
    const burst = siblings.some((e) => e.kind === 'click' && e.link_token !== event.link_token &&
      Math.abs(e.at - event.at) <= BURST_WINDOW);
    if (burst) return result('automated', 'Several links were followed almost at once');
    return result('likely', 'A single link was followed, with no signs of automation');
  }
  if (event.client === 'privacy-proxy') {
    return result('possible', 'A mail privacy service may have loaded the image automatically');
  }
  if (event.client === 'gmail-proxy') {
    return result('likely', "Gmail's image service loaded the image, usually when an email is opened");
  }
  return result('likely', 'The image loaded, with no signs of automation');
}
