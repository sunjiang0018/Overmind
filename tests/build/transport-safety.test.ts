import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";
import { createStore } from "../helpers/store";
import type { TestScope } from "../helpers/types";

function scenario() {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  const { LogisticsNetwork, TransportOverlord, Zerg, Tasks, Movement } = vm.runInContext(
    "({LogisticsNetwork, TransportOverlord, Zerg, Tasks, Movement})",
    context,
  );
  const { Game, RoomPosition, Pathing } = context;
  const home = "E38N46";
  const pos = (x: number, y: number, name = home) => new RoomPosition(x, y, name);
  Object.assign(RoomPosition.prototype, {
    isEqualTo(p: RoomPosition) {
      return this.getRangeTo(p) === 0;
    },
    isNearTo(p: RoomPosition) {
      return this.getRangeTo(p) <= 1;
    },
    getRangeTo(p: RoomPosition) {
      return this.roomName === p.roomName
        ? Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y))
        : Infinity;
    },
    getDirectionTo(p: RoomPosition) {
      return p.x < this.x ? context.LEFT : context.RIGHT;
    },
  });
  const room = (Game.rooms[home] = { name: home, find: () => [], memory: {} });
  const storage = {
    id: "storage",
    room,
    pos: pos(33, 18),
    store: createStore({ energy: 20000 }, 100000),
  };
  const battery = {
    id: "battery",
    structureType: context.STRUCTURE_CONTAINER,
    room,
    pos: pos(32, 13),
    store: createStore({ energy: 400 }, 2000),
  };
  const objects: TestScope = { battery, storage };
  Game.getObjectById = (id: string) => objects[id] ?? null;
  Game.map.getRoomLinearDistance = () => 1;
  Pathing.distance = () => 5;
  const colony: TestScope = {
    name: home,
    room,
    memory: {},
    storage,
    overlords: {},
    upgradeSite: { battery },
    hatchery: { batteries: [] },
  };
  const network = (colony.logisticsNetwork = new LogisticsNetwork(colony));
  function truck(name: string) {
    const creep = (Game.creeps[name] = {
      name,
      id: name,
      room,
      memory: { role: "transport", C: home, task: null },
      pos: pos(32, 19),
      store: createStore({ energy: 0 }, 1600),
      ticksToLive: 1000,
      body: Array.from({ length: 48 }, (_, i) => ({ type: i < 32 ? context.CARRY : context.MOVE })),
      transfer: () => context.OK,
      withdraw: () => context.OK,
    });
    return new Zerg(creep);
  }
  const first = truck("transport_9"),
    next = truck("transport_6");
  const logistics = (colony.overlords.logistics = Object.assign(
    Object.create(TransportOverlord.prototype),
    {
      colony,
      transporters: [first, next],
    },
  ));
  const tick = () => {
    Game.time++;
    first.refresh();
    next.refresh();
    network.refresh();
    network.requestInput(battery);
  };
  tick();
  const remaining = () => network.predictedRequestAmount(next, network.requests[0]);
  return {
    context,
    Game,
    Movement,
    Pathing,
    first,
    next,
    network,
    colony,
    logistics,
    storage,
    battery,
    Tasks,
    pos,
    tick,
    remaining,
  };
}

test("a battery delivery stays reserved from assignment through both delayed store updates", () => {
  const { first, next, logistics, network, remaining, tick, pos, battery } = scenario();
  assert.equal(remaining(), 1600);
  assert.ok(network.resourceChangeRate(next, network.requests[0]) > 0);
  logistics.handleSmolTransporter(first);
  assert.equal(first.task.name, "withdraw");
  assert.equal(first.task.data.amount, 1600);
  assert.equal(first.task.parent.target, battery);
  assert.equal(remaining(), 0);
  assert.equal(network.resourceChangeRate(next, network.requests[0]), -Infinity);
  tick();
  assert.equal(remaining(), 0);
  assert.equal(first.run(), 0);
  assert.equal(first.task.name, "transfer");
  assert.equal(first.store.energy, 0);
  assert.equal(remaining(), 0);
  const delivery = first.task;
  first.task = null;
  assert.equal(remaining(), 1600);
  first.task = delivery;
  first.creep.store.energy = 1600;
  first.creep.pos = pos(32, 14);
  tick();
  assert.equal(remaining(), 0);
  assert.equal(first.run(), 0);
  assert.equal(first.task, null);
  assert.equal(remaining(), 0);
  first.creep.store.energy = 0;
  tick();
  assert.equal(remaining(), 1600);
});

