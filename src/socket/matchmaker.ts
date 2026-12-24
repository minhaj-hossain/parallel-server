import { randomUUID } from "node:crypto";

export type LanguagePreference = "bn" | "en" | "any";

export interface QueueEntry {
  socketId: string;
  deviceId: string;
  language: LanguagePreference;
  joinedAt: number;
}

export interface RoomParticipant {
  socketId: string | null;
  deviceId: string;
  disconnectedAt?: number;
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
  private readonly roomByDevice = new Map<string, string>();

  enqueue(
    entry: Omit<QueueEntry, "joinedAt">,
    isBlocked: IsBlockedFn = () => false
  ): EnqueueResult {
    const existingRoom =
      this.getRoomBySocket(entry.socketId) ?? this.getRoomByDevice(entry.deviceId);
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
    this.roomBySocket.set(partner.socketId, room.roomId);
    this.roomBySocket.set(entry.socketId, room.roomId);
    this.roomByDevice.set(partner.deviceId, room.roomId);
    this.roomByDevice.set(entry.deviceId, room.roomId);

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

  getRoomByDevice(deviceId: string): ActiveRoom | undefined {
    const roomId = this.roomByDevice.get(deviceId);
    if (!roomId) return undefined;
    return this.rooms.get(roomId);
  }

  getPartner(socketId: string): RoomParticipant | undefined {
    const room = this.getRoomBySocket(socketId);
    if (!room) return undefined;
    return room.a.socketId === socketId ? room.b : room.a;
  }

  private deleteRoom(room: ActiveRoom) {
    this.rooms.delete(room.roomId);
    if (room.a.socketId) this.roomBySocket.delete(room.a.socketId);
    if (room.b.socketId) this.roomBySocket.delete(room.b.socketId);
    this.roomByDevice.delete(room.a.deviceId);
    this.roomByDevice.delete(room.b.deviceId);
  }

  endRoomById(roomId: string): ActiveRoom | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    this.deleteRoom(room);
    return room;
  }

  endRoom(socketId: string): { room: ActiveRoom; partner: RoomParticipant } | null {
    const room = this.getRoomBySocket(socketId);
    if (!room) return null;

    const partner = room.a.socketId === socketId ? room.b : room.a;
    this.deleteRoom(room);

    return { room, partner };
  }

  /**
   * Holds a room open during a brief reconnect grace window.
   * Returns `bothDisconnected: true` if neither participant has a live socket.
   */
  holdRoomForReconnect(socketId: string): {
    room: ActiveRoom;
    disconnected: RoomParticipant;
    partner: RoomParticipant;
    bothDisconnected: boolean;
  } | null {
    this.leaveQueue(socketId);
    const room = this.getRoomBySocket(socketId);
    if (!room) return null;

    const isA = room.a.socketId === socketId;
    const disconnected = isA ? room.a : room.b;
    const partner = isA ? room.b : room.a;

    this.roomBySocket.delete(socketId);
    disconnected.socketId = null;
    disconnected.disconnectedAt = Date.now();

    const bothDisconnected = partner.socketId === null;
    if (bothDisconnected) {
      this.deleteRoom(room);
    }

    return { room, disconnected, partner, bothDisconnected };
  }

  /**
   * Re-attaches a reconnecting device's new socketId to its room.
   * Only replaces an already-attached socket when `forceReplace` is true
   * (e.g. a genuine reconnect carrying the roomId for Wi-Fi <-> 4G handoff),
   * preventing a second tab or `/friends` view from hijacking a live chat.
   */
  resumeRoomForDevice(
    deviceId: string,
    newSocketId: string,
    options: { forceReplace?: boolean } = {}
  ): { room: ActiveRoom; partner: RoomParticipant; replacedSocketId: string | null } | null {
    const room = this.getRoomByDevice(deviceId);
    if (!room) return null;

    const isA = room.a.deviceId === deviceId;
    const self = isA ? room.a : room.b;
    const partner = isA ? room.b : room.a;

    const hasDifferentLiveSocket =
      self.socketId !== null && self.socketId !== newSocketId;

    if (hasDifferentLiveSocket && !options.forceReplace) {
      return null;
    }

    const replacedSocketId = hasDifferentLiveSocket ? self.socketId : null;

    if (replacedSocketId) {
      this.roomBySocket.delete(replacedSocketId);
    }

    self.socketId = newSocketId;
    self.disconnectedAt = undefined;
    this.roomBySocket.set(newSocketId, room.roomId);

    return { room, partner, replacedSocketId };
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
