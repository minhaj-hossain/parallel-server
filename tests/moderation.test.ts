import { describe, expect, it } from "vitest";
import { FilterEngine } from "../src/moderation/filters";
import { IpConnectionLimiter, TokenBucketLimiter } from "../src/moderation/rateLimit";

describe("FilterEngine", () => {
  it("masks URLs and invite links without flagging normal punctuation", () => {
    const engine = new FilterEngine();

    const http = engine.evaluate("check https://evil.example.com/phish now");
    expect(http.blocked).toBe(false);
    expect(http.filtered).toBe(true);
    expect(http.text).toBe("check [link removed] now");
    expect(http.reasons).toContain("link");

    const www = engine.evaluate("visit www.spam.org");
    expect(www.filtered).toBe(true);
    expect(www.text).toBe("visit [link removed]");

    const tg = engine.evaluate("dm me t.me/secretgroup or wa.me/8801712345678");
    expect(tg.filtered).toBe(true);
    expect(tg.text).toBe("dm me [link removed] or [link removed]");

    const discord = engine.evaluate("join discord.gg/abc123");
    expect(discord.filtered).toBe(true);
    expect(discord.text).toBe("join [link removed]");

    const bare = engine.evaluate("go to scam-site.xyz/login");
    expect(bare.filtered).toBe(true);
    expect(bare.text).toBe("go to [link removed]");

    const clean = engine.evaluate("ok.thanks, see you later!");
    expect(clean.blocked).toBe(false);
    expect(clean.filtered).toBe(false);
    expect(clean.text).toBe("ok.thanks, see you later!");
  });

  it("masks BD phone numbers in ASCII, obfuscated formats, and Bengali numerals", () => {
    const engine = new FilterEngine();

    const cases = [
      "call 01712345678",
      "call +8801712345678",
      "call 8801812345678",
      "call 019 12 345 678",
      "call 016-1234-5678",
      "call 015.12.345.678",
      "call (013) 1234 5678",
      "আমার নাম্বার ০১৭১২৩৪৫৬৭৮",
      "কল দাও ০১৮১২-৩৪৫৬৭৮",
      "০১৭১২৩৪৫৬৭৮০১৭১২৩৪৫৬৭৮",
      "0171234567801812345678",
      "call01712345678now",
      "o1712345678",
      "017\u200B1234\u200B5678",
    ];

    for (const input of cases) {
      const result = engine.evaluate(input);
      expect(result.blocked, input).toBe(false);
      expect(result.filtered, input).toBe(true);
      expect(result.text, input).toContain("[number removed]");
      expect(result.reasons, input).toContain("phone");
    }

    // Glued double phone number must mask BOTH numbers completely (zero digits left!)
    const glued = engine.evaluate("০১৭১২৩৪৫৬৭৮০১৭১২৩৪৫৬৭৮");
    expect(glued.text).toBe("[number removed][number removed]");

    const safeNumbers = engine.evaluate("I am 22 years old in 2026, code 12345");
    expect(safeNumbers.filtered).toBe(false);
    expect(safeNumbers.text).toBe("I am 22 years old in 2026, code 12345");
  });

  it("applies DB-backed WORD and REGEX rules for English, Banglish, and Bengali", () => {
    const engine = new FilterEngine();
    engine.setRules([
      { type: "WORD", pattern: "badword", action: "MASK", enabled: true },
      { type: "WORD", pattern: "baje kotha", action: "MASK", enabled: true },
      { type: "WORD", pattern: "খারাপ", action: "MASK", enabled: true },
      { type: "WORD", pattern: "scamtoken", action: "BLOCK", enabled: true },
      { type: "REGEX", pattern: "f[u*]ck", action: "MASK", enabled: true },
      { type: "WORD", pattern: "disabledword", action: "BLOCK", enabled: true },
      { type: "WORD", pattern: "ignored", action: "BLOCK", enabled: false },
    ]);

    expect(engine.evaluate("don't say badword here").text).toBe("don't say *** here");
    expect(engine.evaluate("eta baje kotha bhai").text).toBe("eta *** bhai");
    expect(engine.evaluate("এটা খারাপ কাজ").text).toBe("এটা *** কাজ");
    expect(engine.evaluate("what the f*ck").text).toBe("what the ***");

    const blocked = engine.evaluate("send me your scamtoken please");
    expect(blocked.blocked).toBe(true);
    expect(blocked.reasons).toContain("word");

    expect(engine.evaluate("ignored should pass").blocked).toBe(false);
  });

  it("skips invalid or ReDoS-prone regex patterns safely without throwing", () => {
    const engine = new FilterEngine();
    engine.setRules([
      { type: "REGEX", pattern: "[unclosed", action: "MASK", enabled: true },
      { type: "REGEX", pattern: "(a+)+$", action: "BLOCK", enabled: true },
      { type: "REGEX", pattern: "a".repeat(250), action: "BLOCK", enabled: true },
      { type: "WORD", pattern: "validbad", action: "MASK", enabled: true },
    ]);

    expect(engine.getRuleCount()).toBe(1);
    expect(engine.evaluate("validbad").text).toBe("***");
  });

  it("caches rules loaded from DB according to TTL and supports invalidation", async () => {
    let now = 1_000;
    let dbCalls = 0;
    const engine = new FilterEngine({ cacheTtlMs: 5_000, nowFn: () => now });
    const store = {
      filterRule: {
        findMany: async () => {
          dbCalls += 1;
          return [{ type: "WORD" as const, pattern: "alpha", action: "MASK" as const, enabled: true }];
        },
      },
    };

    await engine.loadFromDb(store);
    await engine.loadFromDb(store);
    expect(dbCalls).toBe(1);

    now += 6_000;
    await engine.loadFromDb(store);
    expect(dbCalls).toBe(2);

    engine.invalidateCache();
    await engine.loadFromDb(store);
    expect(dbCalls).toBe(3);
  });
});

