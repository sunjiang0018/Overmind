import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { powerScenario as scenario } from "../helpers/power";

test.each([
  [419, undefined],
  [420, "ZO"],
  [430, "ZO"],
  [579, "ZO"],
] as const)("only long hauls require MOVE boosts at %i tiles", (distance, moveBoost) => {
  const { longHaul, scan, Pathing } = scenario();
  longHaul();
  Pathing.distance = () => distance;
  const plan = scan(3224);
  assert.ok(plan);
  assert.equal(plan.moveBoost, moveBoost);
  assert.equal(plan.boosts, undefined);
});

test("E45N50 needs a viable return, two full truck boosts and the normal dispatch gates", () => {
  const { longHaul, scan, storage, Game, Pathing, moveLab, attackLab, healLab } = scenario();
  longHaul();
  Pathing.distance = () => 580;
  assert.equal(scan(3224), undefined);
  Pathing.distance = () => 430;
  Game.cpu.bucket = 4000;
  assert.equal(scan(3224), undefined);
  Game.cpu.bucket = 4001;
  Game.map.findRoute = () => Array(13);
  assert.equal(scan(3224), undefined);
  Game.map.findRoute = () => Array(11);
  storage.store.ZO = 959;
  assert.equal(scan(3224), undefined);
  storage.store.ZHO2 = 960;
  storage.store.XZHO2 = 960;
  for (const lab of [moveLab, attackLab, healLab]) lab.isActive = () => false;
  assert.equal(scan(3224), undefined);
  moveLab.isActive = () => true;
  moveLab.store.energy = storage.store.energy = 0;
  assert.equal(scan(3224), undefined);
  storage.store.energy = 640;
  assert.equal(scan(3224)?.moveBoost, "ZHO2");
});

test("combat and truck boosts share the lab energy budget", () => {
  const { longHaul, scan, storage, attackLab, healLab, moveLab } = scenario();
  longHaul();
  for (const lab of [attackLab, healLab, moveLab]) lab.store.energy = 0;
  storage.store.energy = 640 + 1120 - 1;
  assert.equal(scan(1850), undefined);
  storage.store.energy++;
  const plan = scan(1850);
  assert.equal(plan.moveBoost, "ZO");
  assert.equal(plan.boosts.attack, "UH");
  assert.equal(plan.boosts.heal, "LO");
});

test("trucks book MOVE while spawning, retry until confirmed and only count a safe return", () => {
  const {
    longHaul,
    register,
    tick,
    unit,
    name,
    pos,
    target,
    Roles,
    bank,
    requested,
    moveLab,
    c,
    actions,
    intents,
    storage,
  } = scenario();
  longHaul();
  const mine = register();
  tick(mine);
  unit("drill", Roles.drill);
  unit("a", Roles.coolant);
  unit("b", Roles.coolant);
  bank.hits = 750 * 720;
  assert.deepEqual(tick(mine), []);
  bank.hits -= 720;
  assert.deepEqual(tick(mine), [Roles.transport, Roles.transport]);
  const first = unit("first", Roles.transport, pos(name));
  const second = unit("second", Roles.transport, pos(name));
  for (const truck of [first, second]) {
    truck.spawning = true;
    truck.ticksToLive = undefined;
  }
  assert.deepEqual(tick(mine), []);
  assert.equal(requested.ZO, 960);
  assert.equal(intents.length, 0);
  for (const truck of [first, second]) {
    truck.spawning = false;
    truck.ticksToLive = 1499;
  }
  moveLab.mineralType = "ZO";
  moveLab.store.ZO = storage.store.ZO;
  storage.store.ZO = 0;
  const moving = (id: string) =>
    actions.some(([action, creep]) => action === "move" && creep === id);
  for (let i = 0; i < 2; i++) {
    intents.length = 0;
    assert.deepEqual(tick(mine), []);
    assert.deepEqual(intents, [["first", "ZO"]]);
    assert.equal(moving("first") || moving("second"), false);
  }
  for (const part of first.body) if (part.type === c.MOVE) part.boost = "ZO";
  intents.length = 0;
  tick(mine);
  assert.deepEqual(intents, [["second", "ZO"]]);
  assert.ok(moving("first") && !moving("second"));
  first.pos = pos(target, 24);
  first.ticksToLive = 431;
  bank.hits = 720;
  tick(mine);
  assert.equal(mine.haul.stagedCapacity, 1600);
  first.body[0].hits = 0;
  tick(mine);
  assert.equal(mine.haul.stagedCapacity, 0);
  first.body[0].hits = 100;
  first.ticksToLive--;
  tick(mine);
  assert.equal(mine.haul.stagedCapacity, 0);
});

test("a restored MOVE plan times out safely without stranding a loaded truck", () => {
  const prior = scenario();
  prior.longHaul();
  const original = prior.register();
  prior.tick(original);
  const { longHaul, register, tick, unit, name, pos, bank, Roles, colony, actions, terminal } =
    scenario();
  longHaul();
  const mine = register(JSON.parse(JSON.stringify(original.memory)));
  unit("drill", Roles.drill);
  bank.hits = 720;
  const truck = unit("waiting", Roles.transport, pos(name));
  truck.ticksToLive = 1499;
  tick(mine);
  assert.equal(truck.memory.needBoosts[0], "ZO");
  truck.ticksToLive = 1400;
  unit("returning", Roles.transport, pos(name), 700);
  assert.deepEqual(tick(mine), []);
  assert.equal(mine.hauling, false);
  assert.equal(truck.memory.O, colony.overlords.logistics.ref);
  assert.ok(!truck.memory.needBoosts?.length);
  assert.ok(
    actions.some(
      ([action, id, dest]) => action === "transfer" && id === "returning" && dest === terminal,
    ),
  );
});

test("the convoy rechecks inventory before spending spawn time", () => {
  const { longHaul, register, tick, unit, bank, Roles, storage } = scenario();
  longHaul();
  const mine = register();
  tick(mine);
  assert.equal(mine.memory.moveBoost, "ZO");
  unit("drill", Roles.drill);
  bank.hits = 720;
  storage.store.ZO = 0;
  storage.store.XZHO2 = 960;
  assert.ok(tick(mine).includes(Roles.transport));
  assert.equal(mine.memory.moveBoost, "XZHO2");
  storage.store.XZHO2 = 0;
  assert.deepEqual(tick(mine), []);
  assert.equal(mine.hauling, false);
});
