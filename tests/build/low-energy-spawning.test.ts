import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";

test.each(["E37N46", "E38N46"])(
  "%s restores two haulers and active mines ahead of outpost defense below reserve",
  (home) => {
    const { context } = loadBundle(path.resolve("dist/main.js"));
    const {
      Colony,
      UpgradeSite,
      Hatchery,
      TransportOverlord,
      MiningOverlord,
      OverlordPriority,
      Pathing,
    } = vm.runInContext(
      "({Colony, UpgradeSite, Hatchery, TransportOverlord, MiningOverlord, OverlordPriority, Pathing})",
      context,
    );
    Pathing.distance = () => 0;
    const remote = home === "E37N46" ? "E37N47" : "E38N45";
    const room = { name: home, energyCapacityAvailable: home === "E37N46" ? 2300 : 5600 };
    const reserve = home === "E37N46" ? 5000 : 11200;
    const colony = Object.assign(Object.create(Colony.prototype), {
      name: home,
      room,
      storage: { store: { energy: reserve - 1 } },
      roomNames: [home, remote],
      memory: { outposts: { [remote]: { active: true } } },
      state: {},
      roomPlanner: { roadPlanner: { roadCoverage: 1 } },
      upgradeSite: Object.assign(Object.create(UpgradeSite.prototype), { room }),
    });
    const hatchery = Object.assign(Object.create(Hatchery.prototype), {
      colony,
      canSpawn: () => true,
      generateProtoCreep: (setup: { role: string }) => ({ name: setup.role, body: ["move"] }),
    });
    colony.hatchery = hatchery;
    const base = { colony, initializer: {}, memory: {}, creepUsageReport: {} };
    const priorities = OverlordPriority.ownedRoom;
    const hauling = Object.assign(Object.create(TransportOverlord.prototype), base, {
      priority: priorities.transport,
      neededTransportPower: () => 0,
    });
    Object.defineProperty(hauling, "ruinOrders", { value: [] });
    const mine = Object.assign(Object.create(MiningOverlord.prototype), base, {
      priority: OverlordPriority.remoteRoom.mine,
      pos: { roomName: remote },
      minersNeeded: 1,
      setup: { role: "drone" },
      _creeps: {},
      registerEnergyRequests() {},
    });
    const truck = {
      body: Array(45).fill({ type: "carry" }),
      bodypartCounts: { carry: 30 },
      ticksToLive: 900,
      spawning: false,
    };
    function queue(trucks: (typeof truck)[]) {
      const result: string[] = [];
      hatchery.productionPriorities = [];
      hatchery.productionQueue = {};
      hatchery.spawnCreep = (creep: { name: string }) => {
        result.push(creep.name);
        return 0;
      };
      hatchery.enqueue({
        priority: priorities.work,
        setup: { role: "worker" },
        overlord: { colony },
      });
      hatchery.enqueue({
        priority: OverlordPriority.outpostDefense.outpostDefense,
        setup: { role: "defender" },
        overlord: { colony },
      });
      hauling.transporters = trucks;
      hauling._creeps = { transport: trucks };
      mine.init();
      hauling.init();
      while (
        hatchery.productionPriorities.some((p: number) => hatchery.productionQueue[p].length)
      ) {
        assert.equal(hatchery.spawnHighestPriorityCreep(), 0);
      }
      return result;
    }
    assert.deepEqual(queue([truck]), ["transport", "drone", "worker", "defender"]);
    assert.deepEqual(queue([]), ["transport", "drone", "worker", "defender"]);
    assert.deepEqual(queue([truck, { ...truck, ticksToLive: 1 }]), [
      "transport",
      "drone",
      "worker",
      "defender",
    ]);
    hauling.neededTransportPower = () => 60;
    assert.deepEqual(queue([truck, { ...truck, spawning: true, ticksToLive: 0 }]), [
      "drone",
      "worker",
      "transport",
      "defender",
    ]);
    colony.memory.outposts[remote].active = false;
    assert.deepEqual(queue([truck]), ["transport", "worker", "defender", "drone"]);
    colony.memory.outposts[remote].active = true;
    mine.room = { controller: { reservation: { username: "someone-else" } } };
    assert.deepEqual(queue([truck]), ["transport", "worker", "defender"]);
    mine.room = undefined;
    hauling.neededTransportPower = () => 30;
    for (const [roomName, shard, energy] of [
      [home, "shard3", reserve],
      [home, "shard2", 0],
      ["E39N46", "shard3", 0],
    ] as const) {
      colony.name = roomName;
      context.Game.shard.name = shard;
      colony.storage.store.energy = energy;
      assert.deepEqual(queue([truck]), ["worker", "transport", "defender", "drone"]);
    }
  },
);