test("reserve only deliverable energy and release canceled, unrelated or unfunded pickups", () => {
  const { Tasks, first, next, remaining, storage, battery, logistics, network } = scenario();
  first.store.energy = 300;
  first.task = Tasks.transfer(battery, "energy", 700).fork(Tasks.withdraw(storage, "energy", 600));
  assert.equal(remaining(), 900);
  assert.equal(network.predictedRequestAmount(first, network.requests[0], [0, first.pos]), 1600);
  storage.store.energy = 0;
  assert.equal(remaining(), 1600);
  first.task = Tasks.transfer(battery).fork(Tasks.withdraw(storage, "energy", 600));
  assert.equal(remaining(), 1300);
  storage.store.energy = 5000;
  first.task = Tasks.transfer(battery, "H").fork(Tasks.withdraw(storage, "H", 200));
  assert.equal(remaining(), 1600);
  first.task = Tasks.transfer(storage, "energy");
  assert.equal(remaining(), 1600);
  first.task = null;
  assert.equal(remaining(), 1600);
  network.requests[0].amount = 1200;
  logistics.handleSmolTransporter(first);
  assert.equal(first.task.data.amount, 900);
  assert.equal(remaining(), 0);
  first.task = null;
  assert.equal(network.predictedRequestAmount(next, network.requests[0]), 1200);
});

function mineScenario() {
  const state = scenario();
  const { network, Pathing, pos } = state;
  const box = {
    id: "mine",
    pos: pos(38, 11, "E38N45"),
    store: createStore({ energy: 2000 }, 2000),
  };
  const mine = {
    container: box,
    homeDistance: 45,
    stock: {
      stored: 2000,
      capacity: 2000,
      dropped: 0,
      sourceEnergy: 3000,
      sourceCapacity: 3000,
      regeneration: 200,
      harvestRate: 10,
    },
  };
  network.requestOutput(box, { mine, multiplier: 100 });
  Pathing.distance = (_: RoomPosition, dest: RoomPosition) => (dest === box.pos ? 43 : 5);
  return { ...state, mine };
}

test("the last idle capped truck serves open batteries before remote mines, without overriding other work", () => {
  const { first, next, network, logistics, battery, colony, Tasks, storage, Game } = mineScenario();
  const [input, remote] = network.requests;
  assert.equal(network.bestDispatch(first).request, remote);
  logistics.handleSmolTransporter(first);
  assert.equal(first.task.name, "collectMine");
  first.task = null;
  next.task = Tasks.transfer(storage);
  logistics.handleSmolTransporter(first);
  assert.equal(first.task.parent.target, battery);
  first.task = null;
  colony.hatchery.batteries = [battery];
  colony.upgradeSite.battery = undefined;
  assert.equal(network.bestDispatch(first, true).request, input);
  next.task = Tasks.transfer(battery).fork(Tasks.withdraw(storage, "energy", 1600));
  network.invalidateCache(next, input);
  assert.equal(network.bestDispatch(first, true).request, remote);
  next.task = Tasks.transfer(storage);
  network.invalidateCache(next, input);
  Game.shard.name = "shard1";
  logistics.handleSmolTransporter(first);
  assert.equal(first.task.name, "collectMine");
  first.task = null;
  const urgent = { ...input, id: "defense", target: storage, multiplier: 10000 };
  network.requests.push(urgent);
  assert.equal(network.bestDispatch(first, true).request, urgent);
});

test("remote trips protect the last few ticks of life, including extra pickups and mine waiting", () => {
  const { first, network, mine, pos } = mineScenario();
  first.ticksToLive = 93;
  assert.equal(network.mineChoice(first, mine), undefined);
  first.ticksToLive = 95;
  assert.equal(network.mineChoice(first, mine), undefined);
  first.ticksToLive = 96;
  assert.equal(network.mineChoice(first, mine).dQ, 1600);
  first.store.energy = 100;
  // Recovery uses an independent range-based estimate before scoring the mine.
  first.ticksToLive = 102;
  assert.equal(network.nextEnergyPickup(first), undefined);
  first.ticksToLive = 103;
  assert.equal(network.nextEnergyPickup(first).target, mine.container);
  first.ticksToLive = 93;
  assert.equal(network.mineChoice(first, mine, true), undefined);
  mine.container.pos = pos(38, 11);
  assert.equal(network.mineChoice(first, mine, true).dQ, 1500);
  mine.container.pos = pos(38, 11, "E38N45");
  mine.stock.stored = 1500;
  mine.stock.harvestRate = 20;
  first.ticksToLive = 55;
  assert.equal(network.mineWaitTime(first, mine.container, 1600), 0);
  first.ticksToLive = 70;
  assert.ok(network.mineWaitTime(first, mine.container, 1600) > 0);
});

