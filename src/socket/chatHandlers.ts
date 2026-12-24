import { randomUUID } from "node:crypto";
import type { Server } from "socket.io";
import { z } from "zod";
import { FilterEngine } from "../moderation/filters";
import { TokenBucketLimiter } from "../moderation/rateLimit";
import { clearPendingFriendRequests } from "./friendHandlers";
import type { WhisprSocket } from "./index";
import type { IsBlockedFn, LanguagePreference, Matchmaker } from "./matchmaker";

const queueJoinSchema = z
  .object({
    language: z.enum(["bn", "en", "any"]).default("any"),
  })
  .default({ language: "any" });

const roomActionSchema = z.object({
  roomId: z.string().min(1).max(128),
  language: z.enum(["bn", "en", "any"]).optional(),
});

const resumeChatSchema = z
  .object({
    lastRoomId: z.string().min(1).max(128).optional(),
  })
  .default({});

const sendMessageSchema = z.object({
  roomId: z.string().min(1).max(128),
  tempId: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(1000),
});

const typingSchema = z.object({
  roomId: z.string().min(1).max(128),
  isTyping: z.boolean(),
});

const editMessageSchema = z.object({
  roomId: z.string().min(1).max(128),
  messageId: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(1000),
});

const seenSchema = z.object({
  roomId: z.string().min(1).max(128),
  messageId: z.string().min(1).max(128),
});

const DEFAULT_RECONNECT_GRACE_MS = 25_000;
export const DEFAULT_EDIT_WINDOW_MS = 5 * 60_000;
const MAX_TRACKED_MESSAGES_PER_ROOM = 200;
const MAX_BUFFERED_MESSAGES_PER_ROOM = 20;
const MAX_SNAPSHOT_BUFFER_PER_ROOM = 20;

interface TrackedMessageMeta {
  senderDeviceId: string;
  sentAt: number;
}

interface SnapshotBufferEntry {
  id: string;
  senderDeviceId: string;
  text: string;
  sentAt: string;
}

interface BufferedRoomMessage {
  recipientDeviceId: string;
  payload: {
    roomId: string;
    id: string;
    tempId: string;
    sender: "stranger";
    text: string;
    sentAt: string;
    filtered?: boolean;
  };
}

// Keep grace timers scoped per Matchmaker instance so tests stay isolated
const reconnectTimersByMatchmaker = new WeakMap<
  Matchmaker,
  Map<string, ReturnType<typeof setTimeout>>
>();

// Ephemeral per-room message ownership map (only senderDeviceId + timestamp, never text)
const messageMetaByMatchmaker = new WeakMap<
  Matchmaker,
  Map<string, Map<string, TrackedMessageMeta>>
>();

// Ephemeral RAM-only buffer for messages sent during a partner's 25s reconnect grace window.
// Wiped immediately when the partner reconnects, the room ends, or the grace timer expires.
const pendingMessagesByMatchmaker = new WeakMap<
  Matchmaker,
  Map<string, BufferedRoomMessage[]>
>();

function bufferMessageForDisconnectedPartner(
  matchmaker: Matchmaker,
  roomId: string,
  recipientDeviceId: string,
  payload: BufferedRoomMessage["payload"]
) {
  let rooms = pendingMessagesByMatchmaker.get(matchmaker);
  if (!rooms) {
    rooms = new Map();
    pendingMessagesByMatchmaker.set(matchmaker, rooms);
  }
  let queue = rooms.get(roomId);
  if (!queue) {
    queue = [];
    rooms.set(roomId, queue);
  }
  if (queue.length >= MAX_BUFFERED_MESSAGES_PER_ROOM) {
    queue.shift();
  }
  queue.push({ recipientDeviceId, payload });
}

function flushBufferedMessages(
  matchmaker: Matchmaker,
  roomId: string,
  recipientDeviceId: string,
  socket: WhisprSocket
) {
  const rooms = pendingMessagesByMatchmaker.get(matchmaker);
  const queue = rooms?.get(roomId);
  if (!queue || queue.length === 0) return;

  const remaining: BufferedRoomMessage[] = [];
  for (const item of queue) {
    if (item.recipientDeviceId === recipientDeviceId) {
      socket.emit("chat:message", item.payload);
    } else {
      remaining.push(item);
    }
  }
  if (remaining.length === 0) {
    rooms?.delete(roomId);
  } else {
    rooms?.set(roomId, remaining);
  }
}

