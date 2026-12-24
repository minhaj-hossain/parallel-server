import { FilterAction, FilterType, ReportStatus } from "@prisma/client";
import { Router, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { prisma } from "../db";
import type { StaffRequest } from "../middleware/rbac";
import { logAuditEvent, type AuditEventInput } from "../moderation/audit";
import { compileFilterRule } from "../moderation/filters";

const reportListQuerySchema = z.object({
  status: z.enum(["OPEN", "RESOLVED", "DISMISSED"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const resolveReportSchema = z.object({
  status: z.enum(["RESOLVED", "DISMISSED"]),
  banDevice: z.boolean().optional().default(false),
  banReason: z.string().trim().min(1).max(300).optional(),
  banDurationHours: z.number().int().min(1).max(24 * 365).nullable().optional(),
});

const createBanSchema = z.object({
  deviceId: z.string().min(1).max(128),
  reason: z.string().trim().min(1).max(300),
  durationHours: z.number().int().min(1).max(24 * 365).nullable().optional(),
});

const createFilterSchema = z.object({
  type: z.enum(["WORD", "REGEX", "LINK"]),
  pattern: z.string().trim().min(1).max(200),
  action: z.enum(["MASK", "BLOCK"]).default("MASK"),
  enabled: z.boolean().optional().default(true),
});

const updateFilterSchema = z.object({
  pattern: z.string().trim().min(1).max(200).optional(),
  action: z.enum(["MASK", "BLOCK"]).optional(),
  enabled: z.boolean().optional(),
});

export interface ModStatsDb {
  openReports: number;
  activeBans: number;
  enabledFilters: number;
  totalFriendships: number;
}

export interface DailyMetricPoint {
  date: string;
  label: string;
  devices: number;
  reports: number;
}

export interface ModAnalytics {
  trend: DailyMetricPoint[];
  reportStatus: {
    open: number;
    resolved: number;
    dismissed: number;
  };
  recentReports: Array<{
    id: string;
    reason: string;
    status: ReportStatus;
    reportedId: string;
    createdAt: Date;
  }>;
}

export interface ModReportRecord {
  id: string;
  reporterId: string;
  reportedId: string;
  reason: string;
  snapshotJson: unknown;
  status: ReportStatus;
  reviewedById: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
}

export interface BannedDeviceRecord {
  id: string;
  isBanned: boolean;
  banReason: string | null;
  banExpiresAt: Date | null;
  lastSeenAt: Date;
  createdAt: Date;
}

export interface FilterRuleRecord {
  id: string;
  type: FilterType;
  pattern: string;
  action: FilterAction;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ModStore {
  getStatsCounts(): Promise<ModStatsDb>;
  getAnalytics?(): Promise<ModAnalytics>;
  listReports(filter: { status?: ReportStatus; limit: number }): Promise<ModReportRecord[]>;
  findReportById(id: string): Promise<ModReportRecord | null>;
  updateReport(
    id: string,
    data: { status: ReportStatus; reviewedById: string; resolvedAt: Date }
  ): Promise<ModReportRecord>;
  listActiveBans(): Promise<BannedDeviceRecord[]>;
  findDeviceById(
    deviceId: string
  ): Promise<{ id: string; isBanned?: boolean; banReason?: string | null } | null>;
  banDevice(
    deviceId: string,
    data: { banReason: string; banExpiresAt: Date | null }
  ): Promise<BannedDeviceRecord>;
  unbanDevice(deviceId: string): Promise<BannedDeviceRecord>;
  listFilters(): Promise<FilterRuleRecord[]>;
  findFilterById(id: string): Promise<FilterRuleRecord | null>;
  createFilter(data: {
    type: FilterType;
    pattern: string;
    action: FilterAction;
    enabled: boolean;
  }): Promise<FilterRuleRecord>;
  updateFilter(
    id: string,
    data: { pattern?: string; action?: FilterAction; enabled?: boolean }
  ): Promise<FilterRuleRecord>;
  deleteFilter(id: string): Promise<void>;
}

export const defaultPrismaModStore: ModStore = {
  async getStatsCounts() {
    const now = new Date();
    const [openReports, activeBans, enabledFilters, totalFriendships] = await Promise.all([
      prisma.report.count({ where: { status: ReportStatus.OPEN } }),
      prisma.anonymousDevice.count({
        where: {
          isBanned: true,
          OR: [{ banExpiresAt: null }, { banExpiresAt: { gt: now } }],
        },
      }),
      prisma.filterRule.count({ where: { enabled: true } }),
      prisma.friendship.count(),
    ]);
    return { openReports, activeBans, enabledFilters, totalFriendships };
  },
  async getAnalytics() {
    const days = 7;
    const now = new Date();
    const startOfToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const since = new Date(startOfToday.getTime() - (days - 1) * 86_400_000);

    const [reports, devices, statusGroups, recentReports] = await Promise.all([
      prisma.report.findMany({
        where: { createdAt: { gte: since } },
        select: { createdAt: true },
      }),
      prisma.anonymousDevice.findMany({
        where: { createdAt: { gte: since } },
        select: { createdAt: true },
      }),
      prisma.report.groupBy({
        by: ["status"],
        _count: { _all: true },
      }),
      prisma.report.findMany({
        orderBy: { createdAt: "desc" },
        take: 6,
        select: {
          id: true,
          reason: true,
          status: true,
          reportedId: true,
          createdAt: true,
        },
      }),
    ]);

    const buckets = new Map<string, DailyMetricPoint>();
    for (let i = 0; i < days; i += 1) {
      const d = new Date(since.getTime() + i * 86_400_000);
      const dateKey = d.toISOString().slice(0, 10);
      const label = d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
      buckets.set(dateKey, { date: dateKey, label, devices: 0, reports: 0 });
    }

    for (const row of devices) {
      const key = row.createdAt.toISOString().slice(0, 10);
      const bucket = buckets.get(key);
      if (bucket) bucket.devices += 1;
    }

    for (const row of reports) {
      const key = row.createdAt.toISOString().slice(0, 10);
      const bucket = buckets.get(key);
      if (bucket) bucket.reports += 1;
    }

    const reportStatus = { open: 0, resolved: 0, dismissed: 0 };
    for (const group of statusGroups) {
      if (group.status === ReportStatus.OPEN) reportStatus.open = group._count._all;
      if (group.status === ReportStatus.RESOLVED) reportStatus.resolved = group._count._all;
      if (group.status === ReportStatus.DISMISSED) reportStatus.dismissed = group._count._all;
    }

    return {
      trend: Array.from(buckets.values()),
      reportStatus,
      recentReports,
    };
  },
  listReports({ status, limit }) {
    return prisma.report.findMany({
      where: status ? { status } : undefined,
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  },
  findReportById(id) {
    return prisma.report.findUnique({ where: { id } });
  },
  updateReport(id, data) {
    return prisma.report.update({ where: { id }, data });
  },
  listActiveBans() {
    // Explicit select: NEVER return secretHash or lastIpHash to staff UI
    const now = new Date();
    return prisma.anonymousDevice.findMany({
      where: {
        isBanned: true,
        OR: [{ banExpiresAt: null }, { banExpiresAt: { gt: now } }],
      },
      orderBy: { lastSeenAt: "desc" },
      select: {
        id: true,
        isBanned: true,
        banReason: true,
        banExpiresAt: true,
        lastSeenAt: true,
        createdAt: true,
      },
    });
  },
  findDeviceById(deviceId) {
    return prisma.anonymousDevice.findUnique({
      where: { id: deviceId },
      select: { id: true, isBanned: true, banReason: true },
    });
  },
  banDevice(deviceId, data) {
    return prisma.anonymousDevice.update({
      where: { id: deviceId },
      data: {
        isBanned: true,
        banReason: data.banReason,
        banExpiresAt: data.banExpiresAt,
      },
      select: {
        id: true,
        isBanned: true,
        banReason: true,
        banExpiresAt: true,
        lastSeenAt: true,
        createdAt: true,
      },
    });
  },
  unbanDevice(deviceId) {
    return prisma.anonymousDevice.update({
      where: { id: deviceId },
      data: {
        isBanned: false,
        banReason: null,
        banExpiresAt: null,
      },
      select: {
        id: true,
        isBanned: true,
        banReason: true,
        banExpiresAt: true,
        lastSeenAt: true,
        createdAt: true,
      },
    });
  },
  listFilters() {
    return prisma.filterRule.findMany({ orderBy: { createdAt: "desc" } });
  },
  findFilterById(id) {
    return prisma.filterRule.findUnique({ where: { id } });
  },
  createFilter(data) {
    return prisma.filterRule.create({ data });
  },
  updateFilter(id, data) {
    return prisma.filterRule.update({ where: { id }, data });
  },
  async deleteFilter(id) {
    await prisma.filterRule.delete({ where: { id } });
  },
};

export interface ModRouterDeps {
  requireStaff: RequestHandler;
  store?: ModStore;
  getLiveStats: () => { onlineCount: number; queueSize: number; activeRooms: number };
  onBanDevice: (deviceId: string, reason: string, expiresAt: Date | null) => void;
  onUnbanDevice?: (deviceId: string) => void;
  refreshFilters: () => Promise<void>;
  audit?: (event: AuditEventInput) => Promise<unknown>;
}

function computeExpiry(durationHours?: number | null): Date | null {
  if (typeof durationHours !== "number" || durationHours <= 0) return null;
  return new Date(Date.now() + durationHours * 3_600_000);
}

function handleZodError(res: Response, message = "Invalid request payload") {
  res.status(400).json({ error: message });
}

export function createModRouter(deps: ModRouterDeps) {
  const router = Router();
  const store = deps.store ?? defaultPrismaModStore;
  const audit = deps.audit ?? logAuditEvent;

  // Every route under /api/mod requires active ADMIN or MODERATOR session (else 404)
  router.use(deps.requireStaff);

  router.get("/stats", async (_req: StaffRequest, res: Response, next) => {
    try {
      const [dbCounts, analytics] = await Promise.all([
        store.getStatsCounts(),
        store.getAnalytics ? store.getAnalytics() : Promise.resolve(null),
      ]);
      res.json({
        live: deps.getLiveStats(),
        ...dbCounts,
        ...(analytics ? { analytics } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/reports", async (req: StaffRequest, res: Response, next) => {
    try {
      const parsed = reportListQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        handleZodError(res, "Invalid report query parameters.");
        return;
      }
      const reports = await store.listReports({
        status: parsed.data.status as ReportStatus | undefined,
        limit: parsed.data.limit,
      });
      res.json({ reports });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/reports/:id", async (req: StaffRequest, res: Response, next) => {
    try {
      const staff = req.staff!;
      const id = String(req.params.id ?? "").trim();
      if (!id) {
        handleZodError(res, "Invalid report ID.");
        return;
      }

      const parsed = resolveReportSchema.safeParse(req.body);
      if (!parsed.success) {
        handleZodError(res);
        return;
      }

      const existing = await store.findReportById(id);
      if (!existing) {
        res.status(404).json({ error: "Report not found" });
        return;
      }

      const updated = await store.updateReport(id, {
        status: parsed.data.status as ReportStatus,
        reviewedById: staff.id,
        resolvedAt: new Date(),
      });

      let banned = false;
      if (parsed.data.banDevice) {
        const reason = parsed.data.banReason ?? `Banned from report: ${existing.reason}`;
        const expiresAt = computeExpiry(parsed.data.banDurationHours);
        const device = await store.findDeviceById(existing.reportedId);
        if (device) {
          await store.banDevice(existing.reportedId, {
            banReason: reason,
            banExpiresAt: expiresAt,
          });
          deps.onBanDevice(existing.reportedId, reason, expiresAt);
          banned = true;

          await audit({
            actorId: staff.id,
            actorRole: staff.role,
            action: "device.ban",
            targetType: "AnonymousDevice",
            targetId: existing.reportedId,
            meta: {
              fromReportId: id,
              reason,
              expiresAt: expiresAt ? expiresAt.toISOString() : null,
            },
          });
        }
      }

      await audit({
        actorId: staff.id,
        actorRole: staff.role,
        action: parsed.data.status === "RESOLVED" ? "report.resolve" : "report.dismiss",
        targetType: "Report",
        targetId: id,
        meta: { bannedDevice: banned },
      });

      res.json({ report: updated, bannedDevice: banned });
    } catch (err) {
      next(err);
    }
  });

  router.get("/bans", async (_req: StaffRequest, res: Response, next) => {
    try {
      const bans = await store.listActiveBans();
      res.json({ bans });
    } catch (err) {
      next(err);
    }
  });

  router.post("/bans", async (req: StaffRequest, res: Response, next) => {
    try {
      const staff = req.staff!;
      const parsed = createBanSchema.safeParse(req.body);
      if (!parsed.success) {
        handleZodError(res);
        return;
      }

      const device = await store.findDeviceById(parsed.data.deviceId);
      if (!device) {
        res.status(404).json({ error: "Device not found" });
        return;
      }

      const expiresAt = computeExpiry(parsed.data.durationHours);
      const ban = await store.banDevice(parsed.data.deviceId, {
        banReason: parsed.data.reason,
        banExpiresAt: expiresAt,
      });

      deps.onBanDevice(parsed.data.deviceId, parsed.data.reason, expiresAt);

      await audit({
        actorId: staff.id,
        actorRole: staff.role,
        action: "device.ban",
        targetType: "AnonymousDevice",
        targetId: parsed.data.deviceId,
        meta: {
          reason: parsed.data.reason,
          expiresAt: expiresAt ? expiresAt.toISOString() : null,
        },
      });

      res.status(201).json({ ban });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/bans/:deviceId", async (req: StaffRequest, res: Response, next) => {
    try {
      const staff = req.staff!;
      const deviceId = String(req.params.deviceId ?? "").trim();
      if (!deviceId) {
        handleZodError(res, "Invalid device ID.");
        return;
      }

      const device = await store.findDeviceById(deviceId);
      if (!device) {
        res.status(404).json({ error: "Device not found" });
        return;
      }

      const unbanned = await store.unbanDevice(deviceId);
      // Immediately clear cached ban state so the unbanned device can reconnect right away
      deps.onUnbanDevice?.(deviceId);

      await audit({
        actorId: staff.id,
        actorRole: staff.role,
        action: "device.unban",
        targetType: "AnonymousDevice",
        targetId: deviceId,
        meta: {
          wasBanned: device.isBanned ?? null,
          previousBanReason: device.banReason ?? null,
        },
      });

      res.json({ device: unbanned });
    } catch (err) {
      next(err);
    }
  });

  router.get("/filters", async (_req: StaffRequest, res: Response, next) => {
    try {
      const filters = await store.listFilters();
      res.json({ filters });
    } catch (err) {
      next(err);
    }
  });

  router.post("/filters", async (req: StaffRequest, res: Response, next) => {
    try {
      const staff = req.staff!;
      const parsed = createFilterSchema.safeParse(req.body);
      if (!parsed.success) {
        handleZodError(res);
        return;
      }

      // Reject invalid or ReDoS-prone patterns before writing to PostgreSQL
      const compiled = compileFilterRule({
        type: parsed.data.type as FilterType,
        pattern: parsed.data.pattern,
        action: parsed.data.action as FilterAction,
        enabled: true,
      });
      if (!compiled) {
        res.status(400).json({ error: "Invalid or unsafe filter pattern." });
        return;
      }

      const filter = await store.createFilter({
        type: parsed.data.type as FilterType,
        pattern: parsed.data.pattern,
        action: parsed.data.action as FilterAction,
        enabled: parsed.data.enabled,
      });

      await deps.refreshFilters();

      await audit({
        actorId: staff.id,
        actorRole: staff.role,
        action: "filter.create",
        targetType: "FilterRule",
        targetId: filter.id,
        meta: {
          type: filter.type,
          action: filter.action,
          enabled: filter.enabled,
        },
      });

      res.status(201).json({ filter });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/filters/:id", async (req: StaffRequest, res: Response, next) => {
    try {
      const staff = req.staff!;
      const id = String(req.params.id ?? "").trim();
      const parsed = updateFilterSchema.safeParse(req.body);
      if (!id || !parsed.success) {
        handleZodError(res);
        return;
      }

      const existing = await store.findFilterById(id);
      if (!existing) {
        res.status(404).json({ error: "Filter rule not found" });
        return;
      }

      const nextPattern = parsed.data.pattern ?? existing.pattern;
      const nextAction = (parsed.data.action ?? existing.action) as FilterAction;
      const compiled = compileFilterRule({
        type: existing.type,
        pattern: nextPattern,
        action: nextAction,
        enabled: true,
      });
      if (!compiled) {
        res.status(400).json({ error: "Invalid or unsafe filter pattern." });
        return;
      }

      const filter = await store.updateFilter(id, {
        ...(parsed.data.pattern !== undefined ? { pattern: parsed.data.pattern } : {}),
        ...(parsed.data.action !== undefined ? { action: nextAction } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      });

      await deps.refreshFilters();

      await audit({
        actorId: staff.id,
        actorRole: staff.role,
        action: "filter.update",
        targetType: "FilterRule",
        targetId: filter.id,
        meta: {
          enabled: filter.enabled,
          action: filter.action,
        },
      });

      res.json({ filter });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/filters/:id", async (req: StaffRequest, res: Response, next) => {
    try {
      const staff = req.staff!;
      const id = String(req.params.id ?? "").trim();
      if (!id) {
        handleZodError(res, "Invalid filter ID.");
        return;
      }

      const existing = await store.findFilterById(id);
      if (!existing) {
        res.status(404).json({ error: "Filter rule not found" });
        return;
      }

      await store.deleteFilter(id);
      await deps.refreshFilters();

      await audit({
        actorId: staff.id,
        actorRole: staff.role,
        action: "filter.delete",
        targetType: "FilterRule",
        targetId: id,
      });

      res.json({ deleted: true, id });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
