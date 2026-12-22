import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";
import { createStore } from "../helpers/store";

function runtime() {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  return { context, read: (name: string) => vm.runInContext(name, context) };
}

test("object refresh keeps snapshots, skips vanished IDs and resolves shared cache entries once per tick", () => {
  const { context, read } = runtime();
  const cache = read("$");
  const { Game } = context;
  const old = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const current = new Map([
    ["c", { id: "c" }],
    ["a", { id: "a" }],
  ]);
  const colony = { ref: "home", objects: old, nested: { part: old }, single: old[0] };
  let calls = 0;
  Game.getObjectById = (id: string) => {
    calls++;
    return current.get(id) ?? null;
  };
  cache.set(colony, "objects", () => old);
  cache.set(colony, "objects", () => assert.fail());
  assert.equal(calls, 0);
  Game.time++;
  cache.set(colony, "objects", () => assert.fail());
  cache.set(colony, "objects", () => assert.fail());
  assert.equal(calls, 3);
  assert.deepEqual(Array.from(colony.objects), [current.get("a"), current.get("c")]);
  assert.equal(colony.objects[0], current.get("a"));
  assert.notEqual(colony.objects[0], old[0]);
  cache.refreshObject(colony, "nested");
  cache.refresh(colony, "single");
  assert.equal(colony.nested.part[1], current.get("c"));
  assert.equal(colony.single, current.get("a"));
  assert.equal(old.length, 3);
  Game.time += 100;
  cache.set(colony, "objects", () => []);
  assert.equal(colony.objects.length, 0);
});

test("spawn projections agree with generated parts across energy limits, prefixes, suffixes and spawn groups", () => {
  const { context, read } = runtime();
  const Setup = read("CreepSetup");
  const { Overmind, WORK, MOVE, CARRY, HEAL } = context;
  const colony = { room: { energyCapacityAvailable: 0 } };
  Overmind.colonies.home = colony;
  Overmind.colonies.peer = { room: { energyCapacityAvailable: 1550 } };
  for (const proportionalPrefixSuffix of [false, true]) {
    for (const ordered of [false, true]) {
      const setup = new Setup("worker", {
        pattern: [WORK, MOVE, WORK],
        prefix: [CARRY],
        suffix: [MOVE],
        ordered,
        proportionalPrefixSuffix,
      });
      for (const energy of [0, 50, 100, 349, 350, 700, 1850, 12000]) {
        colony.room.energyCapacityAvailable = energy;
        const body = Array.from(setup.generateBody(energy));
        assert.ok(body.length <= 50);
        for (const part of [WORK, MOVE, CARRY, HEAL]) {
          assert.equal(setup.getBodyPotential(part, colony), body.filter((p) => p === part).length);
        }
      }
      const group = { room: colony.room, spawnGroup: { memory: { colonies: ["gone", "peer"] } } };
      assert.equal(
        setup.getBodyPotential(WORK, group),
        setup.generateBody(1550).filter((p: string) => p === WORK).length,
      );
      assert.deepEqual(Array.from(setup.generateBody(700)), [
        ...(proportionalPrefixSuffix ? [CARRY, CARRY] : [CARRY]),
        ...(ordered ? [WORK, WORK, MOVE, MOVE, WORK, WORK] : [WORK, MOVE, WORK, WORK, MOVE, WORK]),
        ...(proportionalPrefixSuffix ? [MOVE, MOVE] : [MOVE]),
      ]);
    }
  }
});

test("replacement counts use the two shortest spawn distances and retain spawning and newborn creeps", () => {
  const { read } = runtime();
  const overlord = Object.assign(Object.create(read("Overlord").prototype), {
    initializer: {},
    colony: { state: { isIncubating: true }, spawnGroup: { stats: { avgDistance: 10 } } },
    spawnGroup: { memory: { distances: { far: 800, a: 30, b: 20, c: 20 } } },
    creepUsageReport: {},
    priority: 2,
  });
  const make = (ticksToLive?: number, spawning = false) => ({
    body: ["move", "move"],
    ticksToLive,
    spawning,
  });
  const members = [make(76), make(77), make(), make(1, true), make(500)];
  overlord._creeps = { worker: members };
  assert.deepEqual(Array.from(overlord.lifetimeFilter(members)), members.slice(1));
  overlord.wishlist(0, { role: "worker" });
  assert.equal(overlord.creepUsageReport.worker[0], 4);
  overlord.initializer.waypoints = [];
  overlord.wishlist(0, { role: "worker" });
  assert.equal(overlord.creepUsageReport.worker[0], 2);
  overlord.wishlist(0, { role: "worker" }, { noLifetimeFilter: true });
  assert.equal(overlord.creepUsageReport.worker[0], 5);
});

