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
  const { store, getSocketIdsByDevice, filterEngine, messageLimiter } = options;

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
      const friendship = await store.findFriendshipById(parsed.data.friendshipId);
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

      socket.emit("friend:message", {
        friendshipId: friendship.id,
        id: messageId,
        tempId: parsed.data.tempId,
        sender: "me",
        text: outgoingText,
        sentAt,
        delivered,
        ...(wasFiltered ? { filtered: true } : {}),
      });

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
      await Promise.all(
        parsed.data.friendshipIds.map(async (friendshipId) => {
          const friendship = await store.findFriendshipById(friendshipId);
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
