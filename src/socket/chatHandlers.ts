import { randomUUID } from "node:crypto";
import type { Server } from "socket.io";
import { z } from "zod";
import type { WhisprSocket } from "./index";
import type { IsBlockedFn, LanguagePreference, Matchmaker } from "./matchmaker";

const queueJoinSchema = z
  .object({
    language: z.enum(["bn", "en", "any"]).default("any"),
  })
  .default({ language: "any" });

const roomActionSchema = z.object({
  roomId: z.string().min(1).max(128),
});

const sendMessageSchema = z.object({
  roomId: z.string().min(1).max(128),
  tempId: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(1000),
});

const typingSchema = z.object({
  roomId: z.string().min(1).max(128),
  isTyping: z.boolean(),
});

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
    return;
  }

  const { room } = result;
  const socketA = io.sockets.sockets.get(room.a.socketId);
  const socketB = io.sockets.sockets.get(room.b.socketId);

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
  partnerReason: "stranger_left" | "reported" | "disconnected"
) {
  const active = matchmaker.getRoomBySocket(socket.id);
  if (!active || active.roomId !== roomId) return false;

  const ended = matchmaker.endRoom(socket.id);
  if (!ended) return false;

  const partnerSocket = io.sockets.sockets.get(ended.partner.socketId);
  socket.leave(ended.room.roomId);
  partnerSocket?.leave(ended.room.roomId);

  socket.emit("chat:ended", { roomId: ended.room.roomId, reason: callerReason });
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
  isBlocked: IsBlockedFn = () => false
) {
  socket.on("queue:join", (rawPayload: unknown) => {
    const parsed = queueJoinSchema.safeParse(rawPayload ?? {});
    if (!parsed.success) {
      socket.emit("safety:warning", {
        code: "INVALID_QUEUE_PAYLOAD",
        message: "Invalid language preference.",
      });
      return;
    }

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

    // Security check: ensure sender actually belongs to this room (prevents room spoofing)
    const active = matchmaker.getRoomBySocket(socket.id);
    if (!active || active.roomId !== parsed.data.roomId) {
      return;
    }

    const messageId = randomUUID();
    const sentAt = new Date().toISOString();

    socket.emit("chat:message", {
      roomId: parsed.data.roomId,
      id: messageId,
      tempId: parsed.data.tempId,
      sender: "me",
      text: parsed.data.text,
      sentAt,
    });

    socket.to(parsed.data.roomId).emit("chat:message", {
      roomId: parsed.data.roomId,
      id: messageId,
      tempId: parsed.data.tempId,
      sender: "stranger",
      text: parsed.data.text,
      sentAt,
    });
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

  socket.on("chat:skip", (rawPayload: unknown) => {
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
    if (ended) {
      joinMatch(io, socket, matchmaker, "any", isBlocked);
    }
  });

  socket.on("chat:stop", (rawPayload: unknown) => {
    const parsed = roomActionSchema.safeParse(rawPayload);
    if (!parsed.success) return;

    endActiveRoom(
      io,
      socket,
      matchmaker,
      parsed.data.roomId,
      "you_left",
      "stranger_left"
    );
  });

  socket.on("disconnect", () => {
    const ended = matchmaker.handleDisconnect(socket.id);
    if (!ended) return;

    const partnerSocket = io.sockets.sockets.get(ended.partner.socketId);
    partnerSocket?.leave(ended.room.roomId);
    partnerSocket?.emit("chat:ended", {
      roomId: ended.room.roomId,
      reason: "disconnected",
    });
  });
}
