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