export function clearRoomPendingMessages(matchmaker: Matchmaker, roomId: string) {
  pendingMessagesByMatchmaker.get(matchmaker)?.delete(roomId);
}

function recordMessageMeta(
  matchmaker: Matchmaker,
  roomId: string,
  messageId: string,
  senderDeviceId: string,
  sentAt: number
) {
  let rooms = messageMetaByMatchmaker.get(matchmaker);
  if (!rooms) {
    rooms = new Map();
    messageMetaByMatchmaker.set(matchmaker, rooms);
  }
  let messages = rooms.get(roomId);
  if (!messages) {
    messages = new Map();
    rooms.set(roomId, messages);
  }
  if (!messages.has(messageId) && messages.size >= MAX_TRACKED_MESSAGES_PER_ROOM) {
    const oldestId = messages.keys().next().value;
    if (oldestId !== undefined) {
      messages.delete(oldestId);
    }
  }
  messages.set(messageId, { senderDeviceId, sentAt });
}

function getMessageMeta(
  matchmaker: Matchmaker,
  roomId: string,
  messageId: string
): TrackedMessageMeta | undefined {
  return messageMetaByMatchmaker.get(matchmaker)?.get(roomId)?.get(messageId);
}

// Ephemeral RAM-only ring buffer of the last 20 messages per active room for tamper-proof reports.
// Wiped immediately when the room ends — casual chats are NEVER stored permanently on the server.
const snapshotBufferByMatchmaker = new WeakMap<
  Matchmaker,
  Map<string, SnapshotBufferEntry[]>
>();

function recordSnapshotMessage(
  matchmaker: Matchmaker,
  roomId: string,
  entry: SnapshotBufferEntry
) {
  let rooms = snapshotBufferByMatchmaker.get(matchmaker);
  if (!rooms) {
    rooms = new Map();
    snapshotBufferByMatchmaker.set(matchmaker, rooms);
  }
  let ring = rooms.get(roomId);
  if (!ring) {
    ring = [];
    rooms.set(roomId, ring);
  }
  if (ring.length >= MAX_SNAPSHOT_BUFFER_PER_ROOM) {
    ring.shift();
  }
  ring.push({ ...entry, text: entry.text.slice(0, 1000) });
}

function recordSnapshotEdit(
  matchmaker: Matchmaker,
  roomId: string,
  messageId: string,
  newText: string
) {
  const ring = snapshotBufferByMatchmaker.get(matchmaker)?.get(roomId);
  if (!ring) return;
  const entry = ring.find((item) => item.id === messageId);
  if (!entry) return;
  // Preserve original text alongside edit so abusers cannot hide harassment behind an edit
  entry.text = `${entry.text} [edited: ${newText}]`.slice(0, 1000);
}

export function getRoomSnapshotMessages(
  matchmaker: Matchmaker,
  roomId: string,
  reporterDeviceId: string
): Array<{ sender: "me" | "stranger"; text: string; sentAt: string }> {
  const ring = snapshotBufferByMatchmaker.get(matchmaker)?.get(roomId);
  if (!ring || ring.length === 0) return [];
  return ring.map((item) => ({
    sender: item.senderDeviceId === reporterDeviceId ? "me" : "stranger",
    text: item.text.slice(0, 1000),
    sentAt: item.sentAt,
  }));
}

export function clearRoomMessageHistory(matchmaker: Matchmaker, roomId: string) {
  messageMetaByMatchmaker.get(matchmaker)?.delete(roomId);
  snapshotBufferByMatchmaker.get(matchmaker)?.delete(roomId);
  clearRoomPendingMessages(matchmaker, roomId);
}

function getTimerMap(matchmaker: Matchmaker) {
  let map = reconnectTimersByMatchmaker.get(matchmaker);
  if (!map) {
    map = new Map();
    reconnectTimersByMatchmaker.set(matchmaker, map);
  }
  return map;
}

