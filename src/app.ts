import { toNodeHandler } from "better-auth/node";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { auth } from "./auth";
import { env } from "./config/env";
import { requireAdmin, requireStaff } from "./middleware/rbac";
import { createAdminRouter } from "./routes/admin";
import { healthRouter } from "./routes/health";
import { createModRouter } from "./routes/mod";
import { getLiveMatchStats, refreshFilterRules } from "./socket";

export interface CreateAppOptions {
  onBanDevice?: (deviceId: string, reason: string, expiresAt: Date | null) => void;
  onUnbanDevice?: (deviceId: string) => void;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();

  // Hide framework fingerprint header
  app.disable("x-powered-by");

  // Required behind reverse proxies (Railway / Render) so rate limits see real client IPs
  if (env.isProduction) {
    app.set("trust proxy", 1);
  }

  // Security headers (CSP, X-Content-Type-Options, Referrer-Policy, HSTS in prod, etc.)
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'none'"],
        },
      },
      xFrameOptions: { action: "deny" },
      referrerPolicy: { policy: "no-referrer" },
      // Allow cross-origin Socket.IO polling from Vercel → Railway/Render while CORS remains strictly allowlisted.
      crossOriginResourcePolicy: { policy: "cross-origin" },
      hsts: env.isProduction ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    })
  );

  // Permissions-Policy is not emitted by Helmet 8 by default
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  });

  // Strict CORS allowlist (never use "*" with credentials)
  app.use(
    cors({
      origin(origin, callback) {
        // Allow server-to-server / curl requests without an Origin header
        const normalizedOrigin = origin?.trim().replace(/\/+$/, "");
        if (!normalizedOrigin || env.CORS_ORIGINS.includes(normalizedOrigin)) {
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

  // Strict brute-force protection on staff sign-in
  const authSignInLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 10,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many sign-in attempts. Please try again later." },
  });

  app.use("/api/auth/sign-in", authSignInLimiter);

  // Mount BetterAuth BEFORE express.json() so it can read the raw request body
  app.all("/api/auth/*", toNodeHandler(auth));

  // Cap JSON body size for all remaining API routes
  app.use(express.json({ limit: "32kb" }));

  // Routes
  app.use(healthRouter);
  app.use(
    "/api/mod",
    createModRouter({
      requireStaff,
      getLiveStats: getLiveMatchStats,
      onBanDevice: (deviceId, reason, expiresAt) => {
        options.onBanDevice?.(deviceId, reason, expiresAt);
      },
      onUnbanDevice: (deviceId) => {
        options.onUnbanDevice?.(deviceId);
      },
      refreshFilters: refreshFilterRules,
    })
  );
  app.use(
    "/api/admin",
    createAdminRouter({
      requireAdmin,
    })
  );

  // Generic 404 handler (do not leak route structure)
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

  return app;
}
