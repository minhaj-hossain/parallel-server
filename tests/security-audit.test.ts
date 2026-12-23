import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { registerChatHandlers } from "../src/socket/chatHandlers";
import type { WhisprSocket } from "../src/socket/index";
import { Matchmaker } from "../src/socket/matchmaker";

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe("Security audit: unauthorized API fuzzing & brute-force lockout", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("blocks unauthenticated requests across all /api/mod/* and /api/admin/* endpoints without leaking internals", async () => {
    const endpoints = [
      "/api/mod/stats",
      "/api/mod/reports",
      "/api/mod/bans",
      "/api/mod/filters",
      "/api/admin/staff",
      "/api/admin/audit-logs",
    ];

    for (const path of endpoints) {
      const res = await fetch(`${baseUrl}${path}`);
      expect([401, 404]).toContain(res.status);
      const text = await res.text();
      expect(text.toLowerCase()).not.toContain("stack");
      expect(text.toLowerCase()).not.toContain("prisma");
      expect(text.toLowerCase()).not.toContain("postgres");
    }
  });

  it("handles SQLi-style path params and unknown routes with clean 401/404 responses (no 500)", async () => {
    const targets = [
      "/api/mod/reports/'%20OR%20'1'='1",
      "/api/mod/bans/'%3B%20DROP%20TABLE%20users%3B--",
      "/admin",
      "/api/secret",
    ];

    for (const path of targets) {
      const res = await fetch(`${baseUrl}${path}`);
      expect([401, 404]).toContain(res.status);
      const text = await res.text();
      expect(text.toLowerCase()).not.toContain("stack");
      expect(text.toLowerCase()).not.toContain("syntaxerror");
    }
  });

  it("rejects oversized JSON bodies (>32kb) without leaking stack traces", async () => {
    const hugeBody = JSON.stringify({ data: "a".repeat(40 * 1024) });
    const res = await fetch(`${baseUrl}/api/mod/filters`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: hugeBody,
    });

    expect(res.status).toBeGreaterThanOrEqual(400);
    const text = await res.text();
    expect(text.toLowerCase()).not.toContain("stack");
    expect(text.toLowerCase()).not.toContain("node_modules");
  });

  it("keeps public staff sign-up disabled", async () => {
    const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "attacker@evil.example",
        password: "StrongPassword123!",
        name: "Attacker",
      }),
    });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it("rate-limits /api/auth/sign-in after 10 attempts with 429 and RateLimit headers", async () => {
    let lastRes: Response | null = null;
    for (let i = 0; i < 11; i++) {
      lastRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "nobody@example.com",
          password: "WrongPassword123!",
        }),
      });
    }

    expect(lastRes).not.toBeNull();
    expect(lastRes!.status).toBe(429);
    const body = (await lastRes!.json()) as { error?: string };
    expect(body.error).toBe("Too many sign-in attempts. Please try again later.");
    expect(lastRes!.headers.get("ratelimit")).toBeTruthy();
  });
});

describe("Security audit: XSS payloads and oversized messages in Socket.IO chat", () => {
  let httpServer: http.Server;
  let io: Server;
  let url: string;
  let matchmaker: Matchmaker;

  beforeAll(async () => {
    httpServer = http.createServer();
    io = new Server(httpServer);
    matchmaker = new Matchmaker();

    io.on("connection", (rawSocket) => {
      const socket = rawSocket as WhisprSocket;
      socket.data.deviceId = String(socket.handshake.auth.deviceId || socket.id);
      registerChatHandlers(io, socket, matchmaker);
    });

    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const { port } = httpServer.address() as AddressInfo;
    url = `http://localhost:${port}`;
  });

  afterAll(async () => {
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("treats XSS payloads strictly as plain text and rejects messages over 1000 characters", async () => {
    const clientA = createClient(url, { auth: { deviceId: "xss-a" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "xss-b" }, transports: ["websocket"] });

    try {
      await Promise.all([waitForEvent(clientA, "connect"), waitForEvent(clientB, "connect")]);

      const waitA = waitForEvent(clientA, "queue:waiting");
      clientA.emit("queue:join", { language: "any" });
      await waitA;

      const matchAPromise = waitForEvent<{ roomId: string }>(clientA, "chat:matched");
      const matchBPromise = waitForEvent<{ roomId: string }>(clientB, "chat:matched");
      clientB.emit("queue:join", { language: "any" });
      const [matchA] = await Promise.all([matchAPromise, matchBPromise]);

      const payloads = [
        "<script>alert(1)</script>",
        '<img src=x onerror="alert(1)">',
        '"><svg/onload=alert(1)>',
      ];

      for (const [idx, payload] of payloads.entries()) {
        const msgBPromise = waitForEvent<{ text: string; sender: string }>(clientB, "chat:message");
        clientA.emit("chat:message", {
          roomId: matchA.roomId,
          tempId: `xss-${idx}`,
          text: payload,
        });
        const received = await msgBPromise;
        expect(received.sender).toBe("stranger");
        expect(received.text).toBe(payload);
      }

      // Oversized payload (> 1000 chars) must be rejected by zod with safety:warning
      const warningPromise = waitForEvent<{ code: string }>(clientA, "safety:warning");
      clientA.emit("chat:message", {
        roomId: matchA.roomId,
        tempId: "too-long",
        text: "x".repeat(1001),
      });
      const warning = await warningPromise;
      expect(warning.code).toBe("INVALID_MESSAGE");
    } finally {
      clientA.disconnect();
      clientB.disconnect();
    }
  });
});
