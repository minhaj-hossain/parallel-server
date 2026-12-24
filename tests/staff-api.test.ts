import http from "node:http";
import type { AddressInfo } from "node:net";
import { FilterAction, FilterType, ReportStatus, StaffRole } from "@prisma/client";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRbacMiddleware } from "../src/middleware/rbac";
import type { AuditEventInput } from "../src/moderation/audit";
import {
  createAdminRouter,
  type AdminStore,
  type SafeStaffRecord,
} from "../src/routes/admin";
import {
  createModRouter,
  type BannedDeviceRecord,
  type FilterRuleRecord,
  type ModReportRecord,
  type ModStore,
} from "../src/routes/mod";

function createTestHarness() {
  const now = new Date("2026-12-23T12:00:00Z");
  const auditLogs: AuditEventInput[] = [];
  const disconnected: Array<{ deviceId: string; reason: string; expiresAt: Date | null }> = [];
  const unbannedIds: string[] = [];
  const revokedSessionsFor: string[] = [];
  let filterRefreshCount = 0;

  const staffUsers = new Map<string, SafeStaffRecord>([
    [
      "admin-1",
      {
        id: "admin-1",
        name: "Primary Admin",
        email: "admin@whispr.test",
        role: StaffRole.ADMIN,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      },
    ],
    [
      "mod-1",
      {
        id: "mod-1",
        name: "Mod One",
        email: "mod@whispr.test",
        role: StaffRole.MODERATOR,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      },
    ],
  ]);

  const devices = new Map<string, BannedDeviceRecord>([
    [
      "dev-bad",
      {
        id: "dev-bad",
        isBanned: false,
        banReason: null,
        banExpiresAt: null,
        lastSeenAt: now,
        createdAt: now,
      },
    ],
  ]);

  const reports = new Map<string, ModReportRecord>([
    [
      "rep-1",
      {
        id: "rep-1",
        reporterId: "dev-good",
        reportedId: "dev-bad",
        reason: "Spam links",
        snapshotJson: [{ sender: "stranger", text: "visit bad.xyz", sentAt: now.toISOString() }],
        status: ReportStatus.OPEN,
        reviewedById: null,
        resolvedAt: null,
        createdAt: now,
      },
    ],
  ]);

  const filters = new Map<string, FilterRuleRecord>();

  const modStore: ModStore = {
    async getStatsCounts() {
      return {
        openReports: Array.from(reports.values()).filter((r) => r.status === ReportStatus.OPEN).length,
        activeBans: Array.from(devices.values()).filter((d) => d.isBanned).length,
        enabledFilters: Array.from(filters.values()).filter((f) => f.enabled).length,
        disabledFilters: Array.from(filters.values()).filter((f) => !f.enabled).length,
        totalFriendships: 3,
      };
    },
    async getAnalytics() {
      const allReports = Array.from(reports.values()).sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
      );
      return {
        trend: [],
        reportStatus: {
          open: allReports.filter((r) => r.status === ReportStatus.OPEN).length,
          resolved: allReports.filter((r) => r.status === ReportStatus.RESOLVED).length,
          dismissed: allReports.filter((r) => r.status === ReportStatus.DISMISSED).length,
        },
        recentReports: allReports.slice(0, 6).map((r) => ({
          id: r.id,
          reason: r.reason,
          status: r.status,
          reportedId: r.reportedId,
          createdAt: r.createdAt,
        })),
        recentOpenReports: allReports
          .filter((r) => r.status === ReportStatus.OPEN)
          .slice(0, 10)
          .map((r) => ({
            id: r.id,
            reason: r.reason,
            status: r.status,
            reportedId: r.reportedId,
            createdAt: r.createdAt,
          })),
      };
    },
    async listReports({ status, q, limit, offset = 0 }) {
      const query = q?.trim().toLowerCase();
      const filtered = Array.from(reports.values()).filter((r) => {
        if (status && r.status !== status) return false;
        if (
          query &&
          !r.reason.toLowerCase().includes(query) &&
          !r.reportedId.toLowerCase().includes(query) &&
          !r.reporterId.toLowerCase().includes(query)
        ) {
          return false;
        }
        return true;
      });
      const slice = filtered.slice(offset, offset + limit);
      return {
        reports: slice,
        total: filtered.length,
        hasMore: offset + slice.length < filtered.length,
      };
    },
    async findReportById(id) {
      return reports.get(id) ?? null;
    },
    async updateReport(id, data) {
      const existing = reports.get(id)!;
      const updated = { ...existing, ...data };
      reports.set(id, updated);
      return updated;
    },
    async listActiveBans() {
      return Array.from(devices.values()).filter((d) => d.isBanned);
    },
    async findDeviceById(deviceId) {
      const d = devices.get(deviceId);
      return d ? { id: d.id, isBanned: d.isBanned, banReason: d.banReason } : null;
    },
    async banDevice(deviceId, data) {
      const existing = devices.get(deviceId)!;
      const updated: BannedDeviceRecord = {
        ...existing,
        isBanned: true,
        banReason: data.banReason,
        banExpiresAt: data.banExpiresAt,
      };
      devices.set(deviceId, updated);
      return updated;
    },
    async unbanDevice(deviceId) {
      const existing = devices.get(deviceId)!;
      const updated: BannedDeviceRecord = {
        ...existing,
        isBanned: false,
        banReason: null,
        banExpiresAt: null,
      };
      devices.set(deviceId, updated);
      return updated;
    },
    async listFilters() {
      return Array.from(filters.values());
    },
    async findFilterById(id) {
      return filters.get(id) ?? null;
    },
    async createFilter(data) {
      const id = `flt-${filters.size + 1}`;
      const record: FilterRuleRecord = { id, ...data, createdAt: now, updatedAt: now };
      filters.set(id, record);
      return record;
    },
    async updateFilter(id, data) {
      const existing = filters.get(id)!;
      const updated = { ...existing, ...data, updatedAt: now };
      filters.set(id, updated);
      return updated;
    },
    async deleteFilter(id) {
      filters.delete(id);
    },
  };

  const adminStore: AdminStore = {
    async listStaff() {
      return Array.from(staffUsers.values());
    },
    async findStaffByEmail(email) {
      const match = Array.from(staffUsers.values()).find((u) => u.email === email);
      return match ? { id: match.id } : null;
    },
    async findStaffById(id) {
      return staffUsers.get(id) ?? null;
    },
    async createStaff(input) {
      const id = `staff-${staffUsers.size + 1}`;
      const created: SafeStaffRecord = {
        id,
        name: input.name,
        email: input.email,
        role: input.role,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      };
      staffUsers.set(id, created);
      return created;
    },
    async updateStaff(id, data) {
      const existing = staffUsers.get(id)!;
      const updated = { ...existing, ...data, updatedAt: now };
      staffUsers.set(id, updated);
      return updated;
    },
    async revokeStaffSessions(userId) {
      revokedSessionsFor.push(userId);
    },
    async listAuditLogs({ action, q, limit, offset = 0 }) {
      const query = q?.trim().toLowerCase();
      const mapped = auditLogs.map((e, idx) => {
        const actor = staffUsers.get(e.actorId);
        return {
          id: `aud-${idx + 1}`,
          actorId: e.actorId,
          actorRole: e.actorRole,
          action: e.action,
          targetType: e.targetType,
          targetId: e.targetId ?? null,
          metaJson: e.meta ?? null,
          createdAt: now,
          actor: {
            name: actor?.name ?? "Unknown",
            email: actor?.email ?? "unknown@whispr.test",
            role: e.actorRole,
          },
        };
      });
      const filtered = mapped.filter((entry) => {
        if (action && entry.action !== action) return false;
        if (
          query &&
          !entry.action.toLowerCase().includes(query) &&
          !entry.actor.name.toLowerCase().includes(query) &&
          !entry.actor.email.toLowerCase().includes(query) &&
          !(entry.targetId ?? "").toLowerCase().includes(query)
        ) {
          return false;
        }
        return true;
      });
      const slice = filtered.slice(offset, offset + limit);
      return {
        logs: slice,
        total: filtered.length,
        hasMore: offset + slice.length < filtered.length,
      };
    },
  };

  const { requireStaff, requireAdmin } = createRbacMiddleware(async (req) => {
    const token = req.headers["x-test-user"];
    if (typeof token !== "string") return null;
    const user = staffUsers.get(token);
    if (!user) return null;
    return { user };
  });

  const app = express();
  app.use(express.json());
  app.use(
    "/api/mod",
    createModRouter({
      requireStaff,
      store: modStore,
      getLiveStats: () => ({ onlineCount: 12, queueSize: 2, activeRooms: 5 }),
      onBanDevice: (deviceId, reason, expiresAt) => {
        disconnected.push({ deviceId, reason, expiresAt });
      },
      onUnbanDevice: (deviceId) => {
        unbannedIds.push(deviceId);
      },
      refreshFilters: async () => {
        filterRefreshCount += 1;
      },
      audit: async (event) => {
        auditLogs.push(event);
      },
    })
  );
  app.use(
    "/api/admin",
    createAdminRouter({
      requireAdmin,
      store: adminStore,
      hashFn: async (pw) => `hashed:${pw}`,
      audit: async (event) => {
        auditLogs.push(event);
      },
    })
  );

  return {
    app,
    auditLogs,
    disconnected,
    unbannedIds,
    revokedSessionsFor,
    getFilterRefreshCount: () => filterRefreshCount,
  };
}

