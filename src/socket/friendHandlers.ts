import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { Server } from "socket.io";
import { z } from "zod";
import { prisma } from "../db";
import type { FilterEngine } from "../moderation/filters";
import type { TokenBucketLimiter } from "../moderation/rateLimit";
import { DEFAULT_EDIT_WINDOW_MS } from "./chatHandlers";
import type { WhisprSocket } from "./index";
import type { Matchmaker } from "./matchmaker";
import type { BlockRegistry, SafetyStore, SnapshotMessage } from "./safetyHandlers";

const friendRequestSchema = z.object({
  roomId: z.string().min(1).max(128),
});

const friendMessageSchema = z.object({
  friendshipId: z.string().min(1).max(128),
  tempId: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(1000),
});

const friendEditMessageSchema = z.object({
  friendshipId: z.string().min(1).max(128),
  messageId: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(1000),
});

const friendSeenSchema = z.object({
  friendshipId: z.string().min(1).max(128),
  messageId: z.string().min(1).max(128),
});

const friendTypingSchema = z.object({
  friendshipId: z.string().min(1).max(128),
  isTyping: z.boolean(),
});

const friendPresenceSchema = z.object({
  friendshipIds: z.array(z.string().min(1).max(128)).max(50),
});

const friendIdSchema = z.object({
  friendshipId: z.string().min(1).max(128),
});

const friendReportSchema = z.object({
  friendshipId: z.string().min(1).max(128),
  reason: z.string().trim().min(1).max(300),
});

const MAX_TRACKED_FRIEND_MESSAGES = 200;
const MAX_FRIEND_SNAPSHOT_MESSAGES = 20;

interface TrackedFriendMessageMeta {
  senderDeviceId: string;
  sentAt: number;
}

// Ephemeral per-friendship message ownership map (only senderDeviceId + timestamp, never text).
// Scoped per Matchmaker instance so tests stay isolated.
const friendMessageMetaByMatchmaker = new WeakMap<
  Matchmaker,
  Map<string, Map<string, TrackedFriendMessageMeta>>
>();

function recordFriendMessageMeta(
  matchmaker: Matchmaker,
  friendshipId: string,
  messageId: string,
  senderDeviceId: string,
  sentAt: number
) {
  let byFriendship = friendMessageMetaByMatchmaker.get(matchmaker);
  if (!byFriendship) {
    byFriendship = new Map();
    friendMessageMetaByMatchmaker.set(matchmaker, byFriendship);
  }
  let messages = byFriendship.get(friendshipId);
  if (!messages) {
    messages = new Map();
    byFriendship.set(friendshipId, messages);
  }
  if (!messages.has(messageId) && messages.size >= MAX_TRACKED_FRIEND_MESSAGES) {
    const oldestId = messages.keys().next().value;
    if (oldestId !== undefined) {
      messages.delete(oldestId);
    }
  }
  messages.set(messageId, { senderDeviceId, sentAt });
}

function getFriendMessageMeta(
  matchmaker: Matchmaker,
  friendshipId: string,
  messageId: string
): TrackedFriendMessageMeta | undefined {
  return friendMessageMetaByMatchmaker.get(matchmaker)?.get(friendshipId)?.get(messageId);
}

interface FriendSnapshotEntry {
  id: string;
  senderDeviceId: string;
  text: string;
  sentAt: string;
}

// Ephemeral RAM-only ring buffer (max 20 msgs/friendship) for tamper-proof friend reports.
// Wiped immediately on unfriend/block/report — never stored permanently in PostgreSQL.
const friendSnapshotByMatchmaker = new WeakMap<
  Matchmaker,
  Map<string, FriendSnapshotEntry[]>
>();

function recordFriendSnapshotMessage(
  matchmaker: Matchmaker,
  friendshipId: string,
  entry: FriendSnapshotEntry
) {
  let byFriendship = friendSnapshotByMatchmaker.get(matchmaker);
  if (!byFriendship) {
    byFriendship = new Map();
    friendSnapshotByMatchmaker.set(matchmaker, byFriendship);
  }
  let ring = byFriendship.get(friendshipId);
  if (!ring) {
    ring = [];
    byFriendship.set(friendshipId, ring);
  }
  if (ring.length >= MAX_FRIEND_SNAPSHOT_MESSAGES) {
    ring.shift();
  }
  ring.push({ ...entry, text: entry.text.slice(0, 1000) });
}