test("a cached crossing avoids a newly blocked keeper tile with the real path cursor", () => {
  const { first, Game, context, Movement, pos, Pathing, storage, Tasks } = scenario();
  const roomName = "E36N46",
    dest = pos(31, 18, "E37N46");
  const lair = {
    id: "lair",
    structureType: context.STRUCTURE_KEEPER_LAIR,
    pos: pos(38, 43, roomName),
    ticksToSpawn: 11,
  };
  const hostiles: unknown[] = [];
  const room = (Game.rooms[roomName] = {
    name: roomName,
    memory: {},
    find(type: number) {
      if (type === context.FIND_STRUCTURES) return [lair];
      if (type === context.FIND_HOSTILE_CREEPS) return hostiles;
      return [];
    },
  });
  Game.getObjectById = (id: string) => (id === "lair" ? lair : storage);
  context.Overmind.overseer.getDirectivesInRoom = () => [{ directiveName: "outpostSK", age: 5000 }];
  first.task = Tasks.transfer(storage);
  first.room = room;
  first.store.energy = 1290;
  const directions: number[] = [];
  first.creep.move = (direction: number) => {
    directions.push(direction);
    return context.OK;
  };
  let searches = 0;
  Pathing.findPath = (origin: RoomPosition) => {
    searches++;
    assert.equal(context.MatrixLib.getMatrix(roomName, {}).get(38, 44), 255);
    return { path: [pos(origin.x - 1, origin.y, roomName)], incomplete: false };
  };
  const go = (avoidSK = true, stuck = false) => {
    first.pos = pos(35, 49, roomName);
    first.memory._go = {
      // The observed crossing went through (34,48), (35,47), (36,46), then (38,44).
      path: stuck ? "822222" : "8822222",
      state: [35, stuck ? 49 : 1, 0, 0, dest.x, dest.y, dest.roomName],
    };
    assert.equal(Movement.goTo(first, dest, { noPush: true, pathOpts: { avoidSK } }), context.OK);
    assert.equal(first.task.target, storage);
    return directions.at(-1);
  };
  assert.equal(go(), context.TOP_LEFT);
  Game.time++;
  lair.ticksToSpawn = 10;
  assert.equal(go(false), context.TOP_LEFT);
  assert.equal(searches, 0);
  assert.equal(go(), context.LEFT);
  assert.equal(go(true, true), context.LEFT);
  assert.equal(searches, 2);
  assert.equal(context.MatrixLib.keeperBlocksPath(pos(38, 44, roomName), "555", 0), false);
  assert.equal(context.MatrixLib.keeperBlocksPath(pos(34, 47, roomName), "733", 0), false);
  Game.time++;
  lair.ticksToSpawn = 300;
  assert.equal(go(), context.TOP_LEFT);
  assert.equal(searches, 2);
  Game.time++;
  const keeper = { pos: pos(38, 43, roomName), owner: { username: "Source Keeper" } };
  hostiles.push(keeper);
  assert.equal(go(), context.LEFT);
  assert.equal(searches, 3);
});

test("a loaded truck checks the turn, retains a blocked step, and retries without searching", () => {
  const { first, Game, context, Movement, pos, Pathing } = scenario();
  first.store.energy = 1600;
  const dest = pos(43, 20);
  first.memory._go = { path: "1334", state: [32, 20, 0, 0, dest.x, dest.y, dest.roomName] };
  const tiles: number[][] = [];
  context.RoomPosition.prototype.lookFor = function () {
    tiles.push([this.x, this.y]);
    return tiles.length === 1 ? [{}] : [];
  };
  Pathing.findPath = () => assert.fail("unnecessary repath");
  Movement.shouldPush = () => true;
  Movement.pushCreep = () => false;
  first.creep.move = (direction: number) => {
    assert.equal(direction, context.RIGHT);
    return context.OK;
  };
  assert.equal(Movement.goTo(first, dest), -30);
  assert.equal(first.memory._go.path, "334");
  Game.time++;
  assert.equal(Movement.goTo(first, dest), context.OK);
  assert.deepEqual(tiles, [
    [33, 19],
    [33, 19],
  ]);
  assert.equal(first.memory._go.path, "334");
});

