import { describe, expect, it } from "vitest";
import {
  hashWithSalt,
  isBanActive,
  normalizeIp,
  safeCompareHash,
} from "../src/socket/security";

describe("socket security helpers", () => {
  it("normalizes IPv4-mapped IPv6 addresses and missing IPs", () => {
    expect(normalizeIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeIp("203.0.113.42")).toBe("203.0.113.42");
    expect(normalizeIp(undefined)).toBe("unknown");
  });

  it("produces deterministic salted SHA-256 hex hashes that vary with salt", () => {
    const hashA1 = hashWithSalt("secret-device-token", "salt-one");
    const hashA2 = hashWithSalt("secret-device-token", "salt-one");
    const hashB = hashWithSalt("secret-device-token", "salt-two");

    expect(hashA1).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA1).toBe(hashA2);
    expect(hashA1).not.toBe(hashB);
  });

  it("compares hashes in constant time safely", () => {
    const hashA = hashWithSalt("abc", "salt");
    const hashB = hashWithSalt("xyz", "salt");

    expect(safeCompareHash(hashA, hashA)).toBe(true);
    expect(safeCompareHash(hashA, hashB)).toBe(false);
    expect(safeCompareHash(hashA, "short")).toBe(false);
    expect(safeCompareHash("", "")).toBe(false);
  });

  it("evaluates permanent, active temp, expired temp, and unbanned statuses", () => {
    expect(isBanActive({ isBanned: false, banExpiresAt: null })).toBe(false);
    expect(isBanActive({ isBanned: true, banExpiresAt: null })).toBe(true);
    expect(
      isBanActive({
        isBanned: true,
        banExpiresAt: new Date(Date.now() + 60_000),
      })
    ).toBe(true);
    expect(
      isBanActive({
        isBanned: true,
        banExpiresAt: new Date(Date.now() - 60_000),
      })
    ).toBe(false);
  });
});
