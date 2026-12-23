import { Prisma, type StaffRole } from "@prisma/client";
import { prisma } from "../db";

export interface AuditEventInput {
  actorId: string;
  actorRole: StaffRole;
  action: string;
  targetType: string;
  targetId?: string;
  meta?: Record<string, string | number | boolean | null>;
}

/**
 * Append-only audit trail for every ADMIN / MODERATOR action.
 * Never store passwords, secrets, tokens, or raw IP addresses in `meta`.
 */
export async function logAuditEvent(input: AuditEventInput) {
  return prisma.auditLog.create({
    data: {
      actorId: input.actorId,
      actorRole: input.actorRole,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      metaJson: input.meta ? (input.meta as Prisma.InputJsonObject) : Prisma.JsonNull,
    },
  });
}
