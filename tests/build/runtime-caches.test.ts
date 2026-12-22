import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";

const bundle = path.resolve("dist/main.js");

test("room intel clears previous positions without querying creeps or changing the combat fallback", () => {
  const { context } = loadBundle(bundle);
  const { Game, RoomIntel } = context;
  const id = "0001d800dc00ffffabcd0000";
  const memory = {
    X: Game.time + 100,
    pp: { [context.packId(id)]: context.packCoord({ x: 9, y: 11 }) },
  };
  const room = { name: "W1N1", memory, find: () => assert.fail("unexpected room scan") };
  Game.rooms[room.name] = room;
  const creep = { id, room, pos: new context.RoomPosition(7, 8, room.name) };
  assert.equal(RoomIntel.getPreviousPos(creep).x, 9);
  RoomIntel.run();
  assert.deepEqual(Object.keys(memory.pp), []);
  assert.equal(RoomIntel.getPreviousPos(creep), creep.pos);
});

test("room searches reuse exits within a tick, skip the depth boundary and refresh disconnected rooms", () => {
  const { context } = loadBundle(bundle);
  const { Game, Cartographer } = context;
  const calls: string[] = [];
  const exits: Record<string, string[]> = { W1N1: ["W1N2", "W2N1"], W1N2: ["W1N1", "W2N2"] };
  Game.map.describeExits = function (name: string) {
    assert.equal(this, Game.map);
    calls.push(name);
    return exits[name] ?? null;
  };
  const search = (depth: number) => Array.from(Cartographer.findRoomsInRange("W1N1", depth));
  assert.deepEqual(search(0), ["W1N1"]);
  assert.deepEqual(calls, []);
  assert.deepEqual(search(2), ["W1N1", "W1N2", "W2N1", "W2N2"]);
  assert.deepEqual(search(2), ["W1N1", "W1N2", "W2N1", "W2N2"]);
  assert.deepEqual(calls, ["W1N1", "W1N2", "W2N1"]);
  exits.W2N1 = ["W3N1"];
  Game.time++;
  assert.deepEqual(search(2), ["W1N1", "W1N2", "W2N1", "W2N2", "W3N1"]);
  Game.map = { describeExits: () => null };
  assert.deepEqual(search(1), ["W1N1"]);
});

test("coordinate caches return independent objects and retain room classifications", () => {
  const { context } = loadBundle(bundle);
  const { Cartographer } = context;
  const signed = vm.runInContext("getRoomPositionRoomCoords", context);
  const pos = { roomName: "W23N4" };
  signed(pos).y = 123;
  assert.deepEqual({ ...signed(pos) }, { x: -23, y: -4 });
  assert.deepEqual({ ...signed({ roomName: "sim" }) }, { x: 0, y: 0 });
  Cartographer.getRoomCoordinates(pos.roomName).x = 900;
  assert.deepEqual(
    { ...Cartographer.getRoomCoordinates(pos.roomName) },
    { x: 23, y: 4, xDir: "W", yDir: "N" },
  );
  for (const [room, type] of Object.entries({
    W0N0: "CROSSROAD",
    W2S10: "ALLEY",
    E15N5: "CORE",
    E4S6: "SK",
    W23N4: "CTRL",
  })) {
    assert.equal(Cartographer.roomType(room), type);
  }
});

test("terrain caches isolate movement costs, swarm dimensions and mutable copies", () => {
  const { context } = loadBundle(bundle);
  const { MatrixLib, Game } = context;
  let scans = 0;
  Game.map.getRoomTerrain = () => {
    scans++;
    return { get: () => 0 };
  };
  const room = "E4S6";
  const costs = { plainCost: 2, swampCost: 10 };
  const original = MatrixLib.getTerrainMatrix(room, costs, true);
  MatrixLib.getTerrainMatrix(room, costs).set(7, 8, 255);
  assert.equal(original.get(7, 8), 2);
  assert.equal(MatrixLib.getTerrainMatrix(room, costs, true), original);
  assert.equal(scans, 1);
  assert.notEqual(MatrixLib.getTerrainMatrix(room, { ...costs, plainCost: 1 }, true), original);
  const swarm = MatrixLib.getSwarmTerrainMatrix(room, costs, 2, 2, 10, true);
  assert.equal(MatrixLib.getSwarmTerrainMatrix(room, costs, 2, 2, 10, true), swarm);
  assert.notEqual(MatrixLib.getSwarmTerrainMatrix(room, costs, 2, 2), swarm);
  assert.notEqual(MatrixLib.getSwarmTerrainMatrix(room, costs, 1, 2, 10, true), swarm);
});

test("layout deduplication retains the first coordinate at each tile in encounter order", () => {
  const { context } = loadBundle(bundle);
  const coordinates = vm.runInContext("getAllStructureCoordsFromLayout", context);
  const first = { x: 1, y: 2 },
    second = { x: 2, y: 1 };
  const layout = {
    1: { buildings: { spawn: { pos: [first] }, rampart: { pos: [{ ...first }, second] } } },
  };
  const result = coordinates(layout, 1);
  assert.deepEqual(Array.from(result), [first, second]);
  assert.equal(result[0], first);
  assert.equal(coordinates(layout, 2).length, 0);
});