function recordFriendSnapshotEdit(
  matchmaker: Matchmaker,
  friendshipId: string,
  messageId: string,
  newText: string
) {
  const ring = friendSnapshotByMatchmaker.get(matchmaker)?.get(friendshipId);
  if (!ring) return;
  const entry = ring.find((item) => item.id === messageId);
  if (!entry) return;
  entry.text = `${entry.text} [edited: ${newText}]`.slice(0, 1000);
}

function getFriendSnapshotMessages(
  matchmaker: Matchmaker,
  friendshipId: string,
  reporterDeviceId: string
): SnapshotMessage[] {
  const ring = friendSnapshotByMatchmaker.get(matchmaker)?.get(friendshipId);
  if (!ring || ring.length === 0) return [];
  return ring.map((item) => ({
    sender: item.senderDeviceId === reporterDeviceId ? "me" : "stranger",
    text: item.text.slice(0, 1000),
    sentAt: item.sentAt,
  }));
}

function clearFriendEphemeralData(matchmaker: Matchmaker, friendshipId: string) {
  friendMessageMetaByMatchmaker.get(matchmaker)?.delete(friendshipId);
  friendSnapshotByMatchmaker.get(matchmaker)?.delete(friendshipId);
}

export interface FriendshipRecord {
  id: string;
  deviceAId: string;
  deviceBId: string;
}

export interface FriendStore {
  upsertFriendship(deviceAId: string, deviceBId: string): Promise<FriendshipRecord>;
  findFriendshipById(friendshipId: string): Promise<FriendshipRecord | null>;
  deleteFriendship?(friendshipId: string): Promise<void>;
  listAllFriendships?(): Promise<FriendshipRecord[]>;
  listFriendshipsForDevice?(deviceId: string): Promise<FriendshipRecord[]>;
}

/**
 * In-memory mutual-friendship registry so random matchmaking can exclude
 * existing friends and presence updates can push instantly without extra DB reads.
 */
export class FriendRegistry {
  private readonly friendshipsById = new Map<string, FriendshipRecord>();
  private readonly pairKeys = new Set<string>();
  private readonly byDevice = new Map<string, Set<string>>();

  private pairKey(a: string, b: string): string {
    const [sortedA, sortedB] = sortDevicePair(a, b);
    return `${sortedA}:${sortedB}`;
  }

  add(record: FriendshipRecord) {
    this.friendshipsById.set(record.id, record);
    this.pairKeys.add(this.pairKey(record.deviceAId, record.deviceBId));

    let setA = this.byDevice.get(record.deviceAId);
    if (!setA) {
      setA = new Set();
      this.byDevice.set(record.deviceAId, setA);
    }
    setA.add(record.id);

    let setB = this.byDevice.get(record.deviceBId);
    if (!setB) {
      setB = new Set();
      this.byDevice.set(record.deviceBId, setB);
    }
    setB.add(record.id);
  }

  areFriends = (deviceA: string, deviceB: string): boolean => {
    return this.pairKeys.has(this.pairKey(deviceA, deviceB));
  };

  remove(friendshipId: string): FriendshipRecord | null {
    const rec = this.friendshipsById.get(friendshipId);
    if (!rec) return null;
    this.friendshipsById.delete(friendshipId);
    this.pairKeys.delete(this.pairKey(rec.deviceAId, rec.deviceBId));
    for (const devId of [rec.deviceAId, rec.deviceBId]) {
      const set = this.byDevice.get(devId);
      if (set) {
        set.delete(friendshipId);
        if (set.size === 0) this.byDevice.delete(devId);
      }
    }
    return rec;
  }

  getFriendshipsForDevice(deviceId: string): FriendshipRecord[] {
    const ids = this.byDevice.get(deviceId);
    if (!ids) return [];
    const result: FriendshipRecord[] = [];
    for (const id of ids) {
      const rec = this.friendshipsById.get(id);
      if (rec) result.push(rec);
    }
    return result;
  }

  async loadFromDb(store: FriendStore): Promise<void> {
    if (!store.listAllFriendships) return;
    const rows = await store.listAllFriendships();
    this.friendshipsById.clear();
    this.pairKeys.clear();
    this.byDevice.clear();
    for (const row of rows) {
      this.add(row);
    }
  }

