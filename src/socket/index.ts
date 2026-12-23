import type http from "node:http";
import { Server, type Socket } from "socket.io";
import { z } from "zod";
import { env } from "../config/env";
import { prisma } from "../db";
import { FilterEngine } from "../moderation/filters";
import { IpConnectionLimiter, TokenBucketLimiter } from "../moderation/rateLimit";
import { registerChatHandlers, tryResumeChatSession } from "./chatHandlers";
import { defaultPrismaFriendStore, registerFriendHandlers } from "./friendHandlers";
import {
  BlockRegistry,
  defaultPrismaSafetyStore,
  registerSafetyHandlers,
} from "./safetyHandlers";
import { Matchmaker } from "./matchmaker";
import { hashWithSalt, isBanActive, normalizeIp } from "./security";

const sessionInitSchema = z.object({
  deviceSecret: z.string().min(16).max(128),
});

// Track active tabs/sockets per anonymous deviceId so moderation bans disconnect immediately
const activeSocketsByDevice = new Map<string, Set<string>>();
const matchmaker = new Matchmaker();
const filterEngine = new FilterEngine();
const messageLimiter = new TokenBucketLimiter({ capacity: 5, refillWindowMs: 3_000 });
const ipConnectionLimiter = new IpConnectionLimiter(5);
const blockRegistry = new BlockRegistry();

export async function refreshFilterRules() {
  try {
    await filterEngine.loadFromDb(prisma, true);
  } catch (err) {
    console.error("[filter-rules-refresh-error]", err instanceof Error ? err.message : err);
  }
}

export async function refreshBlockRegistry() {
  try {
    await blockRegistry.loadFromDb(defaultPrismaSafetyStore);
  } catch (err) {
    console.error("[block-registry-refresh-error]", err instanceof Error ? err.message : err);
  }
}

// Simple per-IP limiter for session:init to prevent DB row-spam DoS
const SESSION_INIT_WINDOW_MS = 60_000;
const SESSION_INIT_MAX_PER_WINDOW = 20;
const sessionInitAttempts = new Map<string, { count: number; resetAt: number }>();

function checkSessionInitRateLimit(ipHash: string): boolean {
  const now = Date.now();
  const existing = sessionInitAttempts.get(ipHash);
  if (!existing || existing.resetAt <= now) {
    sessionInitAttempts.set(ipHash, { count: 1, resetAt: now + SESSION_INIT_WINDOW_MS });
    return true;
  }
  if (existing.count >= SESSION_INIT_MAX_PER_WINDOW) {
    return false;
  }
  existing.count += 1;
  return true;
}

function getActiveSocketCount(): number {
  let count = 0;
  for (const set of activeSocketsByDevice.values()) {
    count += set.size;
  }
  return count;
}

export function getLiveMatchStats() {
  return {
    onlineCount: getActiveSocketCount(),
    ...matchmaker.getStats(),
  };
}

export interface WhisprSocket extends Socket {
  data: {
    deviceId?: string;
    ipHash?: string;
  };
}

function getHashSalt(): string {
  if (env.HASH_SALT) return env.HASH_SALT;
  if (env.isProduction) {
    throw new Error("HASH_SALT must be set in production");
  }
  return "dev-only-insecure-salt-change-me";
}

function extractClientIp(socket: Socket): string {
  if (env.isProduction) {
    const forwarded = socket.handshake.headers["x-forwarded-for"];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0];
    if (first?.trim()) return normalizeIp(first.trim());
  }
  return normalizeIp(socket.handshake.address);
}

function registerActiveSocket(deviceId: string, socketId: string) {
  let set = activeSocketsByDevice.get(deviceId);
  if (!set) {
    set = new Set<string>();
    activeSocketsByDevice.set(deviceId, set);
  }
  set.add(socketId);
}

function unregisterActiveSocket(deviceId: string, socketId: string) {
  const set = activeSocketsByDevice.get(deviceId);
  if (!set) return;
  set.delete(socketId);
  if (set.size === 0) {
    activeSocketsByDevice.delete(deviceId);
  }
}

export function getSocketIdsByDevice(deviceId: string): string[] {
  const set = activeSocketsByDevice.get(deviceId);
  return set ? Array.from(set) : [];
}

export function disconnectDevice(
  io: Server,
  deviceId: string,
  reason: string,
  expiresAt?: Date | null
) {
  const socketIds = activeSocketsByDevice.get(deviceId);
  if (!socketIds) return;

  for (const socketId of socketIds) {
    const target = io.sockets.sockets.get(socketId);
    if (target) {
      target.emit("error:banned", {
        reason,
        expiresAt: expiresAt ? expiresAt.toISOString() : undefined,
      });
      target.disconnect(true);
    }
  }
  activeSocketsByDevice.delete(deviceId);
}

