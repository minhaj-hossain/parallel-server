import { fromNodeHeaders } from "better-auth/node";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { StaffRole } from "@prisma/client";
import { auth } from "../auth";

export interface StaffUser {
  id: string;
  email: string;
  name: string;
  role: StaffRole;
  isActive: boolean;
}

export interface StaffRequest extends Request {
  staff?: StaffUser;
}

type SessionLookup = (req: Request) => Promise<{
  user?: {
    id: string;
    email: string;
    name: string;
    role?: string | null;
    isActive?: boolean | null;
  };
} | null>;

const VALID_ROLES = new Set<string>(Object.values(StaffRole));

function parseStaffUser(session: Awaited<ReturnType<SessionLookup>>): StaffUser | null {
  const user = session?.user;
  if (!user || user.isActive !== true) return null;
  if (!user.role || !VALID_ROLES.has(user.role)) return null;

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role as StaffRole,
    isActive: true,
  };
}

/**
 * Factory pattern allows clean unit testing of RBAC rules without a live database.
 * Unauthenticated / revoked / invalid-role callers receive a generic 404 so staff
 * endpoints cannot be enumerated by anonymous visitors.
 */
export function createRbacMiddleware(getSession: SessionLookup) {
  const requireStaff: RequestHandler = async (
    req: StaffRequest,
    res: Response,
    next: NextFunction
  ) => {
    try {
      const session = await getSession(req);
      const staff = parseStaffUser(session);

      if (!staff) {
        res.status(404).json({ error: "Not found" });
        return;
      }

      req.staff = staff;
      next();
    } catch (err) {
      next(err);
    }
  };

  const requireAdmin: RequestHandler = (
    req: StaffRequest,
    res: Response,
    next: NextFunction
  ) => {
    requireStaff(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }

      if (!req.staff) return; // requireStaff already sent 404

      if (req.staff.role !== StaffRole.ADMIN) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }

      next();
    });
  };

  return { requireStaff, requireAdmin };
}

const defaultSessionLookup: SessionLookup = (req) =>
  auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
  });

export const { requireStaff, requireAdmin } = createRbacMiddleware(defaultSessionLookup);
