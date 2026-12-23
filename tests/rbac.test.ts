import type { NextFunction, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { createRbacMiddleware, type StaffRequest } from "../src/middleware/rbac";

function createMockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

function callMiddleware(
  mw: (req: StaffRequest, res: Response, next: NextFunction) => unknown,
  req: StaffRequest,
  res: Response
) {
  return new Promise<boolean>((resolve) => {
    let calledNext = false;
    const next: NextFunction = () => {
      calledNext = true;
      resolve(true);
    };
    const maybePromise = mw(req, res, next);
    if (maybePromise instanceof Promise) {
      maybePromise.then(() => {
        if (!calledNext) resolve(false);
      });
    } else {
      setImmediate(() => {
        if (!calledNext) resolve(false);
      });
    }
  });
}

describe("RBAC middleware", () => {
  it("returns 404 for unauthenticated requests to staff routes", async () => {
    const { requireStaff } = createRbacMiddleware(async () => null);
    const req = {} as StaffRequest;
    const res = createMockRes();

    const passed = await callMiddleware(requireStaff, req, res);
    expect(passed).toBe(false);
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: "Not found" });
  });

  it("returns 404 when staff account is revoked (isActive: false)", async () => {
    const { requireStaff } = createRbacMiddleware(async () => ({
      user: {
        id: "u1",
        email: "mod@whispr.local",
        name: "Ex Mod",
        role: "MODERATOR",
        isActive: false,
      },
    }));
    const req = {} as StaffRequest;
    const res = createMockRes();

    const passed = await callMiddleware(requireStaff, req, res);
    expect(passed).toBe(false);
    expect(res.statusCode).toBe(404);
  });

  it("returns 404 when role is missing or unknown", async () => {
    const { requireStaff } = createRbacMiddleware(async () => ({
      user: {
        id: "u2",
        email: "weird@whispr.local",
        name: "Weird",
        role: "SUPERUSER",
        isActive: true,
      },
    }));
    const req = {} as StaffRequest;
    const res = createMockRes();

    const passed = await callMiddleware(requireStaff, req, res);
    expect(passed).toBe(false);
    expect(res.statusCode).toBe(404);
  });

  it("allows active MODERATOR through requireStaff", async () => {
    const { requireStaff } = createRbacMiddleware(async () => ({
      user: {
        id: "u3",
        email: "mod@whispr.local",
        name: "Mod",
        role: "MODERATOR",
        isActive: true,
      },
    }));
    const req = {} as StaffRequest;
    const res = createMockRes();

    const passed = await callMiddleware(requireStaff, req, res);
    expect(passed).toBe(true);
    expect(req.staff?.role).toBe("MODERATOR");
  });

  it("blocks active MODERATOR from requireAdmin with 403", async () => {
    const { requireAdmin } = createRbacMiddleware(async () => ({
      user: {
        id: "u3",
        email: "mod@whispr.local",
        name: "Mod",
        role: "MODERATOR",
        isActive: true,
      },
    }));
    const req = {} as StaffRequest;
    const res = createMockRes();

    const passed = await callMiddleware(requireAdmin, req, res);
    expect(passed).toBe(false);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: "Forbidden" });
  });

  it("allows active ADMIN through requireAdmin", async () => {
    const getSession = vi.fn(async () => ({
      user: {
        id: "u4",
        email: "admin@whispr.local",
        name: "Admin",
        role: "ADMIN",
        isActive: true,
      },
    }));
    const { requireAdmin } = createRbacMiddleware(getSession);
    const req = {} as StaffRequest;
    const res = createMockRes();

    const passed = await callMiddleware(requireAdmin, req, res);
    expect(passed).toBe(true);
    expect(req.staff?.role).toBe("ADMIN");
    expect(getSession).toHaveBeenCalledTimes(1);
  });
});