describe("TokenBucketLimiter", () => {
  it("allows bursts up to capacity, rate-limits overflow, refills over time, and cleans up", () => {
    let now = 0;
    const limiter = new TokenBucketLimiter({
      capacity: 5,
      refillWindowMs: 3_000,
      nowFn: () => now,
    });

    for (let i = 0; i < 5; i += 1) {
      expect(limiter.consume("s1").allowed).toBe(true);
    }

    const blocked = limiter.consume("s1");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);

    // Other sockets are isolated
    expect(limiter.consume("s2").allowed).toBe(true);

    // After 600ms (1/5 of 3000ms), 1 token refills
    now += 600;
    expect(limiter.consume("s1").allowed).toBe(true);
    expect(limiter.consume("s1").allowed).toBe(false);

    limiter.remove("s1");
    limiter.remove("s2");
    expect(limiter.size).toBe(0);
  });
});

describe("IpConnectionLimiter", () => {
  it("caps concurrent sockets per IP hash and releases cleanly", () => {
    const limiter = new IpConnectionLimiter(3);

    expect(limiter.tryAcquire("ip-hash-1")).toBe(true);
    expect(limiter.tryAcquire("ip-hash-1")).toBe(true);
    expect(limiter.tryAcquire("ip-hash-1")).toBe(true);
    expect(limiter.tryAcquire("ip-hash-1")).toBe(false);
    expect(limiter.getCount("ip-hash-1")).toBe(3);

    // Different IP hash is unaffected
    expect(limiter.tryAcquire("ip-hash-2")).toBe(true);

    limiter.release("ip-hash-1");
    expect(limiter.tryAcquire("ip-hash-1")).toBe(true);

    limiter.release("ip-hash-1");
    limiter.release("ip-hash-1");
    limiter.release("ip-hash-1");
    limiter.release("ip-hash-2");
    expect(limiter.trackedIps).toBe(0);
  });
});