test("boost requests drop completed entries in place and action conflicts include both rangedHeal pipelines", () => {
  const { context, read } = runtime();
  const requests = ["UH", "LO", "UH", "KO"];
  const memory = { O: "guard", needBoosts: requests };
  context.Overmind.overlords.guard = {};
  const unit = Object.assign(Object.create(read("Zerg").prototype), {
    memory,
    ticksToLive: 1200,
    lifetime: 1500,
    actionLog: { attack: true },
    creep: {
      id: "guard",
      body: [{ type: "attack", boost: "UH" }, { type: "heal" }, { type: "ranged_attack" }],
    },
  });
  assert.equal(unit.needsBoosts, false);
  unit.ticksToLive = 1400;
  assert.equal(unit.needsBoosts, true);
  assert.equal(memory.needBoosts, requests);
  assert.deepEqual(requests, ["LO", "KO"]);
  assert.deepEqual({ ...unit.getNeededBoosts() }, { LO: 30, KO: 30 });
  assert.equal(unit.canExecute("rangedHeal"), false);
  assert.equal(unit.canExecute("rangedAttack"), true);
  unit.actionLog = { rangedAttack: true };
  assert.equal(unit.canExecute("rangedHeal"), false);
  assert.equal(unit.canExecute("heal"), true);
  unit.actionLog = { move: true };
  assert.equal(unit.canExecute("move"), false);
  assert.equal(unit.canExecute("heal"), true);
});

test("combat estimates preserve damaged parts, distinct WORK effects and intended boosts", () => {
  const { read } = runtime();
  const intel = read("CombatIntel");
  const part = (type: string, boost?: string, hits = 100) => ({ type, boost, hits });
  const body = [
    part("attack", "UH"),
    part("attack", "XUH2O", 0),
    part("ranged_attack"),
    part("heal", "LO"),
    part("work", "XLH2O"),
    part("work", "ZH"),
    part("carry"),
    part("tough", "XGHO2"),
  ];
  const unit = { my: true, body, memory: { needBoosts: ["XKHO2", "KO", "KH", "XLHO2"] } };
  assert.deepEqual(
    { ...intel.getCombatPotentials([unit]) },
    { attack: 2, ranged: 1, heal: 2, dismantle: 2 },
  );
  assert.equal(intel.getRepairPotential(unit), 2);
  assert.equal(intel.minimumDamageTakenMultiplier(unit), 0.3);
  const planned = { my: true, body, memory: unit.memory };
  assert.deepEqual(
    { ...intel.getMyCombatPotentials([{ creep: planned }]) },
    { attack: 2, ranged: 4, heal: 2, dismantle: 2 },
  );
  assert.equal(intel.getCarryPotential(planned, true), 2);
  assert.equal(intel.getHealPotential({ my: false, body: [part("heal")] }, true), 1);
});

test("safety refresh tracks visibility, safe mode, boosted hostiles and claimers across ticks", () => {
  const { context, read } = runtime();
  const { Game, Memory, RoomIntel, FIND_HOSTILE_CREEPS } = context;
  const claimers = read("getRoomClaimingPlayerHostiles");
  let checks = 0;
  const player = {
    owner: { username: "enemy" },
    body: [{ type: "attack", boost: "UH", hits: 100 }],
    getActiveBodyparts: () => {
      checks++;
      return 1;
    },
  };
  const room = (Game.rooms.W2N1 = {
    instantaneousThreatLevel: 0,
    name: "W2N1",
    controller: { my: true, safeMode: 0 },
    find: (type: number) => (type === FIND_HOSTILE_CREEPS ? [player] : []),
  });
  RoomIntel.recordSafety(room.name);
  const safety = Memory.rooms.W2N1.f;
  assert.equal(room.instantaneousThreatLevel, 1);
  assert.equal(safety.nb, 1);
  assert.equal(safety.c.a, 2);
  assert.equal(claimers(room).length, 1);
  assert.equal(claimers(room).length, 1);
  assert.equal(checks, 1);
  Game.time++;
  room.controller.safeMode = 10;
  player.body[0].boost = "";
  RoomIntel.recordSafety(room.name);
  assert.equal(room.instantaneousThreatLevel, 0);
  assert.equal(safety.nb, 0);
  assert.equal(safety.c.a, 1);
  assert.equal(safety.u, 2);
  claimers(room);
  assert.equal(checks, 2);
  Game.time++;
  delete Game.rooms.W2N1;
  RoomIntel.recordSafety("W2N1");
  assert.equal(safety.v, 1);
});

test("healing estimates keep self, adjacent and ranged contributions distinct", () => {
  const { context, read } = runtime();
  const intel = read("CombatIntel");
  const room = { name: "W1N1", find: () => healers };
  const healer = (range: number) => ({
    room,
    body: [{ type: "heal", hits: 100 }],
    pos: { getRangeTo: () => range },
  });
  const healers: ReturnType<typeof healer>[] = [0, 1, 2, 3, 4].map(healer);
  assert.equal(
    intel.maxHostileHealingTo(healers[0]),
    3 * context.HEAL_POWER + 2 * context.RANGED_HEAL_POWER,
  );
  assert.equal(intel.maxFriendlyHealingTo(healers[0]), 5 * context.HEAL_POWER);
});

