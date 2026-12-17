import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";

test("a damaged terminal node is never repaired, dismantled or destroyed by room cleanup", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  const { Pathing, TaskRepair, TaskDismantle, getRoomRepairables, OvermindConsole } =
    vm.runInContext(
      "({Pathing, TaskRepair, TaskDismantle, getRoomRepairables, OvermindConsole})",
      context,
    );
  const node = {
    id: "node",
    structureType: "terminalNode",
    hits: 400,
    hitsMax: 2000000,
    pos: { x: 5, y: 5 },
    destroy: () => assert.fail("destroyed a neutral node"),
  };
  const wall = {
    id: "wall",
    structureType: "constructedWall",
    pos: { x: 6, y: 5 },
    destroy: () => 0,
  };
  const room = { name: "W1N1", find: () => [node, wall] };
  context.Game.getObjectById = (id: string) => (id === node.id ? node : wall);
  context.Overmind.colonies[room.name] = {
    room,
    roomPlanner: { structureShouldBeHere: () => false },
  };
  assert.equal(
    OvermindConsole.destroyErrantStructures(room.name),
    "Destroyed 1 misplaced structures in W1N1.",
  );
  assert.equal(getRoomRepairables(room).includes(node), false);
  for (const task of [TaskRepair, TaskDismantle]) {
    assert.equal(task.prototype.isValidTarget.call({ target: node }), false);
    assert.equal(task.prototype.work.call({ target: node }), context.ERR_INVALID_TARGET);
  }
  const matrix = Pathing.obstacleMatrix([node, wall]);
  assert.equal(matrix.get(5, 5), 255);
  assert.equal(matrix.get(6, 5), 254);
});

test("a blocked spawn waits for a permitted exit and can clear a friendly blocker on a second exit", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  const { Hatchery, Movement } = vm.runInContext("({ Hatchery, Movement })", context);
  const { RoomPosition, TOP, RIGHT, LOOK_CREEPS } = context;
  const pos = new RoomPosition(20, 20, "W1N1");
  const spawn = { pos, spawning: { remainingTime: 0, directions: [TOP, RIGHT] } };
  const exits = new Map<number, { my: boolean }>([
    [TOP, { my: false }],
    [RIGHT, { my: false }],
  ]);
  pos.getDirectionTo = ({ x, y }: RoomPosition) =>
    x === 20 && y === 19 ? TOP : x === 21 && y === 20 ? RIGHT : 0;
  RoomPosition.prototype.lookFor = function (type: string) {
    const blocker = exits.get(pos.getDirectionTo(this));
    return type === LOOK_CREEPS && blocker ? [blocker] : [];
  };
  const cleared: number[] = [];
  Movement.vacatePos = (exit: RoomPosition) => cleared.push(pos.getDirectionTo(exit));
  const hatchery = Object.assign(Object.create(Hatchery.prototype), {
    spawns: [spawn],
    availableSpawns: [],
    settings: {},
    recordStats() {},
  });
  hatchery.run();
  assert.deepEqual(cleared, []);
  exits.set(RIGHT, { my: true });
  hatchery.run();
  assert.deepEqual(cleared, [RIGHT]);
  exits.delete(TOP);
  hatchery.run();
  assert.deepEqual(cleared, [RIGHT]);
});
