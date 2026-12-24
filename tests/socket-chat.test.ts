import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerChatHandlers, tryResumeChatSession } from "../src/socket/chatHandlers";
import type { WhisprSocket } from "../src/socket/index";
import { Matchmaker } from "../src/socket/matchmaker";

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe("Socket.IO 1-on-1 chat integration", () => {
  let httpServer: http.Server;
  let io: Server;
  let url: string;
  let matchmaker: Matchmaker;

  beforeAll(async () => {
    httpServer = http.createServer();
    io = new Server(httpServer);
    matchmaker = new Matchmaker();

    io.on("connection", (rawSocket) => {
      const socket = rawSocket as WhisprSocket;
      // Assign synthetic deviceId from handshake auth (avoids DB dependency in unit test)
      socket.data.deviceId = String(socket.handshake.auth.deviceId || socket.id);
      registerChatHandlers(io, socket, matchmaker, undefined, { reconnectGraceMs: 250 });
      tryResumeChatSession(io, socket, matchmaker, {
        lastRoomId:
          typeof socket.handshake.auth.lastRoomId === "string"
            ? socket.handshake.auth.lastRoomId
            : undefined,
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const { port } = httpServer.address() as AddressInfo;
    url = `http://localhost:${port}`;
  });

  afterAll(async () => {
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("pairs two strangers, relays typing and messages, blocks spoofing/invalid payloads, and skips cleanly", async () => {
    const clientA = createClient(url, { auth: { deviceId: "dev-a" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "dev-b" }, transports: ["websocket"] });

    try {
      await Promise.all([waitForEvent(clientA, "connect"), waitForEvent(clientB, "connect")]);

      // 1. A joins queue -> waits
      const waitingPromise = waitForEvent(clientA, "queue:waiting");
      clientA.emit("queue:join", { language: "any" });
      await waitingPromise;

      // 2. B joins queue -> both match into the same roomId
      const matchAPromise = waitForEvent<{ roomId: string; partnerAlias: string }>(
        clientA,
        "chat:matched"
      );
      const matchBPromise = waitForEvent<{ roomId: string; partnerAlias: string }>(
        clientB,
        "chat:matched"
      );
      clientB.emit("queue:join", { language: "any" });
      const [matchA, matchB] = await Promise.all([matchAPromise, matchBPromise]);

      expect(matchA.roomId).toBeTruthy();
      expect(matchA.roomId).toBe(matchB.roomId);

      // 3. Typing indicator relays A -> B
      const typingPromise = waitForEvent<{ roomId: string; isTyping: boolean }>(
        clientB,
        "chat:typing"
      );
      clientA.emit("chat:typing", { roomId: matchA.roomId, isTyping: true });
      const typingPayload = await typingPromise;
      expect(typingPayload).toEqual({ roomId: matchA.roomId, isTyping: true });

      // 4. Valid message relays with sender="me" to A and sender="stranger" to B
      const msgAPromise = waitForEvent<{ sender: string; text: string; tempId: string }>(
        clientA,
        "chat:message"
      );
      const msgBPromise = waitForEvent<{ sender: string; text: string; tempId: string }>(
        clientB,
        "chat:message"
      );
      clientA.emit("chat:message", {
        roomId: matchA.roomId,
        tempId: "tmp-1",
        text: "Hey there!",
      });
      const [msgA, msgB] = await Promise.all([msgAPromise, msgBPromise]);
      expect(msgA.sender).toBe("me");
      expect(msgA.text).toBe("Hey there!");
      expect(msgB.sender).toBe("stranger");
      expect(msgB.text).toBe("Hey there!");

      // 5. Invalid empty message triggers safety:warning
      const warningPromise = waitForEvent<{ code: string }>(clientA, "safety:warning");
      clientA.emit("chat:message", { roomId: matchA.roomId, tempId: "tmp-2", text: "   " });
      const warning = await warningPromise;
      expect(warning.code).toBe("INVALID_MESSAGE");

      // 6. Spoofed/stale roomId never leaks to B AND notifies sender (no silent drop)
      let leaked = false;
      clientB.once("chat:message", () => {
        leaked = true;
      });
      const failedPromise = waitForEvent<{ tempId: string; reason: string }>(
        clientA,
        "chat:message:failed"
      );
      const staleEndedPromise = waitForEvent<{ roomId: string; reason: string }>(
        clientA,
        "chat:ended"
      );
      clientA.emit("chat:message", {
        roomId: "not-my-room",
        tempId: "tmp-3",
        text: "spoof attempt",
      });
      const [failedPayload, staleEnded] = await Promise.all([failedPromise, staleEndedPromise]);
      expect(failedPayload).toEqual({
        roomId: "not-my-room",
        tempId: "tmp-3",
        reason: "room_ended",
      });
      expect(staleEnded.reason).toBe("disconnected");
      await new Promise((r) => setTimeout(r, 40));
      expect(leaked).toBe(false);

      // 7. Skip ends room for partner and re-queues caller WITHOUT spurious chat:ended to caller
      let callerGotEnded = false;
      clientA.once("chat:ended", () => {
        callerGotEnded = true;
      });
      const endedBPromise = waitForEvent<{ reason: string }>(clientB, "chat:ended");
      const requeuePromise = waitForEvent(clientA, "queue:waiting");
      clientA.emit("chat:skip", { roomId: matchA.roomId });
      const endedB = await endedBPromise;
      await requeuePromise;
      await new Promise((r) => setTimeout(r, 40));

      expect(callerGotEnded).toBe(false);
      expect(endedB.reason).toBe("stranger_left");
    } finally {
      clientA.disconnect();
      clientB.disconnect();
    }
  });

  it("resumes a room within the reconnect grace window and ends it after expiry", async () => {
    const clientA = createClient(url, { auth: { deviceId: "grace-a" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "grace-b" }, transports: ["websocket"] });
    let clientA2: ClientSocket | null = null;

    try {
      await Promise.all([waitForEvent(clientA, "connect"), waitForEvent(clientB, "connect")]);

      const matchA = waitForEvent<{ roomId: string }>(clientA, "chat:matched");
      const matchB = waitForEvent<{ roomId: string }>(clientB, "chat:matched");
      clientA.emit("queue:join", { language: "any" });
      clientB.emit("queue:join", { language: "any" });
      const [{ roomId }] = await Promise.all([matchA, matchB]);

      // 1. A drops -> B sees partner:reconnecting
      const reconnectingPromise = waitForEvent<{ roomId: string }>(clientB, "partner:reconnecting");
      clientA.disconnect();
      const reconnecting = await reconnectingPromise;
      expect(reconnecting.roomId).toBe(roomId);

      // B sends a message while A is disconnected -> buffered for A on reconnect
      const echoBPromise = waitForEvent<{ text: string; sender: string }>(clientB, "chat:message");
      clientB.emit("chat:message", { roomId, tempId: "while-offline", text: "Missed me?" });
      await echoBPromise;

      // 2. A reconnects within grace window -> both resume seamlessly and A receives buffered message
      clientA2 = createClient(url, { auth: { deviceId: "grace-a" }, transports: ["websocket"] });
      const resumedPromise = waitForEvent<{ roomId: string }>(clientA2, "chat:resumed");
      const bufferedMsgPromise = waitForEvent<{ text: string; sender: string }>(
        clientA2,
        "chat:message"
      );
      const partnerReconnectedPromise = waitForEvent<{ roomId: string }>(
        clientB,
        "partner:reconnected"
      );
      const [resumed, bufferedMsg, partnerReconnected] = await Promise.all([
        resumedPromise,
        bufferedMsgPromise,
        partnerReconnectedPromise,
      ]);
      expect(resumed.roomId).toBe(roomId);
      expect(bufferedMsg).toMatchObject({ sender: "stranger", text: "Missed me?" });
      expect(partnerReconnected.roomId).toBe(roomId);

      // 3. Messages relay again after resume
      const msgBPromise = waitForEvent<{ text: string; sender: string }>(clientB, "chat:message");
      clientA2.emit("chat:message", { roomId, tempId: "after-resume", text: "I am back!" });
      const msgB = await msgBPromise;
      expect(msgB.sender).toBe("stranger");
      expect(msgB.text).toBe("I am back!");

      // 4. A drops again and stays away past graceMs (250ms) -> B receives chat:ended
      const endedBPromise = waitForEvent<{ roomId: string; reason: string }>(clientB, "chat:ended");
      clientA2.disconnect();
      clientA2 = null;
      const endedB = await endedBPromise;
      expect(endedB).toEqual({ roomId, reason: "disconnected" });
    } finally {
      clientA.disconnect();
      clientA2?.disconnect();
      clientB.disconnect();
    }
  });

  it("hands off a live half-open socket without ending the partner's room and emits chat:resume_result", async () => {
    const clientA = createClient(url, { auth: { deviceId: "handoff-a" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "handoff-b" }, transports: ["websocket"] });
    let clientA2: ClientSocket | null = null;

    try {
      await Promise.all([waitForEvent(clientA, "connect"), waitForEvent(clientB, "connect")]);

      const matchA = waitForEvent<{ roomId: string }>(clientA, "chat:matched");
      const matchB = waitForEvent<{ roomId: string }>(clientB, "chat:matched");
      clientA.emit("queue:join", { language: "any" });
      clientB.emit("queue:join", { language: "any" });
      const [{ roomId }] = await Promise.all([matchA, matchB]);

      let partnerDisrupted = false;
      clientB.on("partner:reconnecting", () => {
        partnerDisrupted = true;
      });
      clientB.on("chat:ended", () => {
        partnerDisrupted = true;
      });

      // A reconnects on a new socket carrying lastRoomId BEFORE the old socket disconnects (Wi-Fi -> 4G handoff)
      const replacedPromise = waitForEvent<{ roomId: string; reason: string }>(
        clientA,
        "session:replaced"
      );
      const oldDisconnected = waitForEvent<string>(clientA, "disconnect");
      clientA2 = createClient(url, {
        auth: { deviceId: "handoff-a", lastRoomId: roomId },
        transports: ["websocket"],
      });
      const resumeResult = await waitForEvent<{ resumed: boolean; roomId?: string }>(
        clientA2,
        "chat:resume_result"
      );
      expect(resumeResult).toEqual({ resumed: true, roomId });
      const replaced = await replacedPromise;
      expect(replaced).toEqual({ roomId, reason: "resumed_elsewhere" });
      await oldDisconnected;

      // Partner B was never disrupted and still receives messages from A2
      const msgBPromise = waitForEvent<{ text: string; sender: string }>(clientB, "chat:message");
      clientA2.emit("chat:message", { roomId, tempId: "handoff-msg", text: "Still here!" });
      const msgB = await msgBPromise;
      expect(msgB).toMatchObject({ sender: "stranger", text: "Still here!" });
      expect(partnerDisrupted).toBe(false);
    } finally {
      clientA.disconnect();
      clientA2?.disconnect();
      clientB.disconnect();
    }
  });

  it("allows editing own messages, rejects spoofing edits to partner messages, and validates payloads", async () => {
    const clientA = createClient(url, { auth: { deviceId: "edit-a" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "edit-b" }, transports: ["websocket"] });

    try {
      await Promise.all([waitForEvent(clientA, "connect"), waitForEvent(clientB, "connect")]);

      const matchA = waitForEvent<{ roomId: string }>(clientA, "chat:matched");
      const matchB = waitForEvent<{ roomId: string }>(clientB, "chat:matched");
      clientA.emit("queue:join", { language: "any" });
      clientB.emit("queue:join", { language: "any" });
      const [{ roomId }] = await Promise.all([matchA, matchB]);

      // Send original message from A
      const sentAPromise = waitForEvent<{ id: string; text: string }>(clientA, "chat:message");
      clientA.emit("chat:message", { roomId, tempId: "edit-tmp-1", text: "Helo!" });
      const sentA = await sentAPromise;

      // 1. A edits own message -> both receive chat:message:edited
      const editedAPromise = waitForEvent<{ roomId: string; messageId: string; text: string; editedAt: string }>(
        clientA,
        "chat:message:edited"
      );
      const editedBPromise = waitForEvent<{ roomId: string; messageId: string; text: string; editedAt: string }>(
        clientB,
        "chat:message:edited"
      );
      clientA.emit("chat:message:edit", { roomId, messageId: sentA.id, text: "Hello!" });
      const [editedA, editedB] = await Promise.all([editedAPromise, editedBPromise]);
      expect(editedA.messageId).toBe(sentA.id);
      expect(editedA.text).toBe("Hello!");
      expect(editedA.editedAt).toBeTruthy();
      expect(editedB).toEqual(editedA);

      // 2. B tries to spoof editing A's message -> rejected with not_allowed
      const failPromise = waitForEvent<{ reason: string; messageId: string }>(
        clientB,
        "chat:message:edit_failed"
      );
      clientB.emit("chat:message:edit", { roomId, messageId: sentA.id, text: "Hacked" });
      const fail = await failPromise;
      expect(fail).toEqual({ roomId, messageId: sentA.id, reason: "not_allowed" });

      // 3. Empty edit text -> safety:warning INVALID_MESSAGE
      const warnPromise = waitForEvent<{ code: string }>(clientA, "safety:warning");
      clientA.emit("chat:message:edit", { roomId, messageId: sentA.id, text: "   " });
      const warn = await warnPromise;
      expect(warn.code).toBe("INVALID_MESSAGE");
    } finally {
      clientA.disconnect();
      clientB.disconnect();
    }
  });

  it("relays read receipts (chat:seen) to the sender and ignores self-forged or stale receipts", async () => {
    const clientA = createClient(url, { auth: { deviceId: "seen-a" }, transports: ["websocket"] });
    const clientB = createClient(url, { auth: { deviceId: "seen-b" }, transports: ["websocket"] });

    try {
      await Promise.all([waitForEvent(clientA, "connect"), waitForEvent(clientB, "connect")]);

      const matchA = waitForEvent<{ roomId: string }>(clientA, "chat:matched");
      const matchB = waitForEvent<{ roomId: string }>(clientB, "chat:matched");
      clientA.emit("queue:join", { language: "any" });
      clientB.emit("queue:join", { language: "any" });
      const [{ roomId }] = await Promise.all([matchA, matchB]);

      const sentAPromise = waitForEvent<{ id: string }>(clientA, "chat:message");
      clientA.emit("chat:message", { roomId, tempId: "seen-tmp-1", text: "Ping" });
      const sentA = await sentAPromise;

      // 1. A tries to forge "seen" on A's own message -> ignored (B never gets it)
      let forged = false;
      clientB.once("chat:seen", () => {
        forged = true;
      });
      clientA.emit("chat:seen", { roomId, messageId: sentA.id });
      await new Promise((r) => setTimeout(r, 40));
      expect(forged).toBe(false);

      // 2. B marks A's message seen -> A receives chat:seen with seenAt
      const seenPromise = waitForEvent<{ roomId: string; messageId: string; seenAt: string }>(
        clientA,
        "chat:seen"
      );
      clientB.emit("chat:seen", { roomId, messageId: sentA.id });
      const seen = await seenPromise;
      expect(seen.roomId).toBe(roomId);
      expect(seen.messageId).toBe(sentA.id);
      expect(seen.seenAt).toBeTruthy();

      // 3. Stale roomId -> silently ignored
      let leaked = false;
      clientA.once("chat:seen", () => {
        leaked = true;
      });
      clientB.emit("chat:seen", { roomId: "wrong-room", messageId: sentA.id });
      await new Promise((r) => setTimeout(r, 40));
      expect(leaked).toBe(false);
    } finally {
      clientA.disconnect();
      clientB.disconnect();
    }
  });
});
