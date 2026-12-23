import { randomUUID } from "node:crypto";

export type LanguagePreference = "bn" | "en" | "any";

export interface QueueEntry {
  socketId: string;
  deviceId: string;
  language: LanguagePreference;
  joinedAt: number;
}

export interface RoomParticipant {
  socketId: string;
  deviceId: string;
}

export interface ActiveRoom {
  roomId: string;
  a: RoomParticipant;
  b: RoomParticipant;
  createdAt: number;
}

export type IsBlockedFn = (deviceA: string, deviceB: string) => boolean;

export type EnqueueResult =
  | { status: "waiting" }
  | { status: "matched"; room: ActiveRoom }
  | { status: "already_in_room"; room: ActiveRoom };

function isLanguageCompatible(a: LanguagePreference, b: LanguagePreference): boolean {
  return a === "any" || b === "any" || a === b;
}

/**
 * Pure in-memory FIFO matchmaker (zero DB / Socket.IO coupling).
 * Keeps matchmaking easy to reason about and fast to unit-test.
 */
export class Matchmaker {
  private readonly queue: QueueEntry[] = [];
  private readonly rooms = new Map<string, ActiveRoom>();
  private readonly roomBySocket = new Map<string, string>();

  enqueue(
    entry: Omit<QueueEntry, "joinedAt">,
    isBlocked: IsBlockedFn = () => false
  ): EnqueueResult {
    const existingRoom = this.getRoomBySocket(entry.socketId);
    if (existingRoom) {
      return { status: "already_in_room", room: existingRoom };
    }

    // Prevent duplicate queue entries for the same socket
    if (this.queue.some((q) => q.socketId === entry.socketId)) {
      return { status: "waiting" };
    }

    // FIFO scan: pick the oldest compatible waiting visitor
    const matchIndex = this.queue.findIndex((candidate) => {
      if (candidate.socketId === entry.socketId) return false;
      if (candidate.deviceId === entry.deviceId) return false; // Never self-match across tabs
      if (!isLanguageCompatible(candidate.language, entry.language)) return false;
      if (isBlocked(candidate.deviceId, entry.deviceId)) return false;
      return true;
    });

    if (matchIndex === -1) {
      this.queue.push({ ...entry, joinedAt: Date.now() });
      return { status: "waiting" };
    }

    const [partner] = this.queue.splice(matchIndex, 1);
    if (!partner) {
      this.queue.push({ ...entry, joinedAt: Date.now() });
      return { status: "waiting" };
    }

    const room: ActiveRoom = {
      roomId: randomUUID(),
      a: { socketId: partner.socketId, deviceId: partner.deviceId },
      b: { socketId: entry.socketId, deviceId: entry.deviceId },
      createdAt: Date.now(),
    };

    this.rooms.set(room.roomId, room);
    this.roomBySocket.set(room.a.socketId, room.roomId);
    this.roomBySocket.set(room.b.socketId, room.roomId);

    return { status: "matched", room };
  }

  leaveQueue(socketId: string): boolean {
    const index = this.queue.findIndex((entry) => entry.socketId === socketId);
    if (index === -1) return false;
    this.queue.splice(index, 1);
    return true;
  }

  getRoomBySocket(socketId: string): ActiveRoom | undefined {
    const roomId = this.roomBySocket.get(socketId);
    if (!roomId) return undefined;
    return this.rooms.get(roomId);
  }

  getPartner(socketId: string): RoomParticipant | undefined {
    const room = this.getRoomBySocket(socketId);
    if (!room) return undefined;
    return room.a.socketId === socketId ? room.b : room.a;
  }

  endRoom(socketId: string): { room: ActiveRoom; partner: RoomParticipant } | null {
    const room = this.getRoomBySocket(socketId);
    if (!room) return null;

    const partner = room.a.socketId === socketId ? room.b : room.a;
    this.rooms.delete(room.roomId);
    this.roomBySocket.delete(room.a.socketId);
    this.roomBySocket.delete(room.b.socketId);

    return { room, partner };
  }

  handleDisconnect(socketId: string): { room: ActiveRoom; partner: RoomParticipant } | null {
    this.leaveQueue(socketId);
    return this.endRoom(socketId);
  }

  getStats() {
    return {
      queueSize: this.queue.length,
      activeRooms: this.rooms.size,
    };
  }
}