test("only heavy transport paths with automatic terrain costs reduce heuristic bias", () => {
  const { first, context, Movement, pos } = scenario();
  const options: TestScope[] = [];
  context.PathFinder.search = (_a: unknown, _b: unknown, opts: TestScope) => {
    options.push(opts);
    return { path: [pos(33, 19)], ops: 1, cost: 1, incomplete: false };
  };
  first.creep.move = () => context.OK;
  const go = (energy: number, pathOpts: TestScope = {}) => {
    first.store.energy = energy;
    delete first.memory._go;
    assert.equal(Movement.goTo(first, pos(42, 19), { noPush: true, pathOpts }), context.OK);
    return options.at(-1)!;
  };
  const full = go(1600);
  assert.equal(full.plainCost, 2);
  assert.equal(full.swampCost, 10);
  assert.equal(full.heuristicWeight, 1);
  assert.equal(go(800).heuristicWeight, undefined);
  assert.equal(go(0).heuristicWeight, undefined);
  assert.equal(
    go(1600, { terrainCosts: { plainCost: 3, swampCost: 9 } }).heuristicWeight,
    undefined,
  );
  assert.equal(go(1600, { roadCost: "ignore" }).heuristicWeight, undefined);
  assert.equal(go(1600, { heuristicWeight: 1.3 }).heuristicWeight, 1.3);
  first.memory.role = "worker";
  assert.equal(go(1600).heuristicWeight, undefined);
});

test("decline a dying truck's warehouse detour while keeping direct delivery available", () => {
  const { network, logistics, first, battery, Tasks, storage } = scenario();
  const request = network.requests[0];
  first.ticksToLive = 3;
  const choices = () => network.bufferChoices(first, request);
  assert.equal(
    choices().some((c: TestScope) => c.targetRef === storage.id),
    false,
  );
  first.task = Tasks.transfer(battery).fork(Tasks.withdraw(storage, "energy", 1300));
  logistics.checkRemoteTrip(first);
  assert.equal(first.task, null);
  first.store.energy = 1300;
  network.invalidateCache(first, request);
  assert.equal(choices()[0].dQ, 1300);
  first.store.energy = 0;
  first.ticksToLive = 20;
  network.invalidateCache(first, request);
  assert.equal(
    choices().some((c: TestScope) => c.targetRef === storage.id),
    true,
  );
  first.task = Tasks.transfer(battery).fork(Tasks.withdraw(storage, "energy", 1300));
  logistics.checkRemoteTrip(first);
  assert.equal(first.task.name, "withdraw");
});

test("remote tombstone recovery includes the return leg even on the first pickup", () => {
  const { network, first, pos, Pathing } = scenario();
  const tomb = {
    id: "cargo",
    pos: pos(7, 13, "E36N45"),
    deathTime: 990,
    ticksToDecay: 200,
    store: createStore({ energy: 621 }, null),
  };
  network.requestOutput(tomb, { resourceType: "all", multiplier: 2 });
  const request = network.requests.at(-1);
  first.pos = pos(22, 24, "E37N46");
  network.colony.name = "E37N46";
  network.colony.storage.pos = pos(23, 23, "E37N46");
  Pathing.distance = (from: RoomPosition, to: RoomPosition) =>
    from.roomName === to.roomName ? 2 : 69;
  const choices = () => network.bufferChoices(first, request);
  first.ticksToLive = 104;
  assert.equal(choices().length, 0);
  first.ticksToLive = 200;
  assert.equal(choices()[0].dQ, 621);
  first.ticksToLive = 104;
  first.store.energy = 1300;
  network.invalidateCache(first, request);
  assert.equal(choices().length, 0);
  tomb.pos = pos(24, 25, "E37N46");
  assert.equal(choices()[0].dQ, 300);
});
