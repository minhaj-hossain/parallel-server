import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FilterEngine } from "../src/moderation/filters";
import { registerChatHandlers } from "../src/socket/chatHandlers";
import {
  FriendRegistry,
  registerFriendHandlers,
  sortDevicePair,
  type FriendshipRecord,
  type FriendStore,
} from "../src/socket/friendHandlers";
import type { WhisprSocket } from "../src/socket/index";
import { Matchmaker } from "../src/socket/matchmaker";
import {
  BlockRegistry,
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

function createInMemoryFriendStore() {
  const rows = new Map<string, FriendshipRecord>();
  const byPair = new Map<string, string>();
  let seq = 1;

  const store: FriendStore = {
    async upsertFriendship(deviceAId: string, deviceBId: string) {
      const [a, b] = sortDevicePair(deviceAId, deviceBId);
      const key = `${a}:${b}`;
      const existingId = byPair.get(key);
      if (existingId) {
        return rows.get(existingId)!;
      }
      const record: FriendshipRecord = {
        id: `fr-${seq++}`,
        deviceAId: a,
        deviceBId: b,
      };
      rows.set(record.id, record);
      byPair.set(key, record.id);
      return record;
    },
    async findFriendshipById(friendshipId: string) {
      return rows.get(friendshipId) ?? null;
    },
    async deleteFriendship(friendshipId: string) {
      const existing = rows.get(friendshipId);
      if (existing) {
        byPair.delete(`${existing.deviceAId}:${existing.deviceBId}`);
        rows.delete(friendshipId);
      }
    },
  };

  return { store, rows };
}

describe("Mutual anonymous friends (Socket.IO integration)", () => {
  let httpServer: http.Server;
  let io: Server;
  let url: string;
  let matchmaker: Matchmaker;
  let friendDb: ReturnType<typeof createInMemoryFriendStore>;
  let friendRegistry: FriendRegistry;
  let blockRegistry: BlockRegistry;
  const blocks: Array<{ blockerId: string; blockedId: string }> = [];
  const reports: Array<{
    reporterId: string;
    reportedId: string;
    reason: string;
    snapshot: SnapshotMessage[];
  }> = [];
  const socketsByDevice = new Map<string, Set<string>>();

  const getSocketIdsByDevice = (deviceId: string) =>
    Array.from(socketsByDevice.get(deviceId) ?? []);

  beforeAll(async () => {
    httpServer = http.createServer();
    io = new Server(httpServer);
    matchmaker = new Matchmaker();
    friendDb = createInMemoryFriendStore();
    friendRegistry = new FriendRegistry();
    blockRegistry = new BlockRegistry();
    const safetyStore: Pick<SafetyStore, "upsertBlock" | "createReport"> = {
      async upsertBlock(blockerId, blockedId) {
        if (!blocks.some((b) => b.blockerId === blockerId && b.blockedId === blockedId)) {
          blocks.push({ blockerId, blockedId });
        }
      },
      async createReport(input) {
        reports.push(input);
        return { id: `rep-${reports.length}` };
      },
    };
    const filterEngine = new FilterEngine();

    io.on("connection", (rawSocket) => {
      const socket = rawSocket as WhisprSocket;
      const deviceId = String(socket.handshake.auth.deviceId || socket.id);
      socket.data.deviceId = deviceId;

      let set = socketsByDevice.get(deviceId);
      if (!set) {
        set = new Set();
        socketsByDevice.set(deviceId, set);
      }
      set.add(socket.id);

      socket.on("disconnect", () => {
        const existing = socketsByDevice.get(deviceId);
        existing?.delete(socket.id);
        if (existing && existing.size === 0) {
          socketsByDevice.delete(deviceId);
        }
      });

      registerChatHandlers(io, socket, matchmaker);
      registerFriendHandlers(io, socket, matchmaker, {
        store: friendDb.store,
        getSocketIdsByDevice,
        filterEngine,
        friendRegistry,
        blockRegistry,
        safetyStore,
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

  it("keeps one-sided request pending, upgrades mutual to one sorted DB row, moderates friend messages, and blocks unauthorized senders", async () => {
    const clientA = createClient(url, { auth: { deviceId: "dev-z" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "dev-a" }, transports: ["websocket"] });
    const clientC = createClient(url, { auth: { deviceId: "dev-x" }, transports: ["websocket"] });

    try {
      await Promise.all([
        waitForEvent(clientA, "connect"),
        waitForEvent(clientB, "connect"),
        waitForEvent(clientC, "connect"),
      ]);

      // Match A and B
      const matchA = waitForEvent<{ roomId: string }>(clientA, "chat:matched");
      const matchB = waitForEvent<{ roomId: string }>(clientB, "chat:matched");
      clientA.emit("queue:join", { language: "any" });
      clientB.emit("queue:join", { language: "any" });
      const [{ roomId }] = await Promise.all([matchA, matchB]);

      // 1. One-sided request stays pending in memory only (0 DB rows)
      const pendingMe = waitForEvent<{ roomId: string; state: string }>(clientA, "friend:status");
      const pendingThem = waitForEvent<{ roomId: string; state: string }>(clientB, "friend:status");
      clientA.emit("friend:request", { roomId });
      expect(await pendingMe).toEqual({ roomId, state: "pending_me" });
      expect(await pendingThem).toEqual({ roomId, state: "pending_them" });
      expect(friendDb.rows.size).toBe(0);

      // 2. Duplicate click from A is idempotent (still 0 DB rows)
      const pendingAgain = waitForEvent<{ state: string }>(clientA, "friend:status");
      clientA.emit("friend:request", { roomId });
      expect((await pendingAgain).state).toBe("pending_me");
      expect(friendDb.rows.size).toBe(0);

      // 3. B accepts -> exactly one sorted DB row created, both get mutual + same friendshipId
      const mutualA = waitForEvent<{ state: string; friendshipId: string }>(clientA, "friend:status");
      const mutualB = waitForEvent<{ state: string; friendshipId: string }>(clientB, "friend:status");
      clientB.emit("friend:request", { roomId });
      const [statusA, statusB] = await Promise.all([mutualA, mutualB]);

      expect(statusA.state).toBe("mutual");
      expect(statusB.state).toBe("mutual");
      expect(statusA.friendshipId).toBe(statusB.friendshipId);
      expect(friendDb.rows.size).toBe(1);

      const saved = friendDb.rows.get(statusA.friendshipId)!;
      expect(saved.deviceAId).toBe("dev-a");
      expect(saved.deviceBId).toBe("dev-z");

      // 4. Friend message relays and filters BD phone numbers
      const echoA = waitForEvent<{
        id: string;
        sender: string;
        text: string;
        delivered: boolean;
        filtered?: boolean;
      }>(clientA, "friend:message");
      const recvB = waitForEvent<{ id: string; sender: string; text: string; filtered?: boolean }>(
        clientB,
        "friend:message"
      );
      clientA.emit("friend:message", {
        friendshipId: statusA.friendshipId,
        tempId: "fm-1",
        text: "call me 01712345678",
      });
      const [msgA, msgB] = await Promise.all([echoA, recvB]);
      expect(msgA).toMatchObject({
        sender: "me",
        text: "call me [number removed]",
        delivered: true,
        filtered: true,
      });
      expect(msgB).toMatchObject({
        sender: "friend",
        text: "call me [number removed]",
        filtered: true,
      });

      // 4.1 Typing indicator relays A -> B
      const typingPromise = waitForEvent<{ friendshipId: string; isTyping: boolean }>(
        clientB,
        "friend:typing"
      );
      clientA.emit("friend:typing", {
        friendshipId: statusA.friendshipId,
        isTyping: true,
      });
      expect(await typingPromise).toEqual({
        friendshipId: statusA.friendshipId,
        isTyping: true,
      });

      // 4.2 Editing own friend message relays to both; spoofing partner edit is rejected
      const editedAPromise = waitForEvent<{
        friendshipId: string;
        messageId: string;
        text: string;
        editedAt: string;
      }>(clientA, "friend:message:edited");
      const editedBPromise = waitForEvent<{
        friendshipId: string;
        messageId: string;
        text: string;
        editedAt: string;
      }>(clientB, "friend:message:edited");
      clientA.emit("friend:message:edit", {
        friendshipId: statusA.friendshipId,
        messageId: msgA.id,
        text: "fixed message!",
      });
      const [editedA, editedB] = await Promise.all([editedAPromise, editedBPromise]);
      expect(editedA.messageId).toBe(msgA.id);
      expect(editedA.text).toBe("fixed message!");
      expect(editedB).toEqual(editedA);

      const editFailPromise = waitForEvent<{ reason: string }>(
        clientB,
        "friend:message:edit_failed"
      );
      clientB.emit("friend:message:edit", {
        friendshipId: statusA.friendshipId,
        messageId: msgA.id,
        text: "hacked",
      });
      expect((await editFailPromise).reason).toBe("not_allowed");

      // 4.3 Read receipt relays B -> A; self-forged seen receipt is ignored
      let forgedSeen = false;
      clientB.once("friend:seen", () => {
        forgedSeen = true;
      });
      clientA.emit("friend:seen", {
        friendshipId: statusA.friendshipId,
        messageId: msgA.id,
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(forgedSeen).toBe(false);

      const seenPromise = waitForEvent<{
        friendshipId: string;
        messageId: string;
        seenAt: string;
      }>(clientA, "friend:seen");
      clientB.emit("friend:seen", {
        friendshipId: statusA.friendshipId,
        messageId: msgA.id,
      });
      const seen = await seenPromise;
      expect(seen.friendshipId).toBe(statusA.friendshipId);
      expect(seen.messageId).toBe(msgA.id);
      expect(seen.seenAt).toBeTruthy();

      // 5. Unauthorized third device cannot send into A-B friendship
      let leaked = false;
      clientB.once("friend:message", () => {
        leaked = true;
      });
      const failedC = waitForEvent<{ tempId: string; reason: string }>(
        clientC,
        "friend:message:failed"
      );
      clientC.emit("friend:message", {
        friendshipId: statusA.friendshipId,
        tempId: "fm-spoof",
        text: "imposter message",
      });
      expect(await failedC).toMatchObject({ tempId: "fm-spoof", reason: "unauthorized" });
      await new Promise((r) => setTimeout(r, 40));
      expect(leaked).toBe(false);

      // 5.5 Authorized friend:presence reports online friend and hides unauthorized IDs
      const presenceOnlinePromise = waitForEvent<{ online: Record<string, boolean> }>(
        clientA,
        "friend:presence"
      );
      clientA.emit("friend:presence", {
        friendshipIds: [statusA.friendshipId, "not-a-real-friendship"],
      });
      const presenceOnline = await presenceOnlinePromise;
      expect(presenceOnline.online).toEqual({ [statusA.friendshipId]: true });

      // Unauthorized socket C gets empty presence map for A-B's friendship
      const presenceCPromise = waitForEvent<{ online: Record<string, boolean> }>(
        clientC,
        "friend:presence"
      );
      clientC.emit("friend:presence", { friendshipIds: [statusA.friendshipId] });
      expect((await presenceCPromise).online).toEqual({});

      // 6. Sending while friend is offline returns delivered: false + FRIEND_OFFLINE warning
      clientB.disconnect();
      await new Promise((r) => setTimeout(r, 40));

      const presenceOfflinePromise = waitForEvent<{ online: Record<string, boolean> }>(
        clientA,
        "friend:presence"
      );
      clientA.emit("friend:presence", { friendshipIds: [statusA.friendshipId] });
      expect((await presenceOfflinePromise).online).toEqual({ [statusA.friendshipId]: false });

      const offlineEcho = waitForEvent<{ delivered: boolean }>(clientA, "friend:message");
      const offlineWarning = waitForEvent<{ code: string }>(clientA, "safety:warning");
      clientA.emit("friend:message", {
        friendshipId: statusA.friendshipId,
        tempId: "fm-off",
        text: "are you still there?",
      });
      expect((await offlineEcho).delivered).toBe(false);
      expect((await offlineWarning).code).toBe("FRIEND_OFFLINE");
    } finally {
      clientA.disconnect();
      clientB.disconnect();
      clientC.disconnect();
    }
  });

  it("supports friend:unfriend, friend:block, and friend:report with server snapshot and neutral friend:removed", async () => {
    const clientA = createClient(url, { auth: { deviceId: "uf-a" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "uf-b" }, transports: ["websocket"] });
    const clientC = createClient(url, { auth: { deviceId: "uf-c" }, transports: ["websocket"] });

    try {
      await Promise.all([
        waitForEvent(clientA, "connect"),
        waitForEvent(clientB, "connect"),
        waitForEvent(clientC, "connect"),
      ]);

      // --- 1. Unfriend flow ---
      const fr1 = await friendDb.store.upsertFriendship("uf-a", "uf-b");
      friendRegistry.add(fr1);

      // Non-member C cannot unfriend A-B
      let spoofedRemoved = false;
      clientA.once("friend:removed", () => {
        spoofedRemoved = true;
      });
      clientC.emit("friend:unfriend", { friendshipId: fr1.id });
      await new Promise((r) => setTimeout(r, 40));
      expect(spoofedRemoved).toBe(false);
      expect(friendDb.rows.has(fr1.id)).toBe(true);

      const remA1 = waitForEvent<{ friendshipId: string; removedBy: string }>(
        clientA,
        "friend:removed"
      );
      const remB1 = waitForEvent<{ friendshipId: string; removedBy: string }>(
        clientB,
        "friend:removed"
      );
      clientA.emit("friend:unfriend", { friendshipId: fr1.id });
      expect(await remA1).toEqual({ friendshipId: fr1.id, removedBy: "you" });
      expect(await remB1).toEqual({ friendshipId: fr1.id, removedBy: "other" });
      expect(friendDb.rows.has(fr1.id)).toBe(false);
      expect(friendRegistry.areFriends("uf-a", "uf-b")).toBe(false);

      // After unfriend, messaging is rejected (prevents ghost re-creation)
      const sendAfterUnfriend = waitForEvent<{ reason: string }>(
        clientB,
        "friend:message:failed"
      );
      clientB.emit("friend:message", {
        friendshipId: fr1.id,
        tempId: "fm-dead",
        text: "hello?",
      });
      expect((await sendAfterUnfriend).reason).toBe("unauthorized");

      // --- 2. Block flow ---
      const fr2 = await friendDb.store.upsertFriendship("uf-a", "uf-b");
      friendRegistry.add(fr2);
      const remA2 = waitForEvent<{ friendshipId: string; removedBy: string }>(
        clientA,
        "friend:removed"
      );
      const remB2 = waitForEvent<{ friendshipId: string; removedBy: string }>(
        clientB,
        "friend:removed"
      );
      clientA.emit("friend:block", { friendshipId: fr2.id });
      expect(await remA2).toEqual({ friendshipId: fr2.id, removedBy: "you" });
      expect(await remB2).toEqual({ friendshipId: fr2.id, removedBy: "other" });
      expect(friendDb.rows.has(fr2.id)).toBe(false);
      expect(blockRegistry.isBlocked("uf-a", "uf-b")).toBe(true);
      expect(blocks).toContainEqual({ blockerId: "uf-a", blockedId: "uf-b" });

      // --- 3. Report flow (uses server RAM buffer, unfriends + blocks) ---
      const fr3 = await friendDb.store.upsertFriendship("uf-a", "uf-c");
      friendRegistry.add(fr3);
      const msgAck = waitForEvent(clientC, "friend:message");
      clientC.emit("friend:message", {
        friendshipId: fr3.id,
        tempId: "fm-rep-1",
        text: "bad spam text",
      });
      await msgAck;

      const remA3 = waitForEvent<{ friendshipId: string; removedBy: string }>(
        clientA,
        "friend:removed"
      );
      const remC3 = waitForEvent<{ friendshipId: string; removedBy: string }>(
        clientC,
        "friend:removed"
      );
      const warnA3 = waitForEvent<{ code: string }>(clientA, "safety:warning");
      clientA.emit("friend:report", {
        friendshipId: fr3.id,
        reason: "Harassment / Abuse",
      });
      expect(await remA3).toEqual({ friendshipId: fr3.id, removedBy: "you" });
      expect(await remC3).toEqual({ friendshipId: fr3.id, removedBy: "other" });
      expect((await warnA3).code).toBe("REPORT_SUBMITTED");
      expect(friendDb.rows.has(fr3.id)).toBe(false);
      expect(blockRegistry.isBlocked("uf-a", "uf-c")).toBe(true);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.reporterId).toBe("uf-a");
      expect(reports[0]?.reportedId).toBe("uf-c");
      expect(reports[0]?.snapshot).toEqual([
        expect.objectContaining({ sender: "stranger", text: "bad spam text" }),
      ]);
    } finally {
      clientA.disconnect();
      clientB.disconnect();
      clientC.disconnect();
    }
  });
});
