import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerChatHandlers } from "../src/socket/chatHandlers";
import type { WhisprSocket } from "../src/socket/index";
import { Matchmaker } from "../src/socket/matchmaker";
import {
  BlockRegistry,
  registerSafetyHandlers,
  type SafetyStore,
  type SnapshotMessage,
} from "../src/socket/safetyHandlers";

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function createInMemorySafetyStore() {
  const blocks: Array<{ blockerId: string; blockedId: string }> = [];
  const reports: Array<{
    id: string;
    reporterId: string;
    reportedId: string;
    reason: string;
    snapshot: SnapshotMessage[];
  }> = [];

  const store: SafetyStore = {
    async listAllBlocks() {
      return [...blocks];
    },
    async upsertBlock(blockerId, blockedId) {
      if (!blocks.some((b) => b.blockerId === blockerId && b.blockedId === blockedId)) {
        blocks.push({ blockerId, blockedId });
      }
    },
    async createReport(input) {
      const id = `rep-${reports.length + 1}`;
      reports.push({ id, ...input });
      return { id };
    },
  };

  return { store, blocks, reports };
}

describe("Safety block & report handlers (Socket.IO integration)", () => {
  let httpServer: http.Server;
  let io: Server;
  let url: string;
  let matchmaker: Matchmaker;
  let blockRegistry: BlockRegistry;
  let safetyDb: ReturnType<typeof createInMemorySafetyStore>;

  beforeAll(async () => {
    httpServer = http.createServer();
    io = new Server(httpServer);
    matchmaker = new Matchmaker();
    blockRegistry = new BlockRegistry();
    safetyDb = createInMemorySafetyStore();

    io.on("connection", (rawSocket) => {
      const socket = rawSocket as WhisprSocket;
      socket.data.deviceId = String(socket.handshake.auth.deviceId || socket.id);

      registerChatHandlers(io, socket, matchmaker, blockRegistry.isBlocked);
      registerSafetyHandlers(io, socket, matchmaker, {
        store: safetyDb.store,
        blockRegistry,
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const { port } = httpServer.address() as AddressInfo;
    url = `http://localhost:${port}`;
  });

  afterAll(async () => {
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("blocks immediately, ends room with neutral reason for partner, and prevents re-matching", async () => {
    const clientA = createClient(url, { auth: { deviceId: "blk-a" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "blk-b" }, transports: ["websocket"] });

    try {
      await Promise.all([waitForEvent(clientA, "connect"), waitForEvent(clientB, "connect")]);

      const matchA = waitForEvent<{ roomId: string }>(clientA, "chat:matched");
      const matchB = waitForEvent<{ roomId: string }>(clientB, "chat:matched");
      clientA.emit("queue:join", { language: "any" });
      clientB.emit("queue:join", { language: "any" });
      const [{ roomId }] = await Promise.all([matchA, matchB]);

      const endedA = waitForEvent<{ reason: string }>(clientA, "chat:ended");
      const endedB = waitForEvent<{ reason: string }>(clientB, "chat:ended");
      clientA.emit("safety:block", { roomId });

      expect((await endedA).reason).toBe("you_left");
      expect((await endedB).reason).toBe("stranger_left");
      expect(safetyDb.blocks).toEqual([{ blockerId: "blk-a", blockedId: "blk-b" }]);
      expect(blockRegistry.isBlocked("blk-b", "blk-a")).toBe(true);

      // Both re-join queue -> must NOT re-match each other
      const waitingA = waitForEvent(clientA, "queue:waiting");
      const waitingB = waitForEvent(clientB, "queue:waiting");
      clientA.emit("queue:join", { language: "any" });
      clientB.emit("queue:join", { language: "any" });
      await Promise.all([waitingA, waitingB]);
    } finally {
      clientA.disconnect();
      clientB.disconnect();
    }
  });

  it("caps report snapshot at the last 20 messages, ends room with reported, and ignores stale rooms", async () => {
    const clientA = createClient(url, { auth: { deviceId: "rep-a" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "rep-b" }, transports: ["websocket"] });

    try {
      await Promise.all([waitForEvent(clientA, "connect"), waitForEvent(clientB, "connect")]);

      const matchA = waitForEvent<{ roomId: string }>(clientA, "chat:matched");
      const matchB = waitForEvent<{ roomId: string }>(clientB, "chat:matched");
      clientA.emit("queue:join", { language: "any" });
      clientB.emit("queue:join", { language: "any" });
      const [{ roomId }] = await Promise.all([matchA, matchB]);

      // Stale roomId ignored with 0 report rows written
      clientA.emit("safety:report", {
        roomId: "wrong-room-id",
        reason: "Harassment",
        snapshotMessages: [],
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(safetyDb.reports.length).toBe(0);

      // Send 25 real messages through the server so its ephemeral ring buffer fills up
      for (let i = 1; i <= 25; i += 1) {
        const sender = i % 2 === 1 ? clientB : clientA;
        const ack = waitForEvent(sender, "chat:message");
        sender.emit("chat:message", {
          roomId,
          tempId: `tmp-${i}`,
          text: `msg-${i}`,
        });
        await ack;
      }

      // Spoofed client snapshotMessages must be ignored by the server
      const spoofedSnapshot: SnapshotMessage[] = [
        {
          sender: "stranger",
          text: "SPOOFED_FAKE_MESSAGE",
          sentAt: new Date(1_700_000_000_000).toISOString(),
        },
      ];

      const endedA = waitForEvent<{ reason: string }>(clientA, "chat:ended");
      const endedB = waitForEvent<{ reason: string }>(clientB, "chat:ended");
      const warningA = waitForEvent<{ code: string }>(clientA, "safety:warning");

      clientA.emit("safety:report", {
        roomId,
        reason: "Spam / Scam / Links",
        snapshotMessages: spoofedSnapshot,
      });

      expect((await endedA).reason).toBe("reported");
      expect((await endedB).reason).toBe("reported");
      expect((await warningA).code).toBe("REPORT_SUBMITTED");

      expect(safetyDb.reports.length).toBe(1);
      const saved = safetyDb.reports[0]!;
      expect(saved.reporterId).toBe("rep-a");
      expect(saved.reportedId).toBe("rep-b");
      expect(saved.snapshot.length).toBe(20);
      expect(saved.snapshot[0]?.text).toBe("msg-6");
      expect(saved.snapshot[0]?.sender).toBe("me");
      expect(saved.snapshot[19]?.text).toBe("msg-25");
      expect(saved.snapshot[19]?.sender).toBe("stranger");
      expect(saved.snapshot.some((m) => m.text.includes("SPOOFED"))).toBe(false);

      // Reporting auto-blocks the pair so they cannot be immediately re-matched
      expect(blockRegistry.isBlocked("rep-a", "rep-b")).toBe(true);
      expect(safetyDb.blocks).toContainEqual({ blockerId: "rep-a", blockedId: "rep-b" });
    } finally {
      clientA.disconnect();
      clientB.disconnect();
    }
  });
});