export function attachSocketServer(httpServer: http.Server): Server {
  const io = new Server(httpServer, {
    cors: {
      origin: env.CORS_ORIGINS,
      credentials: true,
    },
    maxHttpBufferSize: 16 * 1024, // 16 KB cap prevents oversized payload DoS
    pingInterval: 25_000,
    pingTimeout: 20_000,
  });

  // Defense-in-depth origin check on handshake
  io.use((socket, next) => {
    const origin = socket.handshake.headers.origin;
    if (!origin) {
      if (env.isProduction) {
        next(new Error("Origin required"));
        return;
      }
      next();
      return;
    }

    if (!env.CORS_ORIGINS.includes(origin)) {
      next(new Error("Forbidden origin"));
      return;
    }

    next();
  });

  const emitPresence = () => {
    io.emit("presence:count", { onlineCount: getActiveSocketCount() });
  };

  // Warm DB-backed filter rules and block pairs in the background
  void refreshFilterRules();
  void refreshBlockRegistry();

  io.on("connection", (socket: WhisprSocket) => {
    socket.on("session:init", async (rawPayload: unknown) => {
      // Prevent repeated session:init calls on an already-initialized socket (DB spam DoS)
      if (socket.data.deviceId) {
        socket.emit("session:ready", {
          deviceId: socket.data.deviceId,
          onlineCount: getActiveSocketCount(),
        });
        return;
      }

      const parsed = sessionInitSchema.safeParse(rawPayload);
      if (!parsed.success) {
        socket.emit("safety:warning", {
          code: "INVALID_SESSION",
          message: "Invalid device session payload.",
        });
        return;
      }

      try {
        const salt = getHashSalt();
        const secretHash = hashWithSalt(parsed.data.deviceSecret, salt);
        const lastIpHash = hashWithSalt(extractClientIp(socket), salt);

        if (!checkSessionInitRateLimit(lastIpHash)) {
          socket.emit("safety:warning", {
            code: "RATE_LIMITED",
            message: "Too many connection attempts. Please wait a moment.",
          });
          socket.disconnect(true);
          return;
        }

        const device = await prisma.anonymousDevice.upsert({
          where: { secretHash },
          update: {
            lastSeenAt: new Date(),
            lastIpHash,
          },
          create: {
            secretHash,
            lastIpHash,
          },
        });

        if (isBanActive(device)) {
          socket.emit("error:banned", {
            reason: device.banReason || "Your device is temporarily banned.",
            expiresAt: device.banExpiresAt?.toISOString(),
          });
          socket.disconnect(true);
          return;
        }

        // If an expired temp ban is still flagged, clear it lazily
        if (device.isBanned && !isBanActive(device)) {
          await prisma.anonymousDevice.update({
            where: { id: device.id },
            data: { isBanned: false, banReason: null, banExpiresAt: null },
          });
        }

        if (!ipConnectionLimiter.tryAcquire(lastIpHash)) {
          socket.emit("safety:warning", {
            code: "TOO_MANY_CONNECTIONS",
            message: "Too many active connections from your network.",
          });
          socket.disconnect(true);
          return;
        }
        socket.data.ipHash = lastIpHash;

        // Refresh DB-backed filter rules lazily (cached by TTL)
        void filterEngine.loadFromDb(prisma).catch(() => {
          // Keep last known + built-in rules active if DB read fails transiently
        });

        socket.data.deviceId = device.id;
        registerActiveSocket(device.id, socket.id);

        const onlineCount = getActiveSocketCount();
        socket.emit("session:ready", {
          deviceId: device.id,
          onlineCount,
        });
        emitPresence();

        // Layer 2: seamlessly restore a room if the user reconnected within the grace window
        tryResumeChatSession(io, socket, matchmaker);
      } catch (err) {
        console.error("[socket-session-error]", err instanceof Error ? err.message : err);
        socket.emit("safety:warning", {
          code: "SESSION_ERROR",
          message: "Unable to initialize session. Please reconnect.",
        });
      }
    });

    socket.on("disconnect", () => {
      if (socket.data.ipHash) {
        ipConnectionLimiter.release(socket.data.ipHash);
      }
      if (socket.data.deviceId) {
        unregisterActiveSocket(socket.data.deviceId, socket.id);
      }
      emitPresence();
    });

    registerChatHandlers(io, socket, matchmaker, blockRegistry.isBlocked, {
      filterEngine,
      messageLimiter,
    });

    registerFriendHandlers(io, socket, matchmaker, {
      store: defaultPrismaFriendStore,
      getSocketIdsByDevice,
      filterEngine,
      messageLimiter,
    });

    registerSafetyHandlers(io, socket, matchmaker, {
      store: defaultPrismaSafetyStore,
      blockRegistry,
    });
  });

  return io;
}
