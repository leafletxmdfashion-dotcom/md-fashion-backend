import argon2 from "argon2";

import { AppError, ErrorCode } from "../../lib/errors";
import { generateToken } from "../../lib/crypto";
import { logger } from "../../lib/logger";

export const PASSWORD_MIN_LENGTH = 6;
// Long passphrases are welcome; the cap bounds Argon2 work per request.
export const PASSWORD_MAX_LENGTH = 128;

// OWASP 2024 Argon2id baseline: 19 MiB memory, 2 iterations, 1 lane.
const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

// The few rules people can follow at a glance (the frontend shows them as a live checklist,
// features/auth/lib/password-rules.ts; keep both in step). They stop the guesses tried
// first: one key held down, a straight run of keys, the best-known passwords.
const RUNS = ["0123456789", "abcdefghijklmnopqrstuvwxyz", "qwertyuiop", "asdfghjkl", "zxcvbnm"];
const COMMON_PASSWORDS = new Set([
  "password",
  "passw0rd",
  "p@ssw0rd",
  "password1",
  "password12",
  "password123",
  "iloveyou",
  "welcome",
  "welcome1",
  "welcome123",
  "letmein",
  "admin",
  "admin123",
  "administrator",
  "abc123",
  "abc12345",
  "123123",
  "123321",
  "112233",
  "121212",
  "123qwe",
  "qwe123",
  "1q2w3e",
  "1q2w3e4r",
  "1qaz2wsx",
  "qwerty123",
  "changeme",
  "trustno1",
  "sunshine",
  "princess",
  "football",
  "baseball",
  "monkey",
  "dragon",
  "master",
  "superman",
  "michael",
  "computer",
  "whatever",
  "garment",
  "garments",
  "nepal123",
  "kathmandu",
]);

/** A best-known password, also with digits or symbols tacked on the end (password1234). */
function isCommon(lowered: string): boolean {
  return COMMON_PASSWORDS.has(lowered) || COMMON_PASSWORDS.has(lowered.replace(/[\d\W_]+$/, ""));
}

/** A straight run of neighbouring keys, forwards or backwards: 123456, 987654, abcdef, qwerty. */
function isRun(lowered: string): boolean {
  return RUNS.some((run) => run.includes(lowered) || run.split("").reverse().join("").includes(lowered));
}

// NFKC so visually identical passphrases typed on different keyboards/OSes hash the same.
function normalize(password: string): string {
  return password.normalize("NFKC");
}

export function assertPasswordPolicy(
  password: string,
  context: { email?: string | null; phone?: string | null; name?: string } = {},
): void {
  const candidate = normalize(password);
  const lowered = candidate.toLowerCase();
  const reasons: string[] = [];

  if (candidate.length < PASSWORD_MIN_LENGTH) reasons.push(`Use at least ${PASSWORD_MIN_LENGTH} characters.`);
  if (candidate.length > PASSWORD_MAX_LENGTH) reasons.push(`Use at most ${PASSWORD_MAX_LENGTH} characters.`);
  if (/^(.)\1+$/.test(candidate)) reasons.push("Don’t repeat one character (like 999999).");
  else if (isRun(lowered)) reasons.push("Don’t use a straight run of keys (like 123456 or abcdef).");
  else if (isCommon(lowered)) reasons.push("Too common (like password123). Choose something less predictable.");
  const email = context.email?.toLowerCase();
  const localPart = email?.split("@")[0];
  if (email && (lowered === email || (localPart && localPart.length >= 4 && lowered === localPart))) {
    reasons.push("Password must not match your email address.");
  }
  const phoneDigits = context.phone?.replace(/\D/g, "");
  if (phoneDigits && candidate.replace(/\D/g, "") === phoneDigits && /^[\d\s+()-]+$/.test(candidate)) {
    reasons.push("Password must not match your phone number.");
  }
  if (context.name && lowered === context.name.trim().toLowerCase()) {
    reasons.push("Password must not match your name.");
  }

  if (reasons.length > 0) {
    throw new AppError(400, ErrorCode.PASSWORD_TOO_WEAK, "Password does not meet requirements.", {
      newPassword: reasons,
    });
  }
}

export function hashPassword(password: string): Promise<string> {
  return argon2.hash(normalize(password), ARGON2_OPTIONS);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, normalize(password));
  } catch (error) {
    // A malformed stored hash is a data problem, never a successful login.
    logger.error({ err: error }, "password hash verification failed");
    return false;
  }
}

export function passwordNeedsRehash(hash: string): boolean {
  return argon2.needsRehash(hash, ARGON2_OPTIONS);
}

// Verifying against a throwaway hash keeps "unknown account" responses as slow as
// "wrong password" ones, removing a timing oracle for user enumeration.
let dummyHash: Promise<string> | undefined;

export async function verifyDummyPassword(password: string): Promise<void> {
  dummyHash ??= hashPassword(generateToken());
  await verifyPassword(await dummyHash, password);
}
