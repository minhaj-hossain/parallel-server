import { Prisma } from "@prisma/client";
import type { Server } from "socket.io";
import { z } from "zod";
import { prisma } from "../db";
import {
  clearReconnectTimer,
  clearRoomMessageHistory,
  getRoomSnapshotMessages,
} from "./chatHandlers";
import { clearPendingFriendRequests } from "./friendHandlers";
import type { WhisprSocket } from "./index";
import type { Matchmaker } from "./matchmaker";

const MAX_SNAPSHOT_MESSAGES = 20;

const blockSchema = z.object({
  roomId: z.string().min(1).max(128),
});

const snapshotMessageSchema = z.object({
  sender: z.enum(["me", "stranger"]),
  text: z.string().max(1000),
  sentAt: z.string().max(64),
});

const reportSchema = z.object({
  roomId: z.string().min(1).max(128),
  reason: z.string().trim().min(1).max(300),
  snapshotMessages: z.array(snapshotMessageSchema).default([]),
});

export type SnapshotMessage = z.infer<typeof snapshotMessageSchema>;

export interface SafetyStore {
  listAllBlocks(): Promise<Array<{ blockerId: string; blockedId: string }>>;
  listBlocksForDevice?(
    deviceId: string
  ): Promise<Array<{ blockerId: string; blockedId: string }>>;
  upsertBlock(blockerId: string, blockedId: string): Promise<void>;
  createReport(input: {
    reporterId: string;
    reportedId: string;
    reason: string;
    snapshot: SnapshotMessage[];
  }): Promise<{ id: string }>;
}

export const defaultPrismaSafetyStore: SafetyStore = {
  async listAllBlocks() {
    return prisma.deviceBlock.findMany({
      select: { blockerId: true, blockedId: true },
    });
  },
  async listBlocksForDevice(deviceId: string) {
    return prisma.deviceBlock.findMany({
      where: {
        OR: [{ blockerId: deviceId }, { blockedId: deviceId }],
      },
      select: { blockerId: true, blockedId: true },
    });
  },
  async upsertBlock(blockerId: string, blockedId: string) {
    await prisma.deviceBlock.upsert({
      where: {
        blockerId_blockedId: { blockerId, blockedId },
      },
      update: {},
      create: { blockerId, blockedId },
    });
  },
  async createReport(input) {
    return prisma.report.create({
      data: {
        reporterId: input.reporterId,
        reportedId: input.reportedId,
        reason: input.reason,
        snapshotJson: input.snapshot as unknown as Prisma.InputJsonValue,
        status: "OPEN",
      },
      select: { id: true },
    });
  },
};

function pairKey(deviceA: string, deviceB: string): string {
  return deviceA < deviceB ? `${deviceA}:${deviceB}` : `${deviceB}:${deviceA}`;
}

/**
 * In-memory bidirectional block lookup hydrated from PostgreSQL `device_blocks`.
 * Guarantees O(1) matchmaking checks without hitting the DB on every queue scan.
 */
export class BlockRegistry {
  private readonly blockedPairs = new Set<string>();
  private readonly byDevice = new Map<string, Set<string>>();

  private indexPair(deviceId: string, peerId: string) {
    let set = this.byDevice.get(deviceId);
    if (!set) {
      set = new Set();
      this.byDevice.set(deviceId, set);
    }
    set.add(peerId);
  }

  async loadFromDb(store: Pick<SafetyStore, "listAllBlocks">): Promise<void> {
    const rows = await store.listAllBlocks();
    this.blockedPairs.clear();
    this.byDevice.clear();
    for (const row of rows) {
      this.addPair(row.blockerId, row.blockedId);
    }
  }

  async loadForDevice(
    deviceId: string,
    store: Pick<SafetyStore, "listBlocksForDevice">
  ): Promise<void> {
    if (!store.listBlocksForDevice) return;
    const rows = await store.listBlocksForDevice(deviceId);
    for (const row of rows) {
      this.addPair(row.blockerId, row.blockedId);
    }
  }

  evictDevice(deviceId: string, isDeviceActive?: (id: string) => boolean): void {
    const peers = this.byDevice.get(deviceId);
    if (!peers) return;
    for (const peerId of Array.from(peers)) {
      if (isDeviceActive?.(peerId)) continue;
      this.blockedPairs.delete(pairKey(deviceId, peerId));
      peers.delete(peerId);
      const peerSet = this.byDevice.get(peerId);
      if (peerSet) {
        peerSet.delete(deviceId);
        if (peerSet.size === 0) this.byDevice.delete(peerId);
      }
    }
    if (peers.size === 0) {
      this.byDevice.delete(deviceId);
    }
  }

  addPair(deviceA: string, deviceB: string): void {
    this.blockedPairs.add(pairKey(deviceA, deviceB));
    this.indexPair(deviceA, deviceB);
    this.indexPair(deviceB, deviceA);
  }

  readonly isBlocked = (deviceA: string, deviceB: string): boolean => {
    return this.blockedPairs.has(pairKey(deviceA, deviceB));
  };

  get size(): number {
    return this.blockedPairs.size;
  }
}