test("range queries preserve column order, wall and edge exclusions and path tie candidates", () => {
  const { context, read } = runtime();
  const { Game, RoomPosition, TERRAIN_MASK_WALL } = context;
  const pos = new RoomPosition(1, 1, "W2N1");
  Game.map.getRoomTerrain = () => ({
    get: (x: number, y: number) => (x === 1 && y === 2 ? TERRAIN_MASK_WALL : 0),
  });
  const ring = read("roomPositionGetPositionsAtRange");
  const points = (tiles: RoomPosition[]) => Array.from(tiles, (p) => [p.x, p.y]);
  assert.deepEqual(points(ring(pos, 1)), [
    [2, 1],
    [2, 2],
  ]);
  assert.deepEqual(points(ring(pos, 0)), [[1, 1]]);
  assert.deepEqual(points(ring(pos, 1, true, true)), [
    [0, 0],
    [0, 1],
    [0, 2],
    [1, 0],
    [1, 2],
    [2, 0],
    [2, 1],
    [2, 2],
  ]);
  const near = read("roomPositionFindClosestByRangeThenPath");
  const candidates = [{ range: 4 }, { range: 2 }, { range: 3 }, { range: 2 }];
  let calls = 0;
  pos.getRangeTo = (candidate: { range: number }) => {
    calls++;
    return candidate.range;
  };
  pos.findClosestByPath = (ties: unknown[]) => {
    assert.deepEqual(Array.from(ties), [candidates[1], candidates[3]]);
    return ties[1];
  };
  assert.equal(near(pos, candidates), candidates[3]);
  assert.equal(calls, candidates.length);
});

test("movement weight responds to changed loads, boosted MOVE and unweighted CARRY parts", () => {
  const { read } = runtime();
  const weight = read("getCreepWeightInfo");
  let used = 0;
  const unit = {
    body: [{ type: "move", boost: "ZO" }, { type: "work" }, { type: "carry" }, { type: "carry" }],
    store: { getUsedCapacity: () => used, getCapacity: () => 100 },
  };
  assert.deepEqual({ ...weight(unit) }, { move: 2, weighted: 1, carry: 2 });
  used = 1;
  assert.deepEqual({ ...weight(unit) }, { move: 2, weighted: 2, carry: 2 });
  used = 100;
  assert.deepEqual({ ...weight(unit) }, { move: 2, weighted: 3, carry: 2 });
  assert.deepEqual({ ...weight(unit, false) }, { move: 2, weighted: 3 });
});

test("asset totals include manager and queen cargo and retain zero resources without mutating stores", () => {
  const { read } = runtime();
  const roles = read("Roles");
  const storage = { store: { energy: 50, H: 1 } };
  const colony = Object.assign(Object.create(read("Colony").prototype), {
    storage,
    terminal: { store: { H: 12 } },
    labs: [{ store: { energy: 10, O: 5 } }],
    creepsByRole: {
      [roles.manager]: [{ store: { H: 3 } }],
      [roles.queen]: [{ store: { energy: 5 } }],
    },
  });
  const assets = colony.computeAssets();
  assert.equal(assets.energy, 65);
  assert.equal(assets.H, 16);
  assert.equal(assets.O, 5);
  assert.equal(assets.Z, 0);
  assert.deepEqual(storage.store, { energy: 50, H: 1 });
});

test("quick GC depends on heap pressure while explicit full collection and missing metrics still work", () => {
  const { context, read } = runtime();
  const mem = read("Mem");
  const calls: boolean[] = [];
  context.gc = (quick: boolean) => calls.push(quick);
  const heap = { used_heap_size: 25, externally_allocated_size: 24, heap_size_limit: 100 };
  context.Game.cpu.getHeapStatistics = () => heap;
  mem.garbageCollect(true);
  assert.equal(calls.length, 0);
  mem.garbageCollect(false);
  heap.externally_allocated_size++;
  mem.garbageCollect(true);
  delete context.Game.cpu.getHeapStatistics;
  mem.garbageCollect(true);
  delete context.gc;
  mem.garbageCollect(true);
  assert.deepEqual(calls, [false, true, true]);
});

