import http from "node:http";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import { env } from "./config/env";

const app = express();

// Hide framework fingerprint header
app.disable("x-powered-by");

// Security headers (CSP, X-Content-Type-Options, Referrer-Policy, HSTS in prod, etc.)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    hsts: env.isProduction ? { maxAge: 31_536_000, includeSubDomains: true } : false,
  })
);

// Strict CORS allowlist (never use "*" with credentials)
app.use(
  cors({
    origin(origin, callback) {
      // Allow server-to-server / curl requests without an Origin header
      if (!origin) {
        callback(null, true);
        return;
      }

      if (env.CORS_ORIGINS.includes(origin)) {
        callback(null, true);
        return;
      }

      callback(new Error("Origin not allowed by CORS"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

// Cap JSON body size to mitigate oversized payload DoS
app.use(express.json({ limit: "32kb" }));

// Public health check endpoint (used by Railway / Render / uptime checks)
app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    app: "whispr-server",
    timestamp: new Date().toISOString(),
  });
});

// Generic 404 handler (do not leak route info)
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

// Global error handler (never expose stack traces to clients)
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (err.message === "Origin not allowed by CORS") {
    res.status(403).json({ error: "Forbidden origin" });
    return;
  }

  console.error("[server-error]", err.message);
  res.status(500).json({ error: "Internal server error" });
});

const server = http.createServer(app);

server.listen(env.PORT, () => {
  console.log(`whispr-server listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
});

// Graceful shutdown for clean container restarts (Railway / Render)
function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
