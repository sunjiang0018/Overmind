import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";
import { createStore } from "../helpers/store";
import type { TestScope } from "../helpers/types";

function scenario() {
  const { context: c, logs } = loadBundle(path.resolve("dist/main.js"));
  const { CommandCenter, CommandCenterOverlord, TransportRequestGroup } = vm.runInContext(
    "({CommandCenter, CommandCenterOverlord, TransportRequestGroup})",
    c,
  );
  const room = { name: "E38N46" };
  const pos = new c.RoomPosition(34, 18, room.name);
  pos.getRangeTo = () => 1;
  pos.findClosestByPath = pos.findClosestByRange = (targets: unknown[]) => targets[0];
  const storage = { id: "storage", pos, store: createStore({ energy: 500000 }, 1000000) };
  const terminal = { id: "terminal", pos, store: createStore({}, 300000) };
  const attempts: number[] = [];
  const spawn = {
    id: "powerSpawn",
    pos,
    my: true,
    isActive: () => true,
    store: createStore(
      { energy: 0, power: 0 },
      {
        energy: c.POWER_SPAWN_ENERGY_CAPACITY,
        power: c.POWER_SPAWN_POWER_CAPACITY,
      },
    ),
    processPower() {
      attempts.push(c.Game.time);
      return c.OK;
    },
  };
  const colony = {
    level: 8,
    prioritizesController: true,
    assets: { energy: storage.store.energy },
    state: {} as Record<string, boolean>,
  };
  const requests = new TransportRequestGroup();
  const center = Object.assign(Object.create(CommandCenter.prototype), {
    colony,
    room,
    storage,
    terminal,
    powerSpawn: spawn,
    towers: [],
    transportRequests: requests,
  });
  const overlord = Object.assign(Object.create(CommandCenterOverlord.prototype), {
    commandCenter: center,
  });
  function tick() {
    c.Game.time++;
    requests.refresh();
    center.init();
    center.run();
    if (!requests.needsSupplying()) return;
    const manager: TestScope = { pos, store: createStore({}, 1000), debug() {} };
    assert.ok(overlord.supplyActions(manager));
    const { name, _target, data, _parent } = manager.task;
    assert.equal(name, "withdraw");
    assert.equal(_parent.name, "transfer");
    assert.equal(_parent._target.ref, spawn.id);
    assert.deepEqual(_parent.data, data);
    return [_target.ref, data.resourceType, data.amount];
  }
  return { c, logs, colony, center, storage, terminal, spawn, tick, attempts };
}

test("a controller-focused room with no credits stages returned power and processes it on later ticks", () => {
  const { c, storage, terminal, spawn, tick, attempts } = scenario();
  assert.equal(c.Game.market.credits, 0);
  assert.equal(tick(), undefined);
  storage.store.power = 4800;
  terminal.store.power = 3500;
  assert.deepEqual(tick(), ["storage", "power", 100]);
  spawn.store.power = 100;
  storage.store.power -= 100;
  assert.deepEqual(tick(), ["storage", "energy", 1000]);
  assert.equal(attempts.length, 0);
  spawn.store.energy = 1000;
  assert.deepEqual(tick(), ["storage", "energy", 1000]);
  assert.deepEqual(attempts, [c.Game.time]);
  spawn.store.power = 49;
  spawn.store.energy = 2450;
  assert.deepEqual(tick(), ["storage", "power", 51]);
  assert.equal(attempts.length, 2);
});

test.each(["storage", "terminal"])(
  "the last small delivery in %s needs only its own fuel",
  (source) => {
    const { center, storage, terminal, spawn, tick, attempts } = scenario();
    if (source === "storage") center.terminal = undefined;
    const buffer = source === "storage" ? storage : terminal;
    buffer.store.power = 1;
    assert.deepEqual(tick(), [source, "power", 1]);
    buffer.store.power = 0;
    spawn.store.power = 1;
    spawn.store.energy = 49;
    assert.deepEqual(tick(), ["storage", "energy", 1]);
    assert.equal(attempts.length, 0);
    spawn.store.energy++;
    assert.equal(tick(), undefined);
    assert.equal(attempts.length, 1);
    spawn.store.power = spawn.store.energy = 0;
    assert.equal(tick(), undefined);
    assert.equal(attempts.length, 1);
  },
);

test("power supply and processing respect the local energy reserve and room availability", () => {
  const { storage, spawn, colony, tick, attempts } = scenario();
  storage.store.power = 100;
  spawn.store.power = 50;
  spawn.store.energy = 50;
  storage.store.energy = 299999;
  assert.equal(tick(), undefined);
  storage.store.energy = 300075;
  spawn.my = false;
  assert.equal(tick(), undefined);
  spawn.my = true;
  spawn.isActive = () => false;
  assert.equal(tick(), undefined);
  spawn.isActive = () => true;
  for (const state of ["bootstrapping", "isEvacuating", "isRebuilding"]) {
    colony.state[state] = true;
    assert.equal(tick(), undefined);
    delete colony.state[state];
  }
  assert.equal(attempts.length, 0);
  assert.deepEqual(tick(), ["storage", "energy", 75]);
  assert.equal(attempts.length, 1);
});

test("a rejected intent is reported and the staged power is retried at the reserve boundary", () => {
  const { c, logs, spawn, storage, terminal, tick, attempts } = scenario();
  storage.store.energy = 299000;
  terminal.store.energy = 1000;
  spawn.store.power = 2;
  spawn.store.energy = 50;
  const process = spawn.processPower;
  spawn.processPower = () => c.ERR_NOT_ENOUGH_RESOURCES;
  c.Game.time = 1019;
  assert.equal(tick(), undefined);
  assert.ok(logs.some((line) => line.includes("Could not process power")));
  assert.ok(!logs.some((line) => line.includes("Processing power in")));
  spawn.processPower = process;
  assert.equal(tick(), undefined);
  assert.deepEqual(attempts, [1021]);
});