test("overlord dispatch preserves pre-init order, method receiver, suspension, profiling and exceptions", () => {
  const { context } = runtime();
  const { Overmind, Game } = context;
  const events: string[] = [];
  let time = 0;
  Game.cpu.getUsed = () => ++time;
  const job = {
    ref: "mine",
    memory: { S: { cpu: 0 } },
    profilingActive: true,
    isSuspended: false,
    preInit() {
      events.push("pre");
    },
    init() {
      assert.equal(this, job);
      events.push("init");
    },
    run() {
      events.push("run");
      throw new Error("expected");
    },
  };
  const os = Overmind.overseer;
  os.runOverlord(job, "init");
  os.runOverlord(job, "run");
  job.isSuspended = true;
  os.runOverlord(job, "init");
  assert.deepEqual(events, ["pre", "init", "run"]);
  assert.equal(job.memory.S.cpu, 2);
  assert.equal(Overmind.exceptions.length, 1);
  assert.match(Overmind.exceptions[0].name, /mine.run/);
  job.isSuspended = false;
  job.profilingActive = false;
  os.runOverlord(job, "init");
  assert.equal(time, 4);
  assert.equal(events.length, 5);
});

test("cached paths reuse only identical goals and keep the position recorded for pushes", () => {
  const { context, read } = runtime();
  const movement = read("Movement");
  const pos = new context.RoomPosition(0, 20, "W1N1");
  const data = { state: [1, 20, 1, 3, 0, 20, "W1N1", 0, 20] };
  const state = movement.deserializeState(data, pos);
  assert.equal(state.destination, pos);
  const moved = movement.deserializeState(data, new context.RoomPosition(0, 20, "W2N1"));
  assert.equal(moved.destination.roomName, "W1N1");
  assert.equal(moved.destination.x, 0);
  movement.serializeState({ pos }, pos, state, data, { x: 0, y: 21 });
  assert.deepEqual(Array.from(data.state), [0, 20, 1, 3, 0, 20, "W1N1", 0, 21]);
  movement.updateStateNextCoord(data, { x: 1, y: 21 });
  assert.deepEqual(Array.from(data.state).slice(-2), [1, 21]);
});

test("predicted positions are used only after a successful move and never bypass blocking", () => {
  const { context, read } = runtime();
  const zerg = Object.create(read("Zerg").prototype);
  const pos = new context.RoomPosition(49, 17, "W1N1");
  const next = new context.RoomPosition(0, 17, "W0N1");
  const calls: number[] = [];
  let result = context.ERR_TIRED;
  Object.assign(zerg, {
    pos,
    nextPos: pos,
    actionLog: {},
    creep: {
      move(direction: number) {
        calls.push(direction);
        return result;
      },
    },
  });
  assert.equal(zerg.move(context.RIGHT, false, next), context.ERR_TIRED);
  assert.equal(zerg.nextPos, pos);
  assert.equal(zerg.actionLog.move, undefined);
  result = context.OK;
  zerg.blockMovement = true;
  assert.equal(zerg.move(context.RIGHT, false, next), context.ERR_BUSY);
  assert.equal(zerg.nextPos, pos);
  // Keep the existing force handling separate from the prediction optimization.
  assert.equal(zerg.move(context.RIGHT, true, next), context.ERR_BUSY);
  zerg.blockMovement = false;
  assert.equal(zerg.move(context.RIGHT, false, next), context.OK);
  assert.equal(zerg.nextPos, next);
  assert.equal(zerg.actionLog.move, true);
  assert.deepEqual(calls, [context.RIGHT, context.RIGHT]);
});

test("transferAll preserves resource order, skipped energy and full storage across ticks", () => {
  const { context, read } = runtime();
  const { Game, Overmind, RoomPosition } = context;
  const { Zerg, TaskTransferAll } = read("({Zerg,TaskTransferAll})");
  const storage = {
    id: "storage",
    pos: new RoomPosition(12, 12, "E37N46"),
    store: createStore({ energy: 900 }, 1000),
  };
  let lookups = 0;
  Game.getObjectById = () => {
    lookups++;
    return storage;
  };
  const delivered: string[] = [];
  const truck = (Overmind.zerg.truck = Object.assign(Object.create(Zerg.prototype), {
    name: "truck",
    store: createStore({ energy: 100, H: 0, O: 20 }, 500),
    transfer(target: unknown, resource: string) {
      assert.equal(target, storage);
      delivered.push(resource);
      return context.OK;
    },
  }));
  for (const skipEnergy of [false, true]) {
    const task = new TaskTransferAll(storage, skipEnergy);
    task.creep = truck;
    assert.equal(task.isValidTask(), true);
    assert.equal(task.isValidTarget(), true);
    assert.equal(task.work(), context.OK);
  }
  assert.deepEqual(delivered, ["energy", "O"]);
  assert.equal(lookups, 1);
  Game.time++;
  truck.store.O = 0;
  storage.store.energy = 1000;
  const task = new TaskTransferAll(storage, true);
  task.creep = truck;
  assert.equal(task.isValidTask(), false);
  assert.equal(task.isValidTarget(), false);
  assert.equal(lookups, 2);
});
