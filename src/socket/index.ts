import type http from "node:http";
import { Server, type Socket } from "socket.io";
import { z } from "zod";
import { env } from "../config/env";
import { prisma } from "../db";
import { registerChatHandlers } from "./chatHandlers";
import { Matchmaker } from "./matchmaker";
import { hashWithSalt, isBanActive, normalizeIp } from "./security";

const sessionInitSchema = z.object({
  deviceSecret: z.string().min(16).max(128),
});

// Track active tabs/sockets per anonymous deviceId so moderation bans disconnect immediately
const activeSocketsByDevice = new Map<string, Set<string>>();
const matchmaker = new Matchmaker();

export function getLiveMatchStats() {
  return matchmaker.getStats();
}

export interface WhisprSocket extends Socket {
  data: {
    deviceId?: string;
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
    io.emit("presence:count", { onlineCount: io.engine.clientsCount });
  };

  io.on("connection", (socket: WhisprSocket) => {
    emitPresence();

    socket.on("session:init", async (rawPayload: unknown) => {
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

        socket.data.deviceId = device.id;
        registerActiveSocket(device.id, socket.id);

        socket.emit("session:ready", {
          deviceId: device.id,
          onlineCount: io.engine.clientsCount,
        });
      } catch (err) {
        console.error("[socket-session-error]", err instanceof Error ? err.message : err);
        socket.emit("safety:warning", {
          code: "SESSION_ERROR",
          message: "Unable to initialize session. Please reconnect.",
        });
      }
    });

    socket.on("disconnect", () => {
      if (socket.data.deviceId) {
        unregisterActiveSocket(socket.data.deviceId, socket.id);
      }
      emitPresence();
    });

    registerChatHandlers(io, socket, matchmaker);
  });

  return io;
}
