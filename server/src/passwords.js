import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 128;

/** Salted scrypt hashes. Checks run one at a time to limit memory use. */
export function createPasswords({ N = 16_384, r = 8, p = 5 } = {}) {
  let queue = Promise.resolve();

  function derive(password, salt, cost) {
    const run = queue.then(() => new Promise((resolve, reject) => {
      scrypt(password.normalize('NFKC'), salt, 32, { ...cost, maxmem: 64 * 1024 * 1024 },
        (err, key) => (err ? reject(err) : resolve(key)));
    }));
    queue = run.catch(() => {});
    return run;
  }

  return {
    async hash(password) {
      const salt = randomBytes(16);
      const key = await derive(password, salt, { N, r, p });
      return ['scrypt', N, r, p, salt.toString('base64url'), key.toString('base64url')].join('$');
    },

    /** With no stored hash, this still does the same work, so timing doesn't reveal which accounts exist. */
    async verify(password, stored) {
      const [, sn, sr, sp, salt, expected] = stored?.split('$') ?? [];
      const cost = stored ? { N: Number(sn), r: Number(sr), p: Number(sp) } : { N, r, p };
      const key = await derive(password, stored ? Buffer.from(salt, 'base64url') : Buffer.alloc(16), cost);
      return Boolean(stored) && timingSafeEqual(key, Buffer.from(expected, 'base64url'));
    },
  };
}
