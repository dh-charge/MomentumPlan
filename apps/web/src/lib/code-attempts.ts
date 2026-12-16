import { createHash, randomUUID } from "crypto";
import type { PrismaClient } from "@prisma/client";

/**
 * Brute-force protection for 6-digit access codes.
 *
 * A code is a long-lived credential with only 1,000,000 possible values, so
 * unthrottled guessing would eventually match *someone's* code. Failed attempts
 * are recorded as rows in the existing Auth.js `VerificationToken` table (no
 * extra schema / D1 migration needed) and checked before each lookup:
 *
 * - per client (hashed IP): at most CLIENT_MAX failures per CLIENT_WINDOW
 * - globally: at most GLOBAL_MAX failures per GLOBAL_WINDOW, which slows a
 *   sweep spread across many IPs to a crawl
 *
 * A successful login deliberately does NOT clear the counters — otherwise an
 * attacker could interleave their own valid code to reset the budget.
 */

const PREFIX = "code-fail:";
const CLIENT_WINDOW_MS = 15 * 60_000;
const CLIENT_MAX = 10;
const GLOBAL_WINDOW_MS = 60 * 60_000;
const GLOBAL_MAX = 100;

export const CODE_RATE_LIMIT_MESSAGE =
  "Too many incorrect codes. Wait a few minutes and try again.";

/** Stable, non-reversible identifier for the caller (we don't store raw IPs). */
export function clientFingerprint(req: Request | undefined): string {
  const h = req?.headers;
  const ip =
    h?.get("cf-connecting-ip") ??
    h?.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    h?.get("x-real-ip") ??
    "unknown";
  return createHash("sha256").update(ip).digest("hex").slice(0, 32);
}

/**
 * Rows expire GLOBAL_WINDOW after the failure. A row created within the last
 * CLIENT_WINDOW therefore expires later than now + (GLOBAL_WINDOW - CLIENT_WINDOW).
 */
export async function isCodeLoginLimited(
  db: PrismaClient,
  client: string,
  now = new Date()
): Promise<boolean> {
  const clientCutoff = new Date(now.getTime() + GLOBAL_WINDOW_MS - CLIENT_WINDOW_MS);
  const [clientFails, globalFails] = await Promise.all([
    db.verificationToken.count({
      where: { identifier: PREFIX + client, expires: { gt: clientCutoff } },
    }),
    db.verificationToken.count({
      where: { identifier: { startsWith: PREFIX }, expires: { gt: now } },
    }),
  ]);
  return clientFails >= CLIENT_MAX || globalFails >= GLOBAL_MAX;
}

export async function recordCodeLoginFailure(
  db: PrismaClient,
  client: string,
  now = new Date()
): Promise<void> {
  await db.verificationToken.create({
    data: {
      identifier: PREFIX + client,
      token: PREFIX + randomUUID(),
      expires: new Date(now.getTime() + GLOBAL_WINDOW_MS),
    },
  });
  // Opportunistic cleanup so the table does not grow without bound.
  await db.verificationToken
    .deleteMany({ where: { identifier: { startsWith: PREFIX }, expires: { lte: now } } })
    .catch(() => undefined);
}
