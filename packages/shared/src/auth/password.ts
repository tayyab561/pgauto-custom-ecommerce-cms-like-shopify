import { hash, verify } from '@node-rs/argon2';
import type { Algorithm } from '@node-rs/argon2';

// @node-rs/argon2 declares Algorithm as an ambient const enum, which
// isolatedModules forbids importing as a value. Argon2id is 2 in that enum.
const ARGON2ID = 2 as Algorithm;

/**
 * argon2id with OWASP's second recommended parameter set (ADR 0003).
 * Changing these invalidates nothing — argon2 encodes its parameters in the
 * hash string, so existing hashes keep verifying with their original settings.
 */
const ARGON2_OPTIONS = {
  algorithm: ARGON2ID,
  memoryCost: 19456, // 19 MiB
  timeCost: 2,
  parallelism: 1,
} as const;

export async function hashPassword(plaintext: string): Promise<string> {
  return hash(plaintext, ARGON2_OPTIONS);
}

/**
 * Returns false rather than throwing on a malformed stored hash: a corrupted
 * row must read as "wrong password", never as a server error that leaks which
 * accounts have broken hashes.
 */
export async function verifyPassword(storedHash: string, plaintext: string): Promise<boolean> {
  try {
    return await verify(storedHash, plaintext, ARGON2_OPTIONS);
  } catch {
    return false;
  }
}

/** True when a hash was produced with weaker settings and should be upgraded on next login. */
export function needsRehash(storedHash: string): boolean {
  const m = /\$m=(\d+),t=(\d+),p=(\d+)/.exec(storedHash);
  if (!m || !storedHash.startsWith('$argon2id$')) return true;
  return (
    Number(m[1]) < ARGON2_OPTIONS.memoryCost ||
    Number(m[2]) < ARGON2_OPTIONS.timeCost ||
    Number(m[3]) < ARGON2_OPTIONS.parallelism
  );
}
