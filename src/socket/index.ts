import type http from "node:http";
import { Server, type Socket } from "socket.io";
import { z } from "zod";
import { env } from "../config/env";
import { prisma } from "../db";
import { FilterEngine } from "../moderation/filters";
import { IpConnectionLimiter, TokenBucketLimiter } from "../moderation/rateLimit";
import { registerChatHandlers, tryResumeChatSession } from "./chatHandlers";
import {
  defaultPrismaFriendStore,
  emitFriendPresenceUpdate,
  FriendRegistry,
  registerFriendHandlers,
} from "./friendHandlers";
import {
  BlockRegistry,
  defaultPrismaSafetyStore,
  registerSafetyHandlers,
} from "./safetyHandlers";
import { Matchmaker } from "./matchmaker";
import { hashWithSalt, isBanActive, normalizeIp } from "./security";

const sessionInitSchema = z.object({
  deviceSecret: z.string().min(16).max(128),
  mode: z.enum(["chat", "friends"]).default("chat"),
  lastRoomId: z.string().min(1).max(128).optional(),
});

// Track active tabs/sockets per anonymous deviceId so moderation bans disconnect immediately
const activeSocketsByDevice = new Map<string, Set<string>>();
const matchmaker = new Matchmaker();
const filterEngine = new FilterEngine();
const messageLimiter = new TokenBucketLimiter({ capacity: 5, refillWindowMs: 3_000 });
const ipConnectionLimiter = new IpConnectionLimiter(env.MAX_CONNECTIONS_PER_IP);
const blockRegistry = new BlockRegistry();
const friendRegistry = new FriendRegistry();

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

export async function refreshFriendRegistry() {
  try {
    await friendRegistry.loadFromDb(defaultPrismaFriendStore);
  } catch (err) {
    console.error("[friend-registry-refresh-error]", err instanceof Error ? err.message : err);
  }
}

// Bounded per-IP limiter for session:init (CGNAT-friendly default: 60/min)
const SESSION_INIT_WINDOW_MS = 60_000;
const SESSION_INIT_MAX_ENTRIES = 10_000;
const SESSION_INIT_SWEEP_MS = 60_000;
const sessionInitAttempts = new Map<string, { count: number; resetAt: number }>();

function pruneSessionInitAttempts(now = Date.now()) {
  for (const [key, entry] of sessionInitAttempts) {
    if (entry.resetAt <= now) {
      sessionInitAttempts.delete(key);
    }
  }
}

const sessionInitSweepTimer = setInterval(() => {
  pruneSessionInitAttempts();
}, SESSION_INIT_SWEEP_MS);
sessionInitSweepTimer.unref();

function checkSessionInitRateLimit(ipHash: string): boolean {
  const now = Date.now();
  const existing = sessionInitAttempts.get(ipHash);
  if (!existing || existing.resetAt <= now) {
    if (!existing && sessionInitAttempts.size >= SESSION_INIT_MAX_ENTRIES) {
      const oldestKey = sessionInitAttempts.keys().next().value;
      if (oldestKey !== undefined) {
        sessionInitAttempts.delete(oldestKey);
      }
    }
    sessionInitAttempts.set(ipHash, { count: 1, resetAt: now + SESSION_INIT_WINDOW_MS });
    return true;
  }
  if (existing.count >= env.SESSION_INIT_MAX_PER_MIN) {
    return false;
  }
  existing.count += 1;
  return true;
}

// Short TTL cache for returning devices to cushion Neon DB during reconnect storms
const DEVICE_CACHE_TTL_MS = 2 * 60_000;
const DEVICE_CACHE_MAX_ENTRIES = 20_000;
const LAST_SEEN_UPDATE_INTERVAL_MS = 10 * 60_000;

interface CachedDeviceRecord {
  id: string;
  isBanned: boolean;
  banReason: string | null;
  banExpiresAt: Date | null;
  lastSeenSyncedAt: number;
  cachedAt: number;
}

const deviceCacheBySecretHash = new Map<string, CachedDeviceRecord>();
const secretHashByDeviceId = new Map<string, string>();
const deviceRelationsLoadedAt = new Map<string, number>();

function getCachedDevice(secretHash: string): CachedDeviceRecord | null {
  const entry = deviceCacheBySecretHash.get(secretHash);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > DEVICE_CACHE_TTL_MS) {
    deviceCacheBySecretHash.delete(secretHash);
    secretHashByDeviceId.delete(entry.id);
    return null;
  }
  return entry;
}

function setCachedDevice(secretHash: string, record: CachedDeviceRecord) {
  if (!deviceCacheBySecretHash.has(secretHash) && deviceCacheBySecretHash.size >= DEVICE_CACHE_MAX_ENTRIES) {
    const oldestKey = deviceCacheBySecretHash.keys().next().value;
    if (oldestKey !== undefined) {
      const evicted = deviceCacheBySecretHash.get(oldestKey);
      deviceCacheBySecretHash.delete(oldestKey);
      if (evicted) secretHashByDeviceId.delete(evicted.id);
    }
  }
  deviceCacheBySecretHash.set(secretHash, record);
  secretHashByDeviceId.set(record.id, secretHash);
}