  async loadForDevice(deviceId: string, store: FriendStore): Promise<void> {
    if (!store.listFriendshipsForDevice) return;
    const rows = await store.listFriendshipsForDevice(deviceId);
    for (const row of rows) {
      this.add(row);
    }
  }

  evictDevice(deviceId: string, isDeviceActive?: (id: string) => boolean): void {
    const ids = this.byDevice.get(deviceId);
    if (!ids) return;
    for (const id of Array.from(ids)) {
      const rec = this.friendshipsById.get(id);
      if (!rec) {
        ids.delete(id);
        continue;
      }
      const peerId = rec.deviceAId === deviceId ? rec.deviceBId : rec.deviceAId;
      if (isDeviceActive?.(peerId)) continue;
      this.friendshipsById.delete(id);
      this.pairKeys.delete(this.pairKey(rec.deviceAId, rec.deviceBId));
      ids.delete(id);
      const peerSet = this.byDevice.get(peerId);
      if (peerSet) {
        peerSet.delete(id);
        if (peerSet.size === 0) this.byDevice.delete(peerId);
      }
    }
    if (ids.size === 0) {
      this.byDevice.delete(deviceId);
    }
  }
}

export function emitFriendPresenceUpdate(
  io: Server,
  deviceId: string,
  isOnline: boolean,
  friendRegistry: FriendRegistry,
  getSocketIdsByDevice: (deviceId: string) => string[]
) {
  const friendships = friendRegistry.getFriendshipsForDevice(deviceId);
  for (const friendship of friendships) {
    const otherDeviceId =
      friendship.deviceAId === deviceId ? friendship.deviceBId : friendship.deviceAId;
    const targetSocketIds = getSocketIdsByDevice(otherDeviceId);
    for (const targetSocketId of targetSocketIds) {
      io.sockets.sockets.get(targetSocketId)?.emit("friend:presence", {
        online: { [friendship.id]: isOnline },
      });
    }
  }
}

/**
 * Always sort device IDs so (A, B) and (B, A) map to the exact same unique DB row.
 */
export function sortDevicePair(first: string, second: string): [string, string] {
  return first < second ? [first, second] : [second, first];
}

export const defaultPrismaFriendStore: FriendStore = {
  async upsertFriendship(deviceAId: string, deviceBId: string) {
    const [sortedA, sortedB] = sortDevicePair(deviceAId, deviceBId);
    return prisma.friendship.upsert({
      where: {
        deviceAId_deviceBId: {
          deviceAId: sortedA,
          deviceBId: sortedB,
        },
      },
      update: {},
      create: {
        deviceAId: sortedA,
        deviceBId: sortedB,
      },
      select: {
        id: true,
        deviceAId: true,
        deviceBId: true,
      },
    });
  },
  async findFriendshipById(friendshipId: string) {
    return prisma.friendship.findUnique({
      where: { id: friendshipId },
      select: {
        id: true,
        deviceAId: true,
        deviceBId: true,
      },
    });
  },
  async listAllFriendships() {
    return prisma.friendship.findMany({
      select: {
        id: true,
        deviceAId: true,
        deviceBId: true,
      },
    });
  },
  async listFriendshipsForDevice(deviceId: string) {
    return prisma.friendship.findMany({
      where: {
        OR: [{ deviceAId: deviceId }, { deviceBId: deviceId }],
      },
      select: {
        id: true,
        deviceAId: true,
        deviceBId: true,
      },
    });
  },
  async deleteFriendship(friendshipId: string) {
    await prisma.friendship.deleteMany({
      where: { id: friendshipId },
    });
  },
};

// Keep one-sided pending requests strictly in memory, isolated per Matchmaker instance.
const pendingByMatchmaker = new WeakMap<Matchmaker, Map<string, Set<string>>>();

function getPendingMap(matchmaker: Matchmaker) {
  let map = pendingByMatchmaker.get(matchmaker);
  if (!map) {
    map = new Map();
    pendingByMatchmaker.set(matchmaker, map);
  }
  return map;
}

export function clearPendingFriendRequests(matchmaker: Matchmaker, roomId: string) {
  getPendingMap(matchmaker).delete(roomId);
}

