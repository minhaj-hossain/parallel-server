import http from "node:http";
import { createApp } from "./app";
import { env } from "./config/env";
import { prisma } from "./db";
import {
  attachSocketServer,
  disconnectDevice,
  invalidateDeviceCache,
} from "./socket";

let banHandler: ((deviceId: string, reason: string, expiresAt: Date | null) => void) | null = null;
const app = createApp({
  onBanDevice: (deviceId, reason, expiresAt) => {
    banHandler?.(deviceId, reason, expiresAt);
  },
  onUnbanDevice: (deviceId) => {
    invalidateDeviceCache(deviceId);
  },
});
const server = http.createServer(app);
const io = attachSocketServer(server);
banHandler = (deviceId, reason, expiresAt) => {
  disconnectDevice(io, deviceId, reason, expiresAt);
};

server.listen(env.PORT, () => {
  console.log(`whispr-server listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
});

// Graceful shutdown for clean container restarts (Railway / Render)
function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  io.close();
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
