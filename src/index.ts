import http from "node:http";
import { createApp } from "./app";
import { env } from "./config/env";
import { prisma } from "./db";

const app = createApp();
const server = http.createServer(app);

server.listen(env.PORT, () => {
  console.log(`whispr-server listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
});

// Graceful shutdown for clean container restarts (Railway / Render)
function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