describe("Staff REST APIs (/api/mod & /api/admin)", () => {
  let server: http.Server;
  let baseUrl: string;
  let harness: ReturnType<typeof createTestHarness>;

  beforeEach(async () => {
    harness = createTestHarness();
    server = http.createServer(harness.app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://localhost:${port}`;
  });

  afterEach(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function api(path: string, init: RequestInit = {}, asUser?: string) {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(asUser ? { "x-test-user": asUser } : {}),
        ...(init.headers ?? {}),
      },
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  it("returns 404 to unauthenticated callers on both /api/mod and /api/admin", async () => {
    expect((await api("/api/mod/stats")).status).toBe(404);
    expect((await api("/api/admin/staff")).status).toBe(404);
    expect((await api("/api/admin/audit-logs")).status).toBe(404);
  });

  it("returns 403 when MODERATOR accesses /api/admin endpoints", async () => {
    expect((await api("/api/admin/staff", {}, "mod-1")).status).toBe(403);
    expect((await api("/api/admin/audit-logs", {}, "mod-1")).status).toBe(403);
  });

  it("allows MODERATOR to read stats, resolve reports with instant ban disconnect, and manage safe filters", async () => {
    const stats = await api("/api/mod/stats", {}, "mod-1");
    expect(stats.status).toBe(200);
    expect(stats.body.live).toEqual({ onlineCount: 12, queueSize: 2, activeRooms: 5 });
    expect(stats.body.openReports).toBe(1);

    // Resolve report + ban device
    const resolved = await api(
      "/api/mod/reports/rep-1",
      {
        method: "PATCH",
        body: JSON.stringify({
          status: "RESOLVED",
          banDevice: true,
          banReason: "Repeated phishing",
          banDurationHours: 24,
        }),
      },
      "mod-1"
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body.bannedDevice).toBe(true);
    expect(harness.disconnected.length).toBe(1);
    expect(harness.disconnected[0]?.deviceId).toBe("dev-bad");
    expect(harness.auditLogs.map((a) => a.action)).toEqual(["device.ban", "report.resolve"]);

    // Unbanning a device invokes onUnbanDevice immediately (cache invalidation)
    const unbanRes = await api("/api/mod/bans/dev-bad", { method: "DELETE" }, "mod-1");
    expect(unbanRes.status).toBe(200);
    expect(harness.unbannedIds).toEqual(["dev-bad"]);
    expect(harness.auditLogs.some((a) => a.action === "device.unban")).toBe(true);

    // Unbanning again when not banned returns 409 Conflict
    const secondUnban = await api("/api/mod/bans/dev-bad", { method: "DELETE" }, "mod-1");
    expect(secondUnban.status).toBe(409);

    // Double-resolving an already-resolved report returns 409 Conflict
    const doubleResolve = await api(
      "/api/mod/reports/rep-1",
      {
        method: "PATCH",
        body: JSON.stringify({ status: "DISMISSED", banDevice: false }),
      },
      "mod-1"
    );
    expect(doubleResolve.status).toBe(409);

    // Manual ban trims deviceId whitespace
    const trimmedBan = await api(
      "/api/mod/bans",
      {
        method: "POST",
        body: JSON.stringify({ deviceId: "  dev-bad  ", reason: "Abuse", durationHours: 12 }),
      },
      "mod-1"
    );
    expect(trimmedBan.status).toBe(201);
    expect(harness.disconnected.at(-1)?.deviceId).toBe("dev-bad");

    // Server-side search and pagination on reports
    const filteredReports = await api("/api/mod/reports?q=spam&limit=10&offset=0", {}, "mod-1");
    expect(filteredReports.status).toBe(200);
    expect(filteredReports.body.total).toBe(1);
    expect(filteredReports.body.hasMore).toBe(false);

    const emptySearch = await api("/api/mod/reports?q=nonexistent", {}, "mod-1");
    expect(emptySearch.status).toBe(200);
    expect(emptySearch.body.total).toBe(0);

    // recentOpenReports excludes closed reports
    const afterStats = await api("/api/mod/stats", {}, "mod-1");
    const analytics = afterStats.body.analytics as { recentOpenReports: unknown[] };
    expect(analytics.recentOpenReports).toHaveLength(0);

    // Reject unsafe ReDoS regex
    const badFilter = await api(
      "/api/mod/filters",
      {
        method: "POST",
        body: JSON.stringify({
          type: FilterType.REGEX,
          pattern: "(a+)+$",
          action: FilterAction.BLOCK,
        }),
      },
      "mod-1"
    );
    expect(badFilter.status).toBe(400);

    // Create valid filter -> refreshes cache + logs audit
    const goodFilter = await api(
      "/api/mod/filters",
      {
        method: "POST",
        body: JSON.stringify({
          type: FilterType.WORD,
          pattern: "scamlink",
          action: FilterAction.BLOCK,
        }),
      },
      "mod-1"
    );
    expect(goodFilter.status).toBe(201);
    expect(harness.getFilterRefreshCount()).toBe(1);
    expect(harness.auditLogs.some((a) => a.action === "filter.create")).toBe(true);
  });

  it("allows ADMIN to manage staff roles, blocks self-lockout, revokes sessions on deactivate, and reads audit logs", async () => {
    const created = await api(
      "/api/admin/staff",
      {
        method: "POST",
        body: JSON.stringify({
          name: "New Mod",
          email: "newmod@whispr.test",
          password: "StrongPassword123!",
          role: "MODERATOR",
        }),
      },
      "admin-1"
    );
    expect(created.status).toBe(201);
    const createdId = (created.body.staff as SafeStaffRecord).id;
    expect(created.body.staff).not.toHaveProperty("password");

    // Self-deactivation and self-demotion are blocked
    expect(
      (
        await api(
          "/api/admin/staff/admin-1",
          { method: "PATCH", body: JSON.stringify({ isActive: false }) },
          "admin-1"
        )
      ).status
    ).toBe(400);
    expect(
      (
        await api(
          "/api/admin/staff/admin-1",
          { method: "PATCH", body: JSON.stringify({ role: "MODERATOR" }) },
          "admin-1"
        )
      ).status
    ).toBe(400);

    // Deactivating another staff member revokes their sessions
    const deactivated = await api(
      `/api/admin/staff/${createdId}`,
      { method: "PATCH", body: JSON.stringify({ isActive: false }) },
      "admin-1"
    );
    expect(deactivated.status).toBe(200);
    expect(harness.revokedSessionsFor).toEqual([createdId]);

    // Audit log records staff actions without secrets
    const logsRes = await api("/api/admin/audit-logs", {}, "admin-1");
    expect(logsRes.status).toBe(200);
    expect((logsRes.body.logs as unknown[]).length).toBe(2);
    expect(JSON.stringify(logsRes.body)).not.toContain("StrongPassword123!");
  });
});
