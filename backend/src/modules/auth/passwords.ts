import { hash, verify } from "@node-rs/argon2";

const OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const; // OWASP argon2id minimum profile

export const hashPassword = (pw: string) => hash(pw, OPTS);

let dummy: Promise<string> | undefined;
/** Used so that unknown-email logins cost the same as real ones (timing side channel). */
const dummyHash = () => (dummy ??= hash("dummy-password-for-timing", OPTS));

export async function verifyPassword(hashed: string | null, pw: string): Promise<boolean> {
  try {
    const ok = await verify(hashed ?? (await dummyHash()), pw);
    return ok && hashed !== null;
  } catch {
    return false;
  }
}