export interface FriendHandlerOptions {
  store: FriendStore;
  getSocketIdsByDevice: (deviceId: string) => string[];
  filterEngine?: FilterEngine;
  messageLimiter?: TokenBucketLimiter;
  friendRegistry?: FriendRegistry;
  blockRegistry?: BlockRegistry;
  safetyStore?: Pick<SafetyStore, "upsertBlock" | "createReport">;
  editWindowMs?: number;
}

/**
 * Registers mutual anonymous friend handshake (`friend:request`) and
 * real-time friend messaging (`friend:message`), editing (`friend:message:edit`),
 * read receipts (`friend:seen`), and typing indicators (`friend:typing`).
 *
 * - One-sided requests NEVER touch PostgreSQL.
 * - Both sides accepting upserts exactly one sorted `Friendship` row.
 * - Friend messages are NEVER stored permanently on the server.
 */
export function registerFriendHandlers(
  io: Server,
  socket: WhisprSocket,
  matchmaker: Matchmaker,
  options: FriendHandlerOptions
) {
  const {
    store,
    getSocketIdsByDevice,
    filterEngine,
    messageLimiter,
    friendRegistry,
    blockRegistry,
    safetyStore,
    editWindowMs = DEFAULT_EDIT_WINDOW_MS,
  } = options;

  function emitFriendRemoved(
    friendshipId: string,
    callerDeviceId: string,
    friendDeviceId: string
  ) {
    for (const targetSocketId of getSocketIdsByDevice(callerDeviceId)) {
      io.sockets.sockets.get(targetSocketId)?.emit("friend:removed", {
        friendshipId,
        removedBy: "you",
      });
    }
    // Neutral notification to the other side — never reveals whether it was unfriend, block, or report
    for (const targetSocketId of getSocketIdsByDevice(friendDeviceId)) {
      io.sockets.sockets.get(targetSocketId)?.emit("friend:removed", {
        friendshipId,
        removedBy: "other",
      });
    }
  }

  async function resolveFriendship(
    callerDeviceId: string,
    friendshipId: string
  ): Promise<FriendshipRecord | null> {
    let friendship =
      friendRegistry
        ?.getFriendshipsForDevice(callerDeviceId)
        .find((f) => f.id === friendshipId) ?? null;
    if (!friendship) {
      friendship = await store.findFriendshipById(friendshipId);
      if (friendship) {
        friendRegistry?.add(friendship);
      }
    }
    if (
      !friendship ||
      (friendship.deviceAId !== callerDeviceId && friendship.deviceBId !== callerDeviceId)
    ) {
      return null;
    }
    return friendship;
  }

  socket.on("friend:request", async (rawPayload: unknown) => {
    const parsed = friendRequestSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_FRIEND_REQUEST",
        message: "Invalid friend request payload.",
      });
      return;
    }

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) {
      socket.emit("safety:warning", {
        code: "SESSION_REQUIRED",
        message: "Please wait for session initialization.",
      });
      return;
    }

    const active = matchmaker.getRoomBySocket(socket.id);
    if (!active || active.roomId !== parsed.data.roomId) {
      return;
    }

    const partner =
      active.a.deviceId === callerDeviceId ? active.b : active.a;
    const partnerDeviceId = partner.deviceId;
    if (partnerDeviceId === callerDeviceId) return;

    const pendingMap = getPendingMap(matchmaker);
    let roomPending = pendingMap.get(active.roomId);
    if (!roomPending) {
      roomPending = new Set();
      pendingMap.set(active.roomId, roomPending);
    }

    // Already requested by caller (idempotent)
    if (roomPending.has(callerDeviceId) && !roomPending.has(partnerDeviceId)) {
      socket.emit("friend:status", {
        roomId: active.roomId,
        state: "pending_me",
      });
      return;
    }

    roomPending.add(callerDeviceId);

    // One-sided: stay pending in memory only
    if (!roomPending.has(partnerDeviceId)) {
      socket.emit("friend:status", {
        roomId: active.roomId,
        state: "pending_me",
      });
      if (partner.socketId) {
        io.sockets.sockets.get(partner.socketId)?.emit("friend:status", {
          roomId: active.roomId,
          state: "pending_them",
        });
      }
      return;
    }

    // Both sides agreed: persist single sorted Friendship row
    try {
      const [deviceAId, deviceBId] = sortDevicePair(callerDeviceId, partnerDeviceId);
      const friendship = await store.upsertFriendship(deviceAId, deviceBId);
      friendRegistry?.add(friendship);
      pendingMap.delete(active.roomId);

      const mutualPayload = {
        roomId: active.roomId,
        state: "mutual" as const,
        friendshipId: friendship.id,
        alias: "Friend",
      };

      socket.emit("friend:status", mutualPayload);
      if (partner.socketId) {
        io.sockets.sockets.get(partner.socketId)?.emit("friend:status", mutualPayload);
      }
    } catch (err) {
      console.error("[friend-request-error]", err instanceof Error ? err.message : err);
      socket.emit("safety:warning", {
        code: "FRIEND_ERROR",
        message: "Unable to add friend right now. Please try again.",
      });
    }
  });

  socket.on("friend:message", async (rawPayload: unknown) => {
    const parsed = friendMessageSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_MESSAGE",
        message: "Message must be between 1 and 1000 characters.",
      });
      return;
    }

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) {
      socket.emit("friend:message:failed", {
        friendshipId: parsed.data.friendshipId,
        tempId: parsed.data.tempId,
        reason: "unauthorized",
      });
      return;
    }

    if (messageLimiter) {
      const decision = messageLimiter.consume(socket.id);
      if (!decision.allowed) {
        socket.emit("safety:warning", {
          code: "RATE_LIMITED",
          message: "You're sending messages too fast. Please slow down.",
        });
        socket.emit("friend:message:failed", {
          friendshipId: parsed.data.friendshipId,
          tempId: parsed.data.tempId,
          reason: "rate_limited",
        });
        return;
      }
    }

    try {
      const friendship = await resolveFriendship(callerDeviceId, parsed.data.friendshipId);
      if (!friendship) {
        socket.emit("friend:message:failed", {
          friendshipId: parsed.data.friendshipId,
          tempId: parsed.data.tempId,
          reason: "unauthorized",
        });
        return;
      }

      let outgoingText = parsed.data.text;
      let wasFiltered = false;
      if (filterEngine) {
        const check = filterEngine.evaluate(outgoingText);
        if (check.blocked) {
          socket.emit("safety:warning", {
            code: "MESSAGE_BLOCKED",
            message: "Your message was blocked by our safety filter.",
          });
          socket.emit("friend:message:failed", {
            friendshipId: parsed.data.friendshipId,
            tempId: parsed.data.tempId,
            reason: "blocked",
          });
          return;
        }
        outgoingText = check.text;
        wasFiltered = check.filtered;
      }

      const friendDeviceId =
        friendship.deviceAId === callerDeviceId
          ? friendship.deviceBId
          : friendship.deviceAId;

      const friendSocketIds = getSocketIdsByDevice(friendDeviceId);
      const messageId = randomUUID();
      const sentAtMs = Date.now();
      const sentAt = new Date(sentAtMs).toISOString();

      recordFriendMessageMeta(matchmaker, friendship.id, messageId, callerDeviceId, sentAtMs);
      recordFriendSnapshotMessage(matchmaker, friendship.id, {
        id: messageId,
        senderDeviceId: callerDeviceId,
        text: outgoingText,
        sentAt,
      });

      let delivered = false;
      for (const targetSocketId of friendSocketIds) {
        const targetSocket = io.sockets.sockets.get(targetSocketId);
        if (targetSocket) {
          delivered = true;
          targetSocket.emit("friend:message", {
            friendshipId: friendship.id,
            id: messageId,
            tempId: parsed.data.tempId,
            sender: "friend",
            text: outgoingText,
            sentAt,
            ...(wasFiltered ? { filtered: true } : {}),
          });
        }
      }

      const myEchoPayload = {
        friendshipId: friendship.id,
        id: messageId,
        tempId: parsed.data.tempId,
        sender: "me" as const,
        text: outgoingText,
        sentAt,
        delivered,
        ...(wasFiltered ? { filtered: true } : {}),
      };

      // Sync sender echo across all open tabs of the caller's device
      const callerSocketIds = getSocketIdsByDevice(callerDeviceId);
      if (callerSocketIds.length > 0) {
        for (const callerSocketId of callerSocketIds) {
          io.sockets.sockets.get(callerSocketId)?.emit("friend:message", myEchoPayload);
        }
      } else {
        socket.emit("friend:message", myEchoPayload);
      }

      if (!delivered) {
        socket.emit("safety:warning", {
          code: "FRIEND_OFFLINE",
          message: "Your friend is currently offline.",
        });
      }
    } catch (err) {
      console.error("[friend-message-error]", err instanceof Error ? err.message : err);
      socket.emit("friend:message:failed", {
        friendshipId: parsed.data.friendshipId,
        tempId: parsed.data.tempId,
        reason: "server_error",
      });
    }
  });

  socket.on("friend:message:edit", async (rawPayload: unknown) => {
    const parsed = friendEditMessageSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_MESSAGE",
        message: "Edited message must be between 1 and 1000 characters.",
      });
      return;
    }

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) {
      socket.emit("friend:message:edit_failed", {
        friendshipId: parsed.data.friendshipId,
        messageId: parsed.data.messageId,
        reason: "unauthorized",
      });
      return;
    }

    const meta = getFriendMessageMeta(matchmaker, parsed.data.friendshipId, parsed.data.messageId);
    if (!meta || meta.senderDeviceId !== callerDeviceId) {
      socket.emit("friend:message:edit_failed", {
        friendshipId: parsed.data.friendshipId,
        messageId: parsed.data.messageId,
        reason: "not_allowed",
      });
      return;
    }

    if (Date.now() - meta.sentAt > editWindowMs) {
      socket.emit("safety:warning", {
        code: "EDIT_EXPIRED",
        message: "This message can no longer be edited.",
      });
      socket.emit("friend:message:edit_failed", {
        friendshipId: parsed.data.friendshipId,
        messageId: parsed.data.messageId,
        reason: "window_expired",
      });
      return;
    }

    if (messageLimiter) {
      const decision = messageLimiter.consume(socket.id);
      if (!decision.allowed) {
        socket.emit("safety:warning", {
          code: "RATE_LIMITED",
          message: "You're editing messages too fast. Please slow down.",
        });
        socket.emit("friend:message:edit_failed", {
          friendshipId: parsed.data.friendshipId,
          messageId: parsed.data.messageId,
          reason: "rate_limited",
        });
        return;
      }
    }

    try {
      const friendship = await resolveFriendship(callerDeviceId, parsed.data.friendshipId);
      if (!friendship) {
        socket.emit("friend:message:edit_failed", {
          friendshipId: parsed.data.friendshipId,
          messageId: parsed.data.messageId,
          reason: "unauthorized",
        });
        return;
      }

      let outgoingText = parsed.data.text;
      let wasFiltered = false;
      if (filterEngine) {
        const check = filterEngine.evaluate(outgoingText);
        if (check.blocked) {
          socket.emit("safety:warning", {
            code: "MESSAGE_BLOCKED",
            message: "Your edit was blocked by our safety filter.",
          });
          socket.emit("friend:message:edit_failed", {
            friendshipId: parsed.data.friendshipId,
            messageId: parsed.data.messageId,
            reason: "blocked",
          });
          return;
        }
        outgoingText = check.text;
        wasFiltered = check.filtered;
      }

      const friendDeviceId =
        friendship.deviceAId === callerDeviceId
          ? friendship.deviceBId
          : friendship.deviceAId;

      const payload = {
        friendshipId: friendship.id,
        messageId: parsed.data.messageId,
        text: outgoingText,
        editedAt: new Date().toISOString(),
        ...(wasFiltered ? { filtered: true } : {}),
      };

      recordFriendSnapshotEdit(matchmaker, friendship.id, parsed.data.messageId, outgoingText);

      const targetIds = [
        ...getSocketIdsByDevice(callerDeviceId),
        ...getSocketIdsByDevice(friendDeviceId),
      ];
      if (targetIds.length === 0) {
        socket.emit("friend:message:edited", payload);
      } else {
        for (const targetSocketId of new Set(targetIds)) {
          io.sockets.sockets.get(targetSocketId)?.emit("friend:message:edited", payload);
        }
      }
    } catch (err) {
      console.error("[friend-edit-error]", err instanceof Error ? err.message : err);
      socket.emit("friend:message:edit_failed", {
        friendshipId: parsed.data.friendshipId,
        messageId: parsed.data.messageId,
        reason: "server_error",
      });
    }
  });

  socket.on("friend:typing", async (rawPayload: unknown) => {
    const parsed = friendTypingSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) return;

    try {
      const friendship = await resolveFriendship(callerDeviceId, parsed.data.friendshipId);
      if (!friendship) return;

      const friendDeviceId =
        friendship.deviceAId === callerDeviceId
          ? friendship.deviceBId
          : friendship.deviceAId;

      for (const targetSocketId of getSocketIdsByDevice(friendDeviceId)) {
        io.sockets.sockets.get(targetSocketId)?.emit("friend:typing", {
          friendshipId: friendship.id,
          isTyping: parsed.data.isTyping,
        });
      }
    } catch {
      // Typing events are best-effort
    }
  });

  socket.on("friend:seen", async (rawPayload: unknown) => {
    const parsed = friendSeenSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) return;

    const meta = getFriendMessageMeta(matchmaker, parsed.data.friendshipId, parsed.data.messageId);
    // Prevent forging "seen" receipts on your own messages or unknown IDs
    if (!meta || meta.senderDeviceId === callerDeviceId) return;

    try {
      const friendship = await resolveFriendship(callerDeviceId, parsed.data.friendshipId);
      if (!friendship) return;

      const friendDeviceId =
        friendship.deviceAId === callerDeviceId
          ? friendship.deviceBId
          : friendship.deviceAId;

      const payload = {
        friendshipId: friendship.id,
        messageId: parsed.data.messageId,
        seenAt: new Date().toISOString(),
      };

      for (const targetSocketId of getSocketIdsByDevice(friendDeviceId)) {
        io.sockets.sockets.get(targetSocketId)?.emit("friend:seen", payload);
      }
    } catch {
      // Read receipts are best-effort
    }
  });

  socket.on("friend:presence", async (rawPayload: unknown) => {
    const parsed = friendPresenceSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) return;

    const online: Record<string, boolean> = {};
    try {
      const cachedById = new Map(
        (friendRegistry?.getFriendshipsForDevice(callerDeviceId) ?? []).map((f) => [f.id, f])
      );

      await Promise.all(
        parsed.data.friendshipIds.map(async (friendshipId) => {
          let friendship = cachedById.get(friendshipId) ?? null;
          if (!friendship) {
            friendship = await store.findFriendshipById(friendshipId);
            if (friendship) {
              friendRegistry?.add(friendship);
            }
          }
          // Only return presence for friendships the caller actually belongs to
          if (
            !friendship ||
            (friendship.deviceAId !== callerDeviceId && friendship.deviceBId !== callerDeviceId)
          ) {
            return;
          }
          const friendDeviceId =
            friendship.deviceAId === callerDeviceId
              ? friendship.deviceBId
              : friendship.deviceAId;
          online[friendshipId] = getSocketIdsByDevice(friendDeviceId).length > 0;
        })
      );

      socket.emit("friend:presence", { online });
    } catch (err) {
      console.error("[friend-presence-error]", err instanceof Error ? err.message : err);
    }
  });

  socket.on("friend:unfriend", async (rawPayload: unknown) => {
    const parsed = friendIdSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_REQUEST",
        message: "Invalid unfriend request.",
      });
      return;
    }

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) return;

    try {
      const friendship = await resolveFriendship(callerDeviceId, parsed.data.friendshipId);
      if (!friendship) return;

      const friendDeviceId =
        friendship.deviceAId === callerDeviceId
          ? friendship.deviceBId
          : friendship.deviceAId;

      if (store.deleteFriendship) {
        await store.deleteFriendship(friendship.id);
      } else {
        await prisma.friendship.deleteMany({ where: { id: friendship.id } });
      }
      friendRegistry?.remove(friendship.id);
      clearFriendEphemeralData(matchmaker, friendship.id);
      emitFriendRemoved(friendship.id, callerDeviceId, friendDeviceId);
    } catch (err) {
      console.error("[friend-unfriend-error]", err instanceof Error ? err.message : err);
      socket.emit("safety:warning", {
        code: "UNFRIEND_ERROR",
        message: "Unable to unfriend right now. Please try again.",
      });
    }
  });

  socket.on("friend:block", async (rawPayload: unknown) => {
    const parsed = friendIdSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_REQUEST",
        message: "Invalid block request.",
      });
      return;
    }

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) return;

    try {
      const friendship = await resolveFriendship(callerDeviceId, parsed.data.friendshipId);
      if (!friendship) return;

      const friendDeviceId =
        friendship.deviceAId === callerDeviceId
          ? friendship.deviceBId
          : friendship.deviceAId;

      if (store.deleteFriendship && safetyStore) {
        await Promise.all([
          store.deleteFriendship(friendship.id),
          safetyStore.upsertBlock(callerDeviceId, friendDeviceId),
        ]);
      } else {
        await prisma.$transaction([
          prisma.friendship.deleteMany({ where: { id: friendship.id } }),
          prisma.deviceBlock.upsert({
            where: {
              blockerId_blockedId: {
                blockerId: callerDeviceId,
                blockedId: friendDeviceId,
              },
            },
            update: {},
            create: { blockerId: callerDeviceId, blockedId: friendDeviceId },
          }),
        ]);
      }

      friendRegistry?.remove(friendship.id);
      blockRegistry?.addPair(callerDeviceId, friendDeviceId);
      clearFriendEphemeralData(matchmaker, friendship.id);
      emitFriendRemoved(friendship.id, callerDeviceId, friendDeviceId);
      socket.emit("safety:warning", {
        code: "USER_BLOCKED",
        message: "User blocked. You will not be matched with them again.",
      });
    } catch (err) {
      console.error("[friend-block-error]", err instanceof Error ? err.message : err);
      socket.emit("safety:warning", {
        code: "BLOCK_ERROR",
        message: "Unable to block user right now. Please try again.",
      });
    }
  });

  socket.on("friend:report", async (rawPayload: unknown) => {
    const parsed = friendReportSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_REPORT_REQUEST",
        message: "Please choose a reason for reporting.",
      });
      return;
    }

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) return;

    try {
      const friendship = await resolveFriendship(callerDeviceId, parsed.data.friendshipId);
      if (!friendship) return;

      const friendDeviceId =
        friendship.deviceAId === callerDeviceId
          ? friendship.deviceBId
          : friendship.deviceAId;

      const serverSnapshot = getFriendSnapshotMessages(
        matchmaker,
        friendship.id,
        callerDeviceId
      ).slice(-MAX_FRIEND_SNAPSHOT_MESSAGES);

      if (store.deleteFriendship && safetyStore) {
        await safetyStore.createReport({
          reporterId: callerDeviceId,
          reportedId: friendDeviceId,
          reason: parsed.data.reason,
          snapshot: serverSnapshot,
        });
        await Promise.all([
          store.deleteFriendship(friendship.id),
          safetyStore.upsertBlock(callerDeviceId, friendDeviceId),
        ]);
      } else {
        await prisma.$transaction([
          prisma.report.create({
            data: {
              reporterId: callerDeviceId,
              reportedId: friendDeviceId,
              reason: parsed.data.reason,
              snapshotJson: serverSnapshot as unknown as Prisma.InputJsonValue,
              status: "OPEN",
            },
          }),
          prisma.friendship.deleteMany({ where: { id: friendship.id } }),
          prisma.deviceBlock.upsert({
            where: {
              blockerId_blockedId: {
                blockerId: callerDeviceId,
                blockedId: friendDeviceId,
              },
            },
            update: {},
            create: { blockerId: callerDeviceId, blockedId: friendDeviceId },
          }),
        ]);
      }

      friendRegistry?.remove(friendship.id);
      blockRegistry?.addPair(callerDeviceId, friendDeviceId);
      clearFriendEphemeralData(matchmaker, friendship.id);
      emitFriendRemoved(friendship.id, callerDeviceId, friendDeviceId);
      socket.emit("safety:warning", {
        code: "REPORT_SUBMITTED",
        message: "Report submitted. Thank you for keeping Whispr safe.",
      });
    } catch (err) {
      console.error("[friend-report-error]", err instanceof Error ? err.message : err);
      socket.emit("safety:warning", {
        code: "REPORT_ERROR",
        message: "Unable to submit report right now. Please try again.",
      });
    }
  });
}
