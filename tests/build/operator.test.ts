import assert from "node:assert/strict";
import path from "node:path";
import { test } from "vite-plus/test";
import { bindOperator } from "../helpers/operator";
import { loadBundle } from "../helpers/screeps-runtime";
import { createStore } from "../helpers/store";
import type { TestScope } from "../helpers/types";

function scenario() {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  const { Game } = context;
  const name = "E37N46";
  const pos = new context.RoomPosition(24, 23, name);
  const finds: Record<number, TestScope[]> = {};
  const room: TestScope = (Game.rooms[name] = {
    name,
    energyAvailable: 100,
    energyCapacityAvailable: 1000,
    find: (kind: number) => finds[kind] ?? [],
  });
  const powerSpawn = { pos, my: true, isActive: () => true };
  const storage = { pos, store: createStore({ energy: 150000 }, 1000000) };
  const terminal = { pos, store: createStore({}, 300000) };
  const colony: TestScope = {
    name,
    room,
    powerSpawn,
    storage,
    terminal,
    state: {},
    towers: [],
    spawns: [],
  };
  const operator = bindOperator(context, colony);
  const tick = () => {
    Game.time++;
    operator.directive.refresh();
    operator.directive.init();
    operator.directive.run();
    assert.ok(operator.actions.length <= 1);
    return operator.actions.shift();
  };
  return {
    ...operator,
    context,
    Game,
    colony,
    room,
    powerSpawn,
    storage,
    terminal,
    finds,
    pos,
    tick,
  };
}

test("only a local, available operator spawns and only an owned controller is enabled", () => {
  const { Game, creep, context, room, tick, powerSpawn } = scenario();
  const active = { ...creep };
  delete creep.pos;
  delete creep.room;
  delete creep.ticksToLive;
  creep.shard = "shard2";
  assert.equal(tick(), undefined);
  delete creep.shard;
  creep.spawnCooldownTime = Date.now() + 10000;
  assert.equal(tick(), undefined);
  delete creep.spawnCooldownTime;
  creep.deleteTime = Date.now() + 10000;
  assert.equal(tick(), undefined);
  delete creep.deleteTime;
  powerSpawn.my = false;
  assert.equal(tick(), undefined);
  powerSpawn.my = true;
  assert.deepEqual(tick(), ["spawn", powerSpawn]);
  Game.powerCreeps[creep.name] = active;
  room.controller.isPowerEnabled = false;
  room.controller.my = false;
  assert.equal(tick(), undefined);
  room.controller.my = true;
  active.pos = new context.RoomPosition(24, 24, "E38N46");
  assert.deepEqual(tick(), ["move", room.controller, 1]);
  active.pos = room.controller.pos;
  assert.deepEqual(tick(), ["enable", room.controller]);
  room.controller.isPowerEnabled = true;
  assert.equal(tick(), undefined);
});

test("renewal takes precedence over activation and the CPU bucket, then ordinary powers pause", () => {
  const { creep, Game, powerSpawn, tick, context, room } = scenario();
  creep.powers[context.PWR_GENERATE_OPS] = { level: 1, cooldown: 0 };
  Game.cpu.bucket = 2000;
  room.controller.isPowerEnabled = false;
  creep.ticksToLive = 700;
  creep.pos = new context.RoomPosition(3, 4, room.name);
  assert.deepEqual(tick(), ["move", powerSpawn, 1]);
  creep.pos = powerSpawn.pos;
  assert.deepEqual(tick(), ["renew", powerSpawn]);
  creep.ticksToLive = 4900;
  assert.equal(tick(), undefined);
  Game.cpu.bucket = 9999;
  assert.deepEqual(tick(), ["enable", room.controller]);
  room.controller.isPowerEnabled = true;
  assert.deepEqual(tick(), ["use", context.PWR_GENERATE_OPS]);
});