export function clearReconnectTimer(matchmaker: Matchmaker, deviceId: string) {
  const map = getTimerMap(matchmaker);
  const existing = map.get(deviceId);
  if (existing) {
    clearTimeout(existing);
    map.delete(deviceId);
  }
}

export interface ChatHandlerOptions {
  reconnectGraceMs?: number;
  editWindowMs?: number;
  filterEngine?: FilterEngine;
  messageLimiter?: TokenBucketLimiter;
}

/**
 * Attempts to re-attach a freshly initialized socket to its held room
 * if it reconnected within the grace window.
 */
export function tryResumeChatSession(
  io: Server,
  socket: WhisprSocket,
  matchmaker: Matchmaker,
  options: { lastRoomId?: string; forceReplace?: boolean } = {}
): boolean {
  const deviceId = socket.data.deviceId;
  if (!deviceId) return false;

  const heldRoom = matchmaker.getRoomByDevice(deviceId);
  const matchesLastRoom =
    Boolean(options.lastRoomId) && heldRoom?.roomId === options.lastRoomId;

  const resumed = matchmaker.resumeRoomForDevice(deviceId, socket.id, {
    forceReplace: options.forceReplace || matchesLastRoom,
  });
  if (!resumed) {
    socket.emit("chat:resume_result", { resumed: false });
    return false;
  }

  clearReconnectTimer(matchmaker, deviceId);

  if (resumed.replacedSocketId) {
    const staleSocket = io.sockets.sockets.get(resumed.replacedSocketId);
    if (staleSocket) {
      staleSocket.leave(resumed.room.roomId);
      staleSocket.emit("session:replaced", {
        roomId: resumed.room.roomId,
        reason: "resumed_elsewhere",
      });
      staleSocket.disconnect(true);
    }
  }

  socket.join(resumed.room.roomId);

  socket.emit("chat:resumed", {
    roomId: resumed.room.roomId,
    partnerAlias: "Stranger",
    isFriend: false,
  });
  socket.emit("chat:resume_result", {
    resumed: true,
    roomId: resumed.room.roomId,
  });

  // Deliver any messages that arrived while this participant was briefly disconnected
  flushBufferedMessages(matchmaker, resumed.room.roomId, deviceId, socket);

  if (resumed.partner.socketId) {
    const partnerSocket = io.sockets.sockets.get(resumed.partner.socketId);
    partnerSocket?.emit("partner:reconnected", {
      roomId: resumed.room.roomId,
    });
  }

  return true;
}

function joinMatch(
  io: Server,
  socket: WhisprSocket,
  matchmaker: Matchmaker,
  language: LanguagePreference,
  isBlocked: IsBlockedFn
) {
  const deviceId = socket.data.deviceId;
  if (!deviceId) {
    socket.emit("safety:warning", {
      code: "SESSION_REQUIRED",
      message: "Please wait for session initialization before joining.",
    });
    return;
  }

  const result = matchmaker.enqueue({ socketId: socket.id, deviceId, language }, isBlocked);

  if (result.status === "waiting") {
    socket.emit("queue:waiting");
    return;
  }

  if (result.status === "already_in_room") {
    const isSameSocket =
      result.room.a.socketId === socket.id || result.room.b.socketId === socket.id;
    if (!isSameSocket) {
      socket.emit("safety:warning", {
        code: "ALREADY_IN_CHAT",
        message: "You already have an active random chat open in another tab.",
      });
    }
    return;
  }

  const { room } = result;
  const socketA = room.a.socketId ? io.sockets.sockets.get(room.a.socketId) : undefined;
  const socketB = room.b.socketId ? io.sockets.sockets.get(room.b.socketId) : undefined;

  socketA?.join(room.roomId);
  socketB?.join(room.roomId);

  io.to(room.roomId).emit("chat:matched", {
    roomId: room.roomId,
    partnerAlias: "Stranger",
    isFriend: false,
  });
}

