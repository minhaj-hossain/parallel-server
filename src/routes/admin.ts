import { StaffRole } from "@prisma/client";
import { hashPassword } from "better-auth/crypto";
import { Router, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { prisma } from "../db";
import type { StaffRequest } from "../middleware/rbac";
import { logAuditEvent, type AuditEventInput } from "../moderation/audit";

const createStaffSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().toLowerCase().email().max(160),
  password: z.string().min(10).max(128),
  role: z.enum(["ADMIN", "MODERATOR"]).default("MODERATOR"),
});

const updateStaffSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    role: z.enum(["ADMIN", "MODERATOR"]).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((val) => val.name !== undefined || val.role !== undefined || val.isActive !== undefined, {
    message: "At least one field is required",
  });

const auditQuerySchema = z.object({
  action: z.string().trim().min(1).max(80).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export interface SafeStaffRecord {
  id: string;
  name: string;
  email: string;
  role: StaffRole;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuditLogView {
  id: string;
  actorId: string;
  actorRole: StaffRole;
  action: string;
  targetType: string;
  targetId: string | null;
  metaJson: unknown;
  createdAt: Date;
  actor: {
    name: string;
    email: string;
    role: StaffRole;
  };
}

export interface AdminStore {
  listStaff(): Promise<SafeStaffRecord[]>;
  findStaffByEmail(email: string): Promise<{ id: string } | null>;
  findStaffById(id: string): Promise<SafeStaffRecord | null>;
  createStaff(input: {
    name: string;
    email: string;
    passwordHash: string;
    role: StaffRole;
  }): Promise<SafeStaffRecord>;
  updateStaff(
    id: string,
    data: { name?: string; role?: StaffRole; isActive?: boolean }
  ): Promise<SafeStaffRecord>;
  revokeStaffSessions(userId: string): Promise<void>;
  listAuditLogs(filter: { action?: string; limit: number }): Promise<AuditLogView[]>;
}

const SAFE_STAFF_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

export const defaultPrismaAdminStore: AdminStore = {
  listStaff() {
    return prisma.user.findMany({
      orderBy: { createdAt: "asc" },
      select: SAFE_STAFF_SELECT,
    });
  },
  findStaffByEmail(email) {
    return prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });
  },
  findStaffById(id) {
    return prisma.user.findUnique({
      where: { id },
      select: SAFE_STAFF_SELECT,
    });
  },
  createStaff(input) {
    return prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name: input.name,
          email: input.email,
          emailVerified: true,
          role: input.role,
          isActive: true,
        },
        select: SAFE_STAFF_SELECT,
      });

      await tx.account.create({
        data: {
          accountId: user.id,
          providerId: "credential",
          userId: user.id,
          password: input.passwordHash,
        },
      });

      return user;
    });
  },
  updateStaff(id, data) {
    return prisma.user.update({
      where: { id },
      data,
      select: SAFE_STAFF_SELECT,
    });
  },
  async revokeStaffSessions(userId) {
    await prisma.session.deleteMany({ where: { userId } });
  },
  listAuditLogs({ action, limit }) {
    return prisma.auditLog.findMany({
      where: action ? { action } : undefined,
      orderBy: { createdAt: "desc" },
      take: limit,
      include: {
        actor: {
          select: { name: true, email: true, role: true },
        },
      },
    });
  },
};

export interface AdminRouterDeps {
  requireAdmin: RequestHandler;
  store?: AdminStore;
  hashFn?: (password: string) => Promise<string>;
  audit?: (event: AuditEventInput) => Promise<unknown>;
}

export function createAdminRouter(deps: AdminRouterDeps) {
  const router = Router();
  const store = deps.store ?? defaultPrismaAdminStore;
  const hashFn = deps.hashFn ?? hashPassword;
  const audit = deps.audit ?? logAuditEvent;

  // Every route under /api/admin requires active ADMIN session (unauth -> 404, MODERATOR -> 403)
  router.use(deps.requireAdmin);

  router.get("/staff", async (_req: StaffRequest, res: Response, next) => {
    try {
      const staff = await store.listStaff();
      res.json({ staff });
    } catch (err) {
      next(err);
    }
  });

  router.post("/staff", async (req: StaffRequest, res: Response, next) => {
    try {
      const actor = req.staff!;
      const parsed = createStaffSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid staff account payload (password min 10 chars)." });
        return;
      }

      const existing = await store.findStaffByEmail(parsed.data.email);
      if (existing) {
        res.status(409).json({ error: "A staff account with that email already exists." });
        return;
      }

      const passwordHash = await hashFn(parsed.data.password);
      const created = await store.createStaff({
        name: parsed.data.name,
        email: parsed.data.email,
        passwordHash,
        role: parsed.data.role as StaffRole,
      });

      // Never log passwords or hashes in audit metadata
      await audit({
        actorId: actor.id,
        actorRole: actor.role,
        action: "staff.create",
        targetType: "User",
        targetId: created.id,
        meta: {
          email: created.email,
          role: created.role,
        },
      });

      res.status(201).json({ staff: created });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/staff/:id", async (req: StaffRequest, res: Response, next) => {
    try {
      const actor = req.staff!;
      const targetId = String(req.params.id ?? "").trim();
      const parsed = updateStaffSchema.safeParse(req.body);
      if (!targetId || !parsed.success) {
        res.status(400).json({ error: "Invalid staff update payload." });
        return;
      }

      const existing = await store.findStaffById(targetId);
      if (!existing) {
        res.status(404).json({ error: "Staff account not found" });
        return;
      }

      // Guard against accidental self-lockout
      if (targetId === actor.id) {
        if (parsed.data.isActive === false) {
          res.status(400).json({ error: "You cannot deactivate your own admin account." });
          return;
        }
        if (parsed.data.role && parsed.data.role !== StaffRole.ADMIN) {
          res.status(400).json({ error: "You cannot demote your own admin account." });
          return;
        }
      }

      const updated = await store.updateStaff(targetId, {
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.role !== undefined ? { role: parsed.data.role as StaffRole } : {}),
        ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
      });

      // Immediately kill active sessions if deactivated
      if (parsed.data.isActive === false) {
        await store.revokeStaffSessions(targetId);
      }

      await audit({
        actorId: actor.id,
        actorRole: actor.role,
        action: "staff.update",
        targetType: "User",
        targetId: updated.id,
        meta: {
          role: updated.role,
          isActive: updated.isActive,
        },
      });

      res.json({ staff: updated });
    } catch (err) {
      next(err);
    }
  });

  router.get("/audit-logs", async (req: StaffRequest, res: Response, next) => {
    try {
      const parsed = auditQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid audit log query parameters." });
        return;
      }

      const logs = await store.listAuditLogs({
        action: parsed.data.action,
        limit: parsed.data.limit,
      });
      res.json({ logs });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
