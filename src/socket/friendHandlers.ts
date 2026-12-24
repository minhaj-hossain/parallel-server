import { randomUUID } from "node:crypto";
import type { Server } from "socket.io";
import { z } from "zod";
import { prisma } from "../db";
import type { FilterEngine } from "../moderation/filters";
import type { TokenBucketLimiter } from "../moderation/rateLimit";
import type { WhisprSocket } from "./index";
import type { Matchmaker } from "./matchmaker";

const friendRequestSchema = z.object({
  roomId: z.string().min(1).max(128),
});

const friendMessageSchema = z.object({
  friendshipId: z.string().min(1).max(128),
  tempId: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(1000),
});

const friendPresenceSchema = z.object({
  friendshipIds: z.array(z.string().min(1).max(128)).max(50),
});

export interface FriendshipRecord {
  id: string;
  deviceAId: string;
  deviceBId: string;
}

export interface FriendStore {
  upsertFriendship(deviceAId: string, deviceBId: string): Promise<FriendshipRecord>;
  findFriendshipById(friendshipId: string): Promise<FriendshipRecord | null>;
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
}

/**
 * Registers mutual anonymous friend handshake (`friend:request`) and
 * real-time friend messaging (`friend:message`).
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
  const { store, getSocketIdsByDevice, filterEngine, messageLimiter, friendRegistry } = options;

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
      let friendship =
        friendRegistry
          ?.getFriendshipsForDevice(callerDeviceId)
          .find((f) => f.id === parsed.data.friendshipId) ?? null;
      if (!friendship) {
        friendship = await store.findFriendshipById(parsed.data.friendshipId);
        if (friendship) {
          friendRegistry?.add(friendship);
        }
      }
      if (
        !friendship ||
        (friendship.deviceAId !== callerDeviceId && friendship.deviceBId !== callerDeviceId)
      ) {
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
      const sentAt = new Date().toISOString();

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
}
