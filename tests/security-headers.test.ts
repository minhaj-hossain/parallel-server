import http from "node:http";
import type { AddressInfo } from "node:net";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { attachSocketServer, isAllowedSocketOrigin } from "../src/socket";

describe("isAllowedSocketOrigin", () => {
  const allowed = ["http://localhost:3000", "https://whispr.vercel.app"];

  it("allows configured exact origins and trailing-slash normalized origins", () => {
    expect(isAllowedSocketOrigin("http://localhost:3000", allowed, true)).toEqual({
      allowed: true,
    });
    expect(isAllowedSocketOrigin("https://whispr.vercel.app/", allowed, true)).toEqual({
      allowed: true,
    });
  });

  it("rejects disallowed origins in both dev and prod", () => {
    expect(isAllowedSocketOrigin("https://evil.example", allowed, false)).toEqual({
      allowed: false,
      reason: "Forbidden origin",
    });
    expect(isAllowedSocketOrigin("https://evil.example", allowed, true)).toEqual({
      allowed: false,
      reason: "Forbidden origin",
    });
  });

  it("requires Origin in production and allows missing Origin outside production", () => {
    expect(isAllowedSocketOrigin(undefined, allowed, false)).toEqual({ allowed: true });
    expect(isAllowedSocketOrigin(undefined, allowed, true)).toEqual({
      allowed: false,
      reason: "Origin required",
    });
  });
});

describe("HTTP security headers, CORS, and Socket.IO handshake", () => {
  let server: http.Server;
  let io: ReturnType<typeof attachSocketServer>;
  let baseUrl: string;
  const openClients: ClientSocket[] = [];

  beforeAll(async () => {
    const app = createApp();
    server = http.createServer(app);
    io = attachSocketServer(server);

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    for (const client of openClients) {
      client.disconnect();
    }
    io.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("sends hardened security headers and omits X-Powered-By on GET /health", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);

    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");

    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("permissions-policy")).toBe(
      "camera=(), microphone=(), geolocation=()"
    );
    expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(res.headers.get("x-powered-by")).toBeNull();
  });

  it("allows configured origin via CORS with credentials", async () => {
    const res = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "http://localhost:3000" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("rejects disallowed origin on GET and OPTIONS preflight without ACAO header", async () => {
    const getRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(getRes.status).toBe(403);
    expect(getRes.headers.get("access-control-allow-origin")).toBeNull();

    const optRes = await fetch(`${baseUrl}/health`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "GET",
      },
    });
    expect(optRes.status).toBe(403);
    expect(optRes.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("accepts Socket.IO handshake from allowed origin and rejects disallowed origin", async () => {
    const allowedClient = createClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      extraHeaders: { Origin: "http://localhost:3000" },
    });
    openClients.push(allowedClient);

    await new Promise<void>((resolve, reject) => {
      allowedClient.once("connect", () => resolve());
      allowedClient.once("connect_error", (err) => reject(err));
    });
    expect(allowedClient.connected).toBe(true);

    const blockedClient = createClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      extraHeaders: { Origin: "https://evil.example" },
    });
    openClients.push(blockedClient);

    const error = await new Promise<Error>((resolve, reject) => {
      blockedClient.once("connect", () =>
        reject(new Error("Expected blocked origin to fail handshake"))
      );
      blockedClient.once("connect_error", (err) => resolve(err));
    });
    expect(error).toBeInstanceOf(Error);
  });
});
