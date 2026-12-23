import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerChatHandlers } from "../src/socket/chatHandlers";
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
      registerChatHandlers(io, socket, matchmaker);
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

      // 6. Spoofed roomId is ignored (never delivered to B)
      let leaked = false;
      clientB.once("chat:message", () => {
        leaked = true;
      });
      clientA.emit("chat:message", {
        roomId: "not-my-room",
        tempId: "tmp-3",
        text: "spoof attempt",
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(leaked).toBe(false);

      // 7. Skip ends room for both and re-queues caller
      const endedAPromise = waitForEvent<{ reason: string }>(clientA, "chat:ended");
      const endedBPromise = waitForEvent<{ reason: string }>(clientB, "chat:ended");
      const requeuePromise = waitForEvent(clientA, "queue:waiting");
      clientA.emit("chat:skip", { roomId: matchA.roomId });
      const [endedA, endedB] = await Promise.all([endedAPromise, endedBPromise]);
      await requeuePromise;

      expect(endedA.reason).toBe("you_left");
      expect(endedB.reason).toBe("stranger_left");
    } finally {
      clientA.disconnect();
      clientB.disconnect();
    }
  });
});