export interface SafetyHandlerOptions {
  store: SafetyStore;
  blockRegistry: BlockRegistry;
}

/**
 * Registers `safety:block` and `safety:report` Socket.IO handlers.
 *
 * - Blocking records a DeviceBlock pair, updates the in-memory BlockRegistry,
 *   ends the room immediately (`you_left` / `stranger_left`), and prevents re-matching.
 * - Reporting caps snapshotMessages to the last 20 entries, creates an OPEN Report row,
 *   and ends the room (`reported`).
 */
export function registerSafetyHandlers(
  io: Server,
  socket: WhisprSocket,
  matchmaker: Matchmaker,
  options: SafetyHandlerOptions
) {
  const { store, blockRegistry } = options;

  socket.on("safety:block", async (rawPayload: unknown) => {
    const parsed = blockSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_BLOCK_REQUEST",
        message: "Invalid block request.",
      });
      return;
    }

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) return;

    const active = matchmaker.getRoomBySocket(socket.id);
    if (!active || active.roomId !== parsed.data.roomId) return;

    const partner = active.a.deviceId === callerDeviceId ? active.b : active.a;
    if (partner.deviceId === callerDeviceId) return;

    try {
      await store.upsertBlock(callerDeviceId, partner.deviceId);
      blockRegistry.addPair(callerDeviceId, partner.deviceId);

      const ended = matchmaker.endRoom(socket.id);
      if (!ended) return;

      clearReconnectTimer(matchmaker, ended.room.a.deviceId);
      clearReconnectTimer(matchmaker, ended.room.b.deviceId);
      clearPendingFriendRequests(matchmaker, ended.room.roomId);
      clearRoomMessageHistory(matchmaker, ended.room.roomId);

      const partnerSocket = ended.partner.socketId
        ? io.sockets.sockets.get(ended.partner.socketId)
        : undefined;
      socket.leave(ended.room.roomId);
      partnerSocket?.leave(ended.room.roomId);

      // Generic `stranger_left` to the blocked user avoids escalating conflict
      socket.emit("chat:ended", { roomId: ended.room.roomId, reason: "you_left" });
      partnerSocket?.emit("chat:ended", { roomId: ended.room.roomId, reason: "stranger_left" });
      socket.emit("safety:warning", {
        code: "USER_BLOCKED",
        message: "User blocked. You will not be matched with them again.",
      });
    } catch (err) {
      console.error("[safety-block-error]", err instanceof Error ? err.message : err);
      socket.emit("safety:warning", {
        code: "BLOCK_ERROR",
        message: "Unable to block user right now. Please try again.",
      });
    }
  });

  socket.on("safety:report", async (rawPayload: unknown) => {
    const parsed = reportSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_REPORT_REQUEST",
        message: "Please choose a reason for reporting.",
      });
      return;
    }

    const callerDeviceId = socket.data.deviceId;
    if (!callerDeviceId) return;

    const active = matchmaker.getRoomBySocket(socket.id);
    if (!active || active.roomId !== parsed.data.roomId) return;

    const partner = active.a.deviceId === callerDeviceId ? active.b : active.a;
    if (partner.deviceId === callerDeviceId) return;

    // Always snapshot from the server's ephemeral ring buffer so reporters cannot fabricate fake messages.
    const serverSnapshot = getRoomSnapshotMessages(
      matchmaker,
      parsed.data.roomId,
      callerDeviceId
    ).slice(-MAX_SNAPSHOT_MESSAGES);

    try {
      // Auto-block the reported user so the reporter is never immediately re-matched with them.
      await store.upsertBlock(callerDeviceId, partner.deviceId);
      blockRegistry.addPair(callerDeviceId, partner.deviceId);

      await store.createReport({
        reporterId: callerDeviceId,
        reportedId: partner.deviceId,
        reason: parsed.data.reason,
        snapshot: serverSnapshot,
      });

      const ended = matchmaker.endRoom(socket.id);
      if (!ended) return;

      clearReconnectTimer(matchmaker, ended.room.a.deviceId);
      clearReconnectTimer(matchmaker, ended.room.b.deviceId);
      clearPendingFriendRequests(matchmaker, ended.room.roomId);
      clearRoomMessageHistory(matchmaker, ended.room.roomId);

      const partnerSocket = ended.partner.socketId
        ? io.sockets.sockets.get(ended.partner.socketId)
        : undefined;
      socket.leave(ended.room.roomId);
      partnerSocket?.leave(ended.room.roomId);

      socket.emit("chat:ended", { roomId: ended.room.roomId, reason: "reported" });
      partnerSocket?.emit("chat:ended", { roomId: ended.room.roomId, reason: "reported" });
      socket.emit("safety:warning", {
        code: "REPORT_SUBMITTED",
        message: "Report submitted. Thank you for keeping Whispr safe.",
      });
    } catch (err) {
      console.error("[safety-report-error]", err instanceof Error ? err.message : err);
      socket.emit("safety:warning", {
        code: "REPORT_ERROR",
        message: "Unable to submit report right now. Please try again.",
      });
    }
  });
}