function endActiveRoom(
  io: Server,
  socket: WhisprSocket,
  matchmaker: Matchmaker,
  roomId: string,
  callerReason: "you_left" | "reported",
  partnerReason: "stranger_left" | "reported" | "disconnected",
  notifyCaller = true
) {
  const active = matchmaker.getRoomBySocket(socket.id);
  if (!active || active.roomId !== roomId) return false;

  const ended = matchmaker.endRoom(socket.id);
  if (!ended) return false;

  clearReconnectTimer(matchmaker, ended.room.a.deviceId);
  clearReconnectTimer(matchmaker, ended.room.b.deviceId);
  clearPendingFriendRequests(matchmaker, ended.room.roomId);
  clearRoomMessageHistory(matchmaker, ended.room.roomId);

  const partnerSocket = ended.partner.socketId
    ? io.sockets.sockets.get(ended.partner.socketId)
    : undefined;
  socket.leave(ended.room.roomId);
  partnerSocket?.leave(ended.room.roomId);

  if (notifyCaller) {
    socket.emit("chat:ended", { roomId: ended.room.roomId, reason: callerReason });
  }
  partnerSocket?.emit("chat:ended", { roomId: ended.room.roomId, reason: partnerReason });
  return true;
}

/**
 * Registers all real-time 1-on-1 anonymous chat handlers on a Socket.IO connection.
 * Casual messages are NEVER written to PostgreSQL — only relayed in memory.
 */
