import { describe, expect, it } from "vitest";
import { Matchmaker } from "../src/socket/matchmaker";

describe("Matchmaker", () => {
  it("queues the first visitor and pairs the second into a unique room", () => {
    const mm = new Matchmaker();

    const first = mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" });
    expect(first).toEqual({ status: "waiting" });
    expect(mm.getStats()).toEqual({ queueSize: 1, activeRooms: 0 });

    const second = mm.enqueue({ socketId: "s2", deviceId: "d2", language: "any" });
    expect(second.status).toBe("matched");
    if (second.status === "matched") {
      expect(second.room.roomId).toBeTruthy();
      expect(second.room.a.deviceId).toBe("d1");
      expect(second.room.b.deviceId).toBe("d2");
    }
    expect(mm.getStats()).toEqual({ queueSize: 0, activeRooms: 1 });
  });

  it("never self-matches the same deviceId across multiple tabs", () => {
    const mm = new Matchmaker();

    mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" });
    const secondTab = mm.enqueue({ socketId: "s2", deviceId: "d1", language: "any" });

    expect(secondTab).toEqual({ status: "waiting" });
    expect(mm.getStats()).toEqual({ queueSize: 2, activeRooms: 0 });
  });

  it("ignores duplicate enqueue calls for the same socket", () => {
    const mm = new Matchmaker();

    mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" });
    const duplicate = mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" });

    expect(duplicate).toEqual({ status: "waiting" });
    expect(mm.getStats().queueSize).toBe(1);
  });

  it("returns already_in_room if a socket or another tab of the same device tries to enqueue while chatting", () => {
    const mm = new Matchmaker();

    mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" });
    mm.enqueue({ socketId: "s2", deviceId: "d2", language: "any" });

    const again = mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" });
    expect(again.status).toBe("already_in_room");

    const secondTab = mm.enqueue({ socketId: "s3", deviceId: "d1", language: "any" });
    expect(secondTab.status).toBe("already_in_room");

    expect(mm.getStats()).toEqual({ queueSize: 0, activeRooms: 1 });
  });

  it("respects block pairs and matches unblocked visitors in FIFO order", () => {
    const mm = new Matchmaker();
    const isBlocked = (a: string, b: string) =>
      (a === "d1" && b === "d2") || (a === "d2" && b === "d1");

    mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" }, isBlocked);
    mm.enqueue({ socketId: "s2", deviceId: "d2", language: "any" }, isBlocked);
    expect(mm.getStats()).toEqual({ queueSize: 2, activeRooms: 0 });

    // d3 should pair with d1 first (FIFO: d1 waited longer than d2)
    const third = mm.enqueue({ socketId: "s3", deviceId: "d3", language: "any" }, isBlocked);
    expect(third.status).toBe("matched");
    if (third.status === "matched") {
      expect(third.room.a.deviceId).toBe("d1");
      expect(third.room.b.deviceId).toBe("d3");
    }
    expect(mm.getStats()).toEqual({ queueSize: 1, activeRooms: 1 });
  });

  it("respects language compatibility (any matches all)", () => {
    const mm = new Matchmaker();

    mm.enqueue({ socketId: "s1", deviceId: "d1", language: "bn" });
    const enWait = mm.enqueue({ socketId: "s2", deviceId: "d2", language: "en" });
    expect(enWait).toEqual({ status: "waiting" });

    const anyMatchesBn = mm.enqueue({ socketId: "s3", deviceId: "d3", language: "any" });
    expect(anyMatchesBn.status).toBe("matched");
    if (anyMatchesBn.status === "matched") {
      expect(anyMatchesBn.room.a.deviceId).toBe("d1");
      expect(anyMatchesBn.room.b.deviceId).toBe("d3");
    }
  });

  it("cleans up queue and active room cleanly on leave and disconnect", () => {
    const mm = new Matchmaker();

    mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" });
    expect(mm.leaveQueue("s1")).toBe(true);
    expect(mm.leaveQueue("s1")).toBe(false);
    expect(mm.getStats().queueSize).toBe(0);

    mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" });
    mm.enqueue({ socketId: "s2", deviceId: "d2", language: "any" });
    expect(mm.getPartner("s1")?.socketId).toBe("s2");

    const ended = mm.handleDisconnect("s1");
    expect(ended?.partner.socketId).toBe("s2");
    expect(mm.getRoomBySocket("s1")).toBeUndefined();
    expect(mm.getRoomBySocket("s2")).toBeUndefined();
    expect(mm.getStats()).toEqual({ queueSize: 0, activeRooms: 0 });
  });

  it("does not hijack a live room unless forceReplace is true, then hands off cleanly", () => {
    const mm = new Matchmaker();

    mm.enqueue({ socketId: "s1", deviceId: "d1", language: "any" });
    mm.enqueue({ socketId: "s2", deviceId: "d2", language: "any" });

    // A second tab (without forceReplace) must NOT steal the live room from s1
    expect(mm.resumeRoomForDevice("d1", "s1-tab2")).toBeNull();
    expect(mm.getRoomBySocket("s1")).toBeTruthy();

    // Genuine reconnect (forceReplace: true) before s1 timed out hands off cleanly
    const resumed = mm.resumeRoomForDevice("d1", "s1-new", { forceReplace: true });
    expect(resumed).not.toBeNull();
    expect(resumed?.replacedSocketId).toBe("s1");
    expect(mm.getRoomBySocket("s1")).toBeUndefined();
    expect(mm.getRoomBySocket("s1-new")?.roomId).toBe(resumed?.room.roomId);

    // Delayed disconnect of the old socket must NOT affect the room
    expect(mm.holdRoomForReconnect("s1")).toBeNull();
    expect(mm.getRoomBySocket("s1-new")?.roomId).toBe(resumed?.room.roomId);
    expect(mm.getRoomBySocket("s2")?.roomId).toBe(resumed?.room.roomId);
  });
});