test("generation and extension refill obey cooldowns, available OPS and custom priorities", () => {
  const { creep, context, flag, storage, terminal, tick } = scenario();
  const generate = context.PWR_GENERATE_OPS;
  const extend = context.PWR_OPERATE_EXTENSION;
  creep.powers[generate] = { level: 1, cooldown: 0 };
  creep.powers[extend] = { level: 2, cooldown: 0 };
  creep.store.ops = 2;
  assert.deepEqual(tick(), ["use", generate]);
  creep.powers[generate].cooldown = 10;
  assert.deepEqual(tick(), ["use", extend, storage]);
  creep.powers[generate].cooldown = 0;
  flag.memory.powerPriorities = [extend, generate];
  creep.store.ops = 0;
  assert.deepEqual(tick(), ["use", generate]);
  terminal.store.ops = 10;
  assert.deepEqual(tick(), ["withdraw", terminal, "ops", 2]);
  creep.store.ops = 2;
  assert.deepEqual(tick(), ["use", extend, storage]);
  creep.powers[extend].cooldown = 10;
  creep.store.ops = 500;
  storage.store.energy = 1000000;
  assert.deepEqual(tick(), ["transfer", terminal, "ops", 400]);
  terminal.store.energy = 299990;
  assert.equal(tick(), undefined);
});

test("two operators skip affected sources and do not duplicate the same tick's intent", () => {
  const { context, colony, creep, finds, actions, directive, pos, tick } = scenario();
  const other = bindOperator(context, colony, "Operator2");
  const regen = context.PWR_REGEN_SOURCE;
  const mineral = context.PWR_REGEN_MINERAL;
  const boosted = { pos, effects: [{ effect: regen, level: 1, ticksRemaining: 2 }] };
  const source = { pos };
  const deposit = { pos, mineralAmount: 15 };
  finds[context.FIND_SOURCES] = [boosted, source];
  finds[context.FIND_MINERALS] = [deposit];
  for (const pc of [creep, other.creep]) {
    pc.powers[regen] = { level: 1, cooldown: 0 };
    pc.powers[mineral] = { level: 1, cooldown: 0 };
  }
  directive.run();
  other.directive.run();
  assert.deepEqual(actions.shift(), ["use", regen, source]);
  assert.deepEqual(other.actions.shift(), ["use", mineral, deposit]);
  assert.deepEqual(tick(), ["use", regen, source]);
  creep.powers[regen].cooldown = 20;
  deposit.mineralAmount = 0;
  assert.equal(tick(), undefined);
});

test("defense overrides economic work and only busy facilities receive support", () => {
  const { colony, context, creep, storage, pos, tick } = scenario();
  const tower = { pos, my: true, isActive: () => true };
  const lab = { pos };
  const spawn = { pos, spawning: false };
  colony.towers = [tower];
  colony.spawns = [spawn];
  colony.evolutionChamber = { activeProductLabs: [] };
  const { PWR_OPERATE_TOWER, PWR_OPERATE_STORAGE, PWR_OPERATE_SPAWN, PWR_OPERATE_LAB } = context;
  for (const power of [
    PWR_OPERATE_TOWER,
    PWR_OPERATE_STORAGE,
    PWR_OPERATE_SPAWN,
    PWR_OPERATE_LAB,
  ]) {
    creep.powers[power] = { level: 1, cooldown: 0 };
  }
  creep.store.ops = 150;
  assert.equal(tick(), undefined);
  colony.evolutionChamber.activeProductLabs = [lab];
  assert.deepEqual(tick(), ["use", PWR_OPERATE_LAB, lab]);
  spawn.spawning = true;
  assert.deepEqual(tick(), ["use", PWR_OPERATE_SPAWN, spawn]);
  storage.store.energy = 950000;
  assert.deepEqual(tick(), ["use", PWR_OPERATE_STORAGE, storage]);
  colony.state.isBeingNuked = true;
  assert.deepEqual(tick(), ["use", PWR_OPERATE_TOWER, tower]);
});