export function registerChatHandlers(
  io: Server,
  socket: WhisprSocket,
  matchmaker: Matchmaker,
  isBlocked: IsBlockedFn = () => false,
  options: ChatHandlerOptions = {}
) {
  const reconnectGraceMs = options.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
  const editWindowMs = options.editWindowMs ?? DEFAULT_EDIT_WINDOW_MS;
  const filterEngine = options.filterEngine;
  const messageLimiter = options.messageLimiter;

  socket.on("chat:resume", (rawPayload: unknown) => {
    const parsed = resumeChatSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) return;
    tryResumeChatSession(io, socket, matchmaker, {
      lastRoomId: parsed.data.lastRoomId,
    });
  });

  socket.on("queue:join", (rawPayload: unknown) => {
    const parsed = queueJoinSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_QUEUE_PAYLOAD",
        message: "Invalid language preference.",
      });
      return;
    }

    socket.data.language = parsed.data.language;
    joinMatch(io, socket, matchmaker, parsed.data.language, isBlocked);
  });

  socket.on("queue:leave", () => {
    matchmaker.leaveQueue(socket.id);
  });

  socket.on("chat:message", (rawPayload: unknown) => {
    const parsed = sendMessageSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_MESSAGE",
        message: "Message must be between 1 and 1000 characters.",
      });
      return;
    }

    // Security check: ensure sender actually belongs to this room (prevents room spoofing).
    // Never silently drop — inform the sender so messages never hang on "Sending…".
    const active = matchmaker.getRoomBySocket(socket.id);
    if (!active || active.roomId !== parsed.data.roomId) {
      socket.emit("chat:message:failed", {
        roomId: parsed.data.roomId,
        tempId: parsed.data.tempId,
        reason: "room_ended",
      });
      socket.emit("chat:ended", {
        roomId: parsed.data.roomId,
        reason: "disconnected",
      });
      return;
    }

    // Rate limit per socket (default 5 messages / 3 seconds)
    if (messageLimiter) {
      const decision = messageLimiter.consume(socket.id);
      if (!decision.allowed) {
        socket.emit("safety:warning", {
          code: "RATE_LIMITED",
          message: "You're sending messages too fast. Please slow down.",
        });
        socket.emit("chat:message:failed", {
          roomId: parsed.data.roomId,
          tempId: parsed.data.tempId,
          reason: "rate_limited",
        });
        return;
      }
    }

    // Content moderation filter (links, BD phone numbers, DB-backed word/regex rules)
    let outgoingText = parsed.data.text;
    let wasFiltered = false;
    if (filterEngine) {
      const check = filterEngine.evaluate(outgoingText);
      if (check.blocked) {
        socket.emit("safety:warning", {
          code: "MESSAGE_BLOCKED",
          message: "Your message was blocked by our safety filter.",
        });
        socket.emit("chat:message:failed", {
          roomId: parsed.data.roomId,
          tempId: parsed.data.tempId,
          reason: "blocked",
        });
        return;
      }
      outgoingText = check.text;
      wasFiltered = check.filtered;
    }

    const messageId = randomUUID();
    const sentAtMs = Date.now();
    const sentAt = new Date(sentAtMs).toISOString();

    if (socket.data.deviceId) {
      recordMessageMeta(matchmaker, parsed.data.roomId, messageId, socket.data.deviceId, sentAtMs);
      recordSnapshotMessage(matchmaker, parsed.data.roomId, {
        id: messageId,
        senderDeviceId: socket.data.deviceId,
        text: outgoingText,
        sentAt,
      });
    }

    socket.emit("chat:message", {
      roomId: parsed.data.roomId,
      id: messageId,
      tempId: parsed.data.tempId,
      sender: "me",
      text: outgoingText,
      sentAt,
      ...(wasFiltered ? { filtered: true } : {}),
    });

    const strangerPayload = {
      roomId: parsed.data.roomId,
      id: messageId,
      tempId: parsed.data.tempId,
      sender: "stranger" as const,
      text: outgoingText,
      sentAt,
      ...(wasFiltered ? { filtered: true } : {}),
    };

    const partner = matchmaker.getPartner(socket.id);
    if (partner && !partner.socketId) {
      bufferMessageForDisconnectedPartner(
        matchmaker,
        parsed.data.roomId,
        partner.deviceId,
        strangerPayload
      );
    } else {
      socket.to(parsed.data.roomId).emit("chat:message", strangerPayload);
    }
  });

  socket.on("chat:message:edit", (rawPayload: unknown) => {
    const parsed = editMessageSchema.safeParse(rawPayload);
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_MESSAGE",
        message: "Edited message must be between 1 and 1000 characters.",
      });
      return;
    }

    const callerDeviceId = socket.data.deviceId;
    const active = matchmaker.getRoomBySocket(socket.id);
    if (!callerDeviceId || !active || active.roomId !== parsed.data.roomId) {
      socket.emit("chat:message:edit_failed", {
        roomId: parsed.data.roomId,
        messageId: parsed.data.messageId,
        reason: "room_ended",
      });
      return;
    }

    const meta = getMessageMeta(matchmaker, parsed.data.roomId, parsed.data.messageId);
    if (!meta || meta.senderDeviceId !== callerDeviceId) {
      socket.emit("chat:message:edit_failed", {
        roomId: parsed.data.roomId,
        messageId: parsed.data.messageId,
        reason: "not_allowed",
      });
      return;
    }

    if (Date.now() - meta.sentAt > editWindowMs) {
      socket.emit("safety:warning", {
        code: "EDIT_EXPIRED",
        message: "This message can no longer be edited.",
      });
      socket.emit("chat:message:edit_failed", {
        roomId: parsed.data.roomId,
        messageId: parsed.data.messageId,
        reason: "window_expired",
      });
      return;
    }

    if (messageLimiter) {
      const decision = messageLimiter.consume(socket.id);
      if (!decision.allowed) {
        socket.emit("safety:warning", {
          code: "RATE_LIMITED",
          message: "You're editing messages too fast. Please slow down.",
        });
        socket.emit("chat:message:edit_failed", {
          roomId: parsed.data.roomId,
          messageId: parsed.data.messageId,
          reason: "rate_limited",
        });
        return;
      }
    }

    let outgoingText = parsed.data.text;
    let wasFiltered = false;
    if (filterEngine) {
      const check = filterEngine.evaluate(outgoingText);
      if (check.blocked) {
        socket.emit("safety:warning", {
          code: "MESSAGE_BLOCKED",
          message: "Your edit was blocked by our safety filter.",
        });
        socket.emit("chat:message:edit_failed", {
          roomId: parsed.data.roomId,
          messageId: parsed.data.messageId,
          reason: "blocked",
        });
        return;
      }
      outgoingText = check.text;
      wasFiltered = check.filtered;
    }

    const editedAt = new Date().toISOString();
    const payload = {
      roomId: parsed.data.roomId,
      messageId: parsed.data.messageId,
      text: outgoingText,
      editedAt,
      ...(wasFiltered ? { filtered: true } : {}),
    };

    recordSnapshotEdit(matchmaker, parsed.data.roomId, parsed.data.messageId, outgoingText);
    io.to(parsed.data.roomId).emit("chat:message:edited", payload);
  });

  socket.on("chat:typing", (rawPayload: unknown) => {
    const parsed = typingSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    const active = matchmaker.getRoomBySocket(socket.id);
    if (!active || active.roomId !== parsed.data.roomId) return;

    socket.to(parsed.data.roomId).emit("chat:typing", {
      roomId: parsed.data.roomId,
      isTyping: parsed.data.isTyping,
    });
  });

  socket.on("chat:seen", (rawPayload: unknown) => {
    const parsed = seenSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    const callerDeviceId = socket.data.deviceId;
    const active = matchmaker.getRoomBySocket(socket.id);
    if (!callerDeviceId || !active || active.roomId !== parsed.data.roomId) return;

    const meta = getMessageMeta(matchmaker, parsed.data.roomId, parsed.data.messageId);
    // Prevent forging "seen" receipts on your own messages or unknown IDs
    if (!meta || meta.senderDeviceId === callerDeviceId) return;

    socket.to(parsed.data.roomId).emit("chat:seen", {
      roomId: parsed.data.roomId,
      messageId: parsed.data.messageId,
      seenAt: new Date().toISOString(),
    });
  });

  socket.on("chat:skip", (rawPayload: unknown) => {
    const parsed = roomActionSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    const language = parsed.data.language ?? socket.data.language ?? "any";
    socket.data.language = language;

    endActiveRoom(
      io,
      socket,
      matchmaker,
      parsed.data.roomId,
      "you_left",
      "stranger_left",
      false // Skip moves caller straight into search without a spurious chat:ended flash
    );
    joinMatch(io, socket, matchmaker, language, isBlocked);
  });

  socket.on("chat:stop", (rawPayload: unknown) => {
    const parsed = roomActionSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    const ended = endActiveRoom(
      io,
      socket,
      matchmaker,
      parsed.data.roomId,
      "you_left",
      "stranger_left"
    );
    if (!ended) {
      socket.emit("chat:ended", {
        roomId: parsed.data.roomId,
        reason: "disconnected",
      });
    }
  });

  socket.on("disconnect", () => {
    messageLimiter?.remove(socket.id);
    const held = matchmaker.holdRoomForReconnect(socket.id);
    if (!held) return;

    if (held.bothDisconnected) {
      clearReconnectTimer(matchmaker, held.room.a.deviceId);
      clearReconnectTimer(matchmaker, held.room.b.deviceId);
      clearPendingFriendRequests(matchmaker, held.room.roomId);
      clearRoomMessageHistory(matchmaker, held.room.roomId);
      return;
    }

    const partnerSocket = held.partner.socketId
      ? io.sockets.sockets.get(held.partner.socketId)
      : undefined;

    if (reconnectGraceMs <= 0) {
      matchmaker.endRoomById(held.room.roomId);
      clearPendingFriendRequests(matchmaker, held.room.roomId);
      clearRoomMessageHistory(matchmaker, held.room.roomId);
      partnerSocket?.leave(held.room.roomId);
      partnerSocket?.emit("chat:ended", {
        roomId: held.room.roomId,
        reason: "disconnected",
      });
      return;
    }

    partnerSocket?.emit("partner:reconnecting", {
      roomId: held.room.roomId,
      graceMs: reconnectGraceMs,
    });

    const disconnectedDeviceId = held.disconnected.deviceId;
    clearReconnectTimer(matchmaker, disconnectedDeviceId);

    const timer = setTimeout(() => {
      getTimerMap(matchmaker).delete(disconnectedDeviceId);
      const endedRoom = matchmaker.endRoomById(held.room.roomId);
      if (!endedRoom) return;
      clearPendingFriendRequests(matchmaker, endedRoom.roomId);
      clearRoomMessageHistory(matchmaker, endedRoom.roomId);

      const remainingPartner = endedRoom.a.socketId ?? endedRoom.b.socketId;
      if (remainingPartner) {
        const remainingSocket = io.sockets.sockets.get(remainingPartner);
        remainingSocket?.leave(endedRoom.roomId);
        remainingSocket?.emit("chat:ended", {
          roomId: endedRoom.roomId,
          reason: "disconnected",
        });
      }
    }, reconnectGraceMs);

    getTimerMap(matchmaker).set(disconnectedDeviceId, timer);
  });
}