test("matrix keys distinguish effective road costs and explicit terrain without mutating options", () => {
  const { context } = loadBundle(bundle);
  const { Game, MatrixLib, STRUCTURE_ROAD, FIND_STRUCTURES, TERRAIN_MASK_SWAMP } = context;
  const name = "W2N1";
  const road = { id: "road", structureType: STRUCTURE_ROAD, pos: { x: 1, y: 1 } };
  Game.getObjectById = () => road;
  Game.map.getRoomTerrain = () => ({ get: (x: number) => (x === 4 ? TERRAIN_MASK_SWAMP : 0) });
  const costs = (plainCost: number, swampCost: number) => Object.freeze({ plainCost, swampCost });
  const light = Object.freeze({
    terrainCosts: costs(1, 5),
    roadCost: "auto",
    ignoreStructures: true,
  });
  const heavy = { ...light, terrainCosts: costs(4, 20) };
  const matrix = (opts: object) => MatrixLib.getMatrix(name, opts);
  const hidden = matrix(light);
  assert.equal(hidden, matrix(heavy));
  Game.rooms[name] = { name, find: (type: number) => (type === FIND_STRUCTURES ? [road] : []) };
  const base = matrix(light);
  assert.notEqual(base, hidden);
  assert.equal(base.get(1, 1), 1);
  assert.equal(matrix({ ...light, terrainCosts: costs(2, 20) }), base);
  assert.equal(matrix({ ...heavy, roadCost: 1 }), base);
  assert.equal(matrix(heavy).get(1, 1), 2);
  assert.equal(matrix({ ...heavy, roadCost: "ignore" }).get(1, 1), 0);
  const explicit = { ...light, explicitTerrainCosts: true };
  const first = matrix(explicit);
  const swamp = matrix({ ...explicit, terrainCosts: costs(1, 6) });
  const plain = matrix({ ...explicit, terrainCosts: costs(2, 5) });
  assert.equal(first.get(3, 3), 1);
  assert.equal(first.get(4, 3), 5);
  assert.equal(swamp.get(4, 3), 6);
  assert.equal(plain.get(3, 3), 2);
  assert.equal(matrix({ ...explicit, terrainCosts: costs(1, 5) }), first);
});

test("creep overlays follow base invalidation and tick boundaries without modifying shared matrices", () => {
  const { context } = loadBundle(bundle);
  const { Game, MatrixLib, FIND_STRUCTURES, FIND_CREEPS, STRUCTURE_SPAWN } = context;
  const name = "W2N1";
  const structures: unknown[] = [];
  let scans = 0;
  const pos = { x: 11, y: 12 };
  Game.rooms[name] = {
    name,
    find(type: number) {
      if (type === FIND_STRUCTURES) return structures.slice();
      if (type === FIND_CREEPS) {
        scans++;
        return [{ pos }];
      }
      return [];
    },
  };
  const base = () => MatrixLib.getMatrix(name, { blockExits: true });
  const overlay = () => MatrixLib.getMatrix(name, { blockExits: true }, { blockCreeps: true });
  const first = base();
  const blocked = overlay();
  assert.equal(blocked, overlay());
  assert.equal(blocked.get(0, 10), 255);
  assert.equal(blocked.get(11, 12), 100);
  assert.equal(first.get(11, 12), 0);
  MatrixLib.getMatrix(name, { blockExits: false }, { blockCreeps: true });
  assert.equal(scans, 1);
  pos.x = 14;
  Game.time++;
  assert.equal(base(), first);
  assert.equal(overlay().get(11, 12), 0);
  assert.equal(overlay().get(14, 12), 100);
  assert.equal(scans, 2);
  structures.push({ structureType: STRUCTURE_SPAWN, id: "spawn1", pos: { x: 8, y: 8 } });
  Game.time++;
  const next = base();
  assert.notEqual(next, first);
  assert.equal(overlay().get(8, 8), 255);
  Game.time += 100;
  assert.notEqual(base(), next);
});

test("symmetric path distances cache zero lengths and retry incomplete searches", () => {
  const { context } = loadBundle(bundle);
  const { Memory, Pathing, RoomPosition } = context;
  const a = new RoomPosition(21, 1, "W1N1"),
    b = new RoomPosition(2, 6, "E1S2");
  Memory.pathing.distances = {};
  let calls = 0;
  Pathing.findPath = () => ({ incomplete: ++calls === 1, path: [] });
  assert.equal(Pathing.distance(a, b), undefined);
  assert.equal(Pathing.distance(b, a), 0);
  assert.equal(Pathing.distance(a, b), 0);
  assert.equal(calls, 2);
  const [from, to] = [context.packPos(a), context.packPos(b)].sort();
  assert.equal(Memory.pathing.distances[from][to], 0);
});