export function invalidateDeviceCache(deviceId: string) {
  deviceRelationsLoadedAt.delete(deviceId);
  const secretHash = secretHashByDeviceId.get(deviceId);
  if (secretHash) {
    deviceCacheBySecretHash.delete(secretHash);
    secretHashByDeviceId.delete(deviceId);
  }
}

// Short offline grace window avoids presence flicker and DB thrashing on brief blips
const OFFLINE_GRACE_MS = 10_000;
const offlineGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearOfflineGraceTimer(deviceId: string) {
  const existing = offlineGraceTimers.get(deviceId);
  if (existing) {
    clearTimeout(existing);
    offlineGraceTimers.delete(deviceId);
  }
}

function getActiveDeviceCount(): number {
  return activeSocketsByDevice.size;
}

export function getLiveMatchStats() {
  return {
    onlineCount: getActiveDeviceCount(),
    ...matchmaker.getStats(),
  };
}

export interface WhisprSocket extends Socket {
  data: {
    deviceId?: string;
    ipHash?: string;
    initializing?: boolean;
    mode?: "chat" | "friends";
    language?: "bn" | "en" | "any";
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
  // Always invalidate cached device state immediately so bans take effect right away
  invalidateDeviceCache(deviceId);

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

export function isAllowedSocketOrigin(
  origin: string | undefined,
  allowedOrigins: readonly string[],
  isProduction: boolean
): { allowed: boolean; reason?: string } {
  if (!origin) {
    return isProduction
      ? { allowed: false, reason: "Origin required" }
      : { allowed: true };
  }
  const normalized = origin.trim().replace(/\/+$/, "");
  if (!allowedOrigins.includes(normalized)) {
    return { allowed: false, reason: "Forbidden origin" };
  }
  return { allowed: true };
}

export function attachSocketServer(httpServer: http.Server): Server {
  const io = new Server(httpServer, {
    cors: {
      origin: env.CORS_ORIGINS,
      credentials: true,
    },
    // Reject disallowed origins at the Engine.IO HTTP handshake before allocating a session
    allowRequest(req, callback) {
      const check = isAllowedSocketOrigin(
        req.headers.origin,
        env.CORS_ORIGINS,
        env.isProduction
      );
      if (!check.allowed) {
        callback(check.reason ?? "Forbidden origin", false);
        return;
      }
      callback(null, true);
    },
    maxHttpBufferSize: 16 * 1024, // 16 KB cap prevents oversized payload DoS
    pingInterval: 25_000,
    pingTimeout: 20_000,
  });

  // Defense-in-depth origin check on Socket.IO middleware
  io.use((socket, next) => {
    const check = isAllowedSocketOrigin(
      socket.handshake.headers.origin,
      env.CORS_ORIGINS,
      env.isProduction
    );
    if (!check.allowed) {
      next(new Error(check.reason ?? "Forbidden origin"));
      return;
    }

    next();
  });

  // Throttle global presence broadcasts (dirty-check on interval) to prevent event storms
  let lastBroadcastCount = -1;
  const flushPresence = () => {
    const current = getActiveDeviceCount();
    if (current === lastBroadcastCount) return;
    lastBroadcastCount = current;
    io.emit("presence:count", { onlineCount: current });
  };
  const presenceTimer = setInterval(flushPresence, env.PRESENCE_BROADCAST_INTERVAL_MS);
  presenceTimer.unref();
  httpServer.once("close", () => {
    clearInterval(presenceTimer);
  });

  // Warm DB-backed filter rules in the background (small table).
  // Blocks and friendships are lazy-loaded per device on session:init.
  void refreshFilterRules();

  io.on("connection", (socket: WhisprSocket) => {
    socket.on("session:init", async (rawPayload: unknown) => {
      // Prevent repeated or concurrent session:init calls on the same socket (DB spam DoS)
      if (socket.data.deviceId) {
        socket.emit("session:ready", {
          deviceId: socket.data.deviceId,
          onlineCount: getActiveDeviceCount(),
        });
        return;
      }
      if (socket.data.initializing || socket.disconnected || !socket.connected) {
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

      socket.data.initializing = true;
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

        const now = Date.now();
        let device = getCachedDevice(secretHash);

        if (!device) {
          let dbDevice;
          try {
            dbDevice = await prisma.anonymousDevice.upsert({
              where: { secretHash },
              update: {
                lastSeenAt: new Date(now),
                lastIpHash,
              },
              create: {
                secretHash,
                lastIpHash,
              },
            });
          } catch (upsertErr: unknown) {
            // Two concurrent session:init calls for a brand-new secretHash can hit P2002
            const code =
              typeof upsertErr === "object" && upsertErr !== null && "code" in upsertErr
                ? (upsertErr as { code?: unknown }).code
                : undefined;
            if (code !== "P2002") throw upsertErr;
            dbDevice = await prisma.anonymousDevice.findUniqueOrThrow({
              where: { secretHash },
            });
          }

          device = {
            id: dbDevice.id,
            isBanned: dbDevice.isBanned,
            banReason: dbDevice.banReason,
            banExpiresAt: dbDevice.banExpiresAt,
            lastSeenSyncedAt: now,
            cachedAt: now,
          };
          setCachedDevice(secretHash, device);
        } else if (now - device.lastSeenSyncedAt > LAST_SEEN_UPDATE_INTERVAL_MS) {
          device.lastSeenSyncedAt = now;
          void prisma.anonymousDevice
            .update({
              where: { id: device.id },
              data: { lastSeenAt: new Date(now), lastIpHash },
            })
            .catch(() => {
              // Non-fatal background refresh
            });
        }

        // Abort before mutating in-memory registries if socket dropped while awaiting DB
        if (socket.disconnected || !socket.connected) {
          return;
        }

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
          device.isBanned = false;
          device.banReason = null;
          device.banExpiresAt = null;
          await prisma.anonymousDevice.update({
            where: { id: device.id },
            data: { isBanned: false, banReason: null, banExpiresAt: null },
          });
          if (socket.disconnected || !socket.connected) {
            return;
          }
        }

        // Load blocks & friendships before acquiring active socket/IP slots so a
        // mid-init disconnect can never leak a slot or hijack a room.
        const wasOffline = getSocketIdsByDevice(device.id).length === 0;
        const lastLoadedAt = deviceRelationsLoadedAt.get(device.id) ?? 0;
        const relationsStale = Date.now() - lastLoadedAt > DEVICE_CACHE_TTL_MS;

        if (wasOffline || relationsStale) {
          // Lazy-load only this device's blocks & friendships so RAM scales with online users
          await Promise.allSettled([
            blockRegistry.loadForDevice(device.id, defaultPrismaSafetyStore),
            friendRegistry.loadForDevice(device.id, defaultPrismaFriendStore),
          ]);
          if (deviceRelationsLoadedAt.size >= DEVICE_CACHE_MAX_ENTRIES && !deviceRelationsLoadedAt.has(device.id)) {
            const oldestKey = deviceRelationsLoadedAt.keys().next().value;
            if (oldestKey !== undefined) {
              deviceRelationsLoadedAt.delete(oldestKey);
            }
          }
          deviceRelationsLoadedAt.set(device.id, Date.now());
        }

        if (socket.disconnected || !socket.connected) {
          return;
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
        socket.data.mode = parsed.data.mode;
        clearOfflineGraceTimer(device.id);
        registerActiveSocket(device.id, socket.id);

        const onlineCount = getActiveDeviceCount();
        socket.emit("session:ready", {
          deviceId: device.id,
          onlineCount,
        });
        if (wasOffline) {
          emitFriendPresenceUpdate(
            io,
            device.id,
            true,
            friendRegistry,
            getSocketIdsByDevice
          );
        }

        // Only attempt random-chat resume for chat sockets (never steal a room from `/friends`)
        if (parsed.data.mode !== "friends") {
          tryResumeChatSession(io, socket, matchmaker, {
            lastRoomId: parsed.data.lastRoomId,
          });
        }
      } catch (err) {
        console.error("[socket-session-error]", err instanceof Error ? err.message : err);
        // Keep socket open so client can retry session:init with backoff
        socket.emit("safety:warning", {
          code: "SESSION_ERROR",
          message: "Unable to initialize session. Retrying…",
        });
      } finally {
        socket.data.initializing = false;
      }
    });

    socket.on("disconnect", () => {
      if (socket.data.ipHash) {
        ipConnectionLimiter.release(socket.data.ipHash);
      }
      if (socket.data.deviceId) {
        const deviceId = socket.data.deviceId;
        unregisterActiveSocket(deviceId, socket.id);
        if (getSocketIdsByDevice(deviceId).length === 0) {
          clearOfflineGraceTimer(deviceId);
          const timer = setTimeout(() => {
            offlineGraceTimers.delete(deviceId);
            if (getSocketIdsByDevice(deviceId).length > 0) return;
            emitFriendPresenceUpdate(
              io,
              deviceId,
              false,
              friendRegistry,
              getSocketIdsByDevice
            );
            const isDeviceActive = (id: string) => getSocketIdsByDevice(id).length > 0;
            blockRegistry.evictDevice(deviceId, isDeviceActive);
            friendRegistry.evictDevice(deviceId, isDeviceActive);
            deviceRelationsLoadedAt.delete(deviceId);
          }, OFFLINE_GRACE_MS);
          timer.unref();
          offlineGraceTimers.set(deviceId, timer);
        }
      }
    });

    const isExcludedFromMatch = (deviceA: string, deviceB: string) =>
      blockRegistry.isBlocked(deviceA, deviceB) ||
      friendRegistry.areFriends(deviceA, deviceB);

    registerChatHandlers(io, socket, matchmaker, isExcludedFromMatch, {
      filterEngine,
      messageLimiter,
    });

    registerFriendHandlers(io, socket, matchmaker, {
      store: defaultPrismaFriendStore,
      getSocketIdsByDevice,
      filterEngine,
      messageLimiter,
      friendRegistry,
      blockRegistry,
    });

    registerSafetyHandlers(io, socket, matchmaker, {
      store: defaultPrismaSafetyStore,
      blockRegistry,
    });
  });

  return io;
}
