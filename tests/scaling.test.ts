import { describe, expect, it } from "vitest";
import { FriendRegistry, type FriendStore } from "../src/socket/friendHandlers";
import { BlockRegistry, type SafetyStore } from "../src/socket/safetyHandlers";

describe("BlockRegistry lazy loading and eviction", () => {
  it("loads blocks for a single device and evicts only when both sides are offline", async () => {
    const registry = new BlockRegistry();
    const store: Pick<SafetyStore, "listBlocksForDevice"> = {
      async listBlocksForDevice(deviceId) {
        if (deviceId === "dev-a") {
          return [{ blockerId: "dev-a", blockedId: "dev-b" }];
        }
        return [];
      },
    };

    await registry.loadForDevice("dev-a", store);
    expect(registry.isBlocked("dev-a", "dev-b")).toBe(true);
    expect(registry.size).toBe(1);

    // If dev-b is still online, pair stays in memory so dev-b cannot match dev-a
    registry.evictDevice("dev-a", (id) => id === "dev-b");
    expect(registry.isBlocked("dev-a", "dev-b")).toBe(true);
    expect(registry.size).toBe(1);

    // Once both sides are offline, pair is evicted cleanly
    registry.evictDevice("dev-b", () => false);
    expect(registry.isBlocked("dev-a", "dev-b")).toBe(false);
    expect(registry.size).toBe(0);
  });
});

describe("FriendRegistry lazy loading and eviction", () => {
  it("loads friendships for a single device and evicts only when both sides are offline", async () => {
    const registry = new FriendRegistry();
    const store: FriendStore = {
      async upsertFriendship(deviceAId, deviceBId) {
        return { id: "fr-1", deviceAId, deviceBId };
      },
      async findFriendshipById() {
        return null;
      },
      async listFriendshipsForDevice(deviceId) {
        if (deviceId === "dev-a") {
          return [{ id: "fr-1", deviceAId: "dev-a", deviceBId: "dev-b" }];
        }
        return [];
      },
    };

    await registry.loadForDevice("dev-a", store);
    expect(registry.areFriends("dev-a", "dev-b")).toBe(true);

    // Peer still online → retained
    registry.evictDevice("dev-a", (id) => id === "dev-b");
    expect(registry.areFriends("dev-a", "dev-b")).toBe(true);

    // Both offline → evicted
    registry.evictDevice("dev-b", () => false);
    expect(registry.areFriends("dev-a", "dev-b")).toBe(false);
    expect(registry.getFriendshipsForDevice("dev-a")).toEqual([]);
  });
});
