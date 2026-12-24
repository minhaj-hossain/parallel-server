import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { env } from "../config/env";
import { prisma } from "../db";

if (env.isProduction && !env.BETTER_AUTH_SECRET) {
  throw new Error("BETTER_AUTH_SECRET must be set in production");
}

// Always strip any accidental path from BETTER_AUTH_URL so BetterAuth always mounts at /api/auth
const authBaseURL = new URL(env.BETTER_AUTH_URL).origin;

export const auth = betterAuth({
  database: prismaAdapter(prisma, {
    provider: "postgresql",
  }),
  baseURL: authBaseURL,
  basePath: "/api/auth",
  secret: env.BETTER_AUTH_SECRET,
  trustedOrigins: env.CORS_ORIGINS,
  emailAndPassword: {
    enabled: true,
    // Public registration is strictly disabled — only ADMIN can create/promote staff.
    disableSignUp: true,
    minPasswordLength: 10,
    maxPasswordLength: 128,
  },
  user: {
    additionalFields: {
      role: {
        type: "string",
        required: true,
        defaultValue: "MODERATOR",
        input: false, // Clients can NEVER set or escalate their own role
      },
      isActive: {
        type: "boolean",
        required: true,
        defaultValue: true,
        input: false, // Clients can NEVER reactivate a revoked account
      },
    },
  },
  session: {
    expiresIn: 60 * 60 * 24, // 24 hours
    updateAge: 60 * 60 * 2, // Refresh expiry every 2 hours of activity
  },
  advanced: {
    useSecureCookies: env.isProduction,
    defaultCookieAttributes: {
      httpOnly: true,
      // Kept "lax" because Phase 5 staff REST calls will proxy via Next.js rewrites (first-party cookies).
      sameSite: "lax",
      secure: env.isProduction,
    },
  },
});

export type StaffSession = typeof auth.$Infer.Session;
