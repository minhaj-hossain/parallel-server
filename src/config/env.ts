import dotenv from "dotenv";
import { z } from "zod";

// Load .env.local first (written by `neon init`), then fall back to .env
dotenv.config({ path: ".env.local" });
dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim().replace(/\/+$/, ""))
        .filter(Boolean)
    )
    .superRefine((origins, ctx) => {
      if (origins.length === 0) {
        ctx.addIssue({
          code: "custom",
          message: "CORS_ORIGINS must contain at least one origin",
        });
        return;
      }
      for (const origin of origins) {
        if (origin === "*") {
          ctx.addIssue({
            code: "custom",
            message: "CORS_ORIGINS must not contain wildcard '*' when credentials are enabled",
          });
          continue;
        }
        try {
          const parsed = new URL(origin);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            ctx.addIssue({
              code: "custom",
              message: `Invalid CORS origin protocol: ${origin}`,
            });
          }
        } catch {
          ctx.addIssue({
            code: "custom",
            message: `Invalid CORS origin URL: ${origin}`,
          });
        }
      }
    }),
  DATABASE_URL: z.string().min(1).optional(),
  DATABASE_URL_UNPOOLED: z.string().min(1).optional(),
  BETTER_AUTH_SECRET: z.string().min(16).optional(),
  BETTER_AUTH_URL: z.string().url().default("http://localhost:4000"),
  HASH_SALT: z.string().min(16).optional(),
  MAX_CONNECTIONS_PER_IP: z.coerce.number().int().min(1).max(1000).default(30),
  SESSION_INIT_MAX_PER_MIN: z.coerce.number().int().min(1).max(2000).default(60),
  PRESENCE_BROADCAST_INTERVAL_MS: z.coerce.number().int().min(500).max(60_000).default(3_000),
}).superRefine((data, ctx) => {
  if (data.NODE_ENV !== "production") return;

  if (!data.DATABASE_URL) {
    ctx.addIssue({
      code: "custom",
      path: ["DATABASE_URL"],
      message: "DATABASE_URL is required in production",
    });
  }
  if (!data.BETTER_AUTH_SECRET) {
    ctx.addIssue({
      code: "custom",
      path: ["BETTER_AUTH_SECRET"],
      message: "BETTER_AUTH_SECRET is required in production",
    });
  }
  if (!data.HASH_SALT) {
    ctx.addIssue({
      code: "custom",
      path: ["HASH_SALT"],
      message: "HASH_SALT is required in production",
    });
  }
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment configuration:", z.flattenError(parsed.error).fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  isProduction: parsed.data.NODE_ENV === "production",
} as const;
