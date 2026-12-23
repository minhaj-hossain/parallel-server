import crypto from "node:crypto";

export function normalizeIp(rawIp: string | undefined): string {
  if (!rawIp) return "unknown";
  // Strip IPv4-mapped IPv6 prefix (e.g. "::ffff:127.0.0.1" -> "127.0.0.1")
  return rawIp.startsWith("::ffff:") ? rawIp.slice(7) : rawIp;
}

export function hashWithSalt(value: string, salt: string): string {
  return crypto.createHash("sha256").update(`${salt}:${value}`).digest("hex");
}

export function safeCompareHash(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isBanActive(device: {
  isBanned: boolean;
  banExpiresAt: Date | null;
}): boolean {
  if (!device.isBanned) return false;
  if (!device.banExpiresAt) return true; // Permanent ban
  return device.banExpiresAt.getTime() > Date.now();
}
