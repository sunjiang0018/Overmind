import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { powerScenario as scenario } from "../helpers/power";

test.each([
  [85, 3250, undefined, undefined],
  [300, 3250, "UH", "LO"],
  [85, 2000, "UH", "LO"],
  [300, 2000, "UH2O", "LHO2"],
  [300, 1500, "XUH2O", "XLHO2"],
] as const)(
  "travel %i with %i ticks chooses the lowest viable attack and heal boosts",
  (travel, remaining, attack, heal) => {
    const { scan, Pathing } = scenario();
    Pathing.distance = () => travel;
    const plan = scan(remaining);
    assert.ok(plan);
    assert.equal(plan.boosts?.attack, attack);
    assert.equal(plan.boosts?.heal, heal);
  },
);

test("dispatch retains the CPU, yield, danger, route and truck limits, even with all boosts", () => {
  const { scan, Game, bank, hostiles, c, Pathing } = scenario();
  Game.cpu.bucket = 4000;
  assert.equal(scan(2000), undefined);
  Game.cpu.bucket = 4001;
  bank.power = 1663;
  assert.equal(scan(3349), undefined);
  bank.power = 2807;
  assert.equal(scan(222), undefined);
  Game.time++;
  hostiles.push({ body: [{ type: c.ATTACK, hits: 100 }] });
  assert.equal(scan(2000), undefined);
  hostiles.length = 0;
  Game.time++;
  Game.map.findRoute = () => Array(9);
  assert.equal(scan(2000), undefined);
  Game.map.findRoute = () => Array(4);
  Pathing.distance = () => 420;
  assert.equal(scan(2000), undefined);
  Pathing.distance = () => 203;
  assert.equal(scan(2000)?.boosts.attack, "UH2O");
});

test("each wave needs enough lab energy, attack and healing minerals, with two usable labs", () => {
  const { scan, storage, terminal, attackLab, healLab } = scenario();
  healLab.isActive = () => false;
  assert.equal(scan(2000), undefined);
  healLab.isActive = () => true;
  attackLab.store.energy = healLab.store.energy = storage.store.energy = 0;
  assert.equal(scan(2000), undefined);
  storage.store.energy = 500000;
  storage.store.UH = 1439;
  terminal.store.LHO2 = 959;
  terminal.store.XLHO2 = 0;
  assert.equal(scan(2000), undefined);
  terminal.store.LHO2 = 960;
  assert.equal(scan(2000).boosts.attack, "UH2O");
});

test("a free home that needs no boosts wins over a nearer home with a spawn backlog", () => {
  const { scan, colony, pos, Pathing } = scenario();
  const free = { ...colony, name: "E37N46", pos: pos("E37N46"), spawns: [{}, {}] };
  colony.spawns = [{ spawning: { remainingTime: 125 } }, { spawning: { remainingTime: 120 } }];
  Pathing.distance = (p: RoomPosition) => (p === free.pos ? 100 : 80);
  const plan = scan(3250, [colony, free]);
  assert.equal(plan.C, free.name);
  assert.equal(plan.boosts, undefined);
});

test("spawning reserves exact compounds, waits for confirmation, and times the convoy from real damage", () => {
  const {
    register,
    tick,
    bank,
    Roles,
    unit,
    actions,
    pos,
    name,
    target,
    requested,
    intents,
    attackLab,
    healLab,
    c,
  } = scenario();
  bank.ticksToDecay = 1600;
  const mine = register();
  tick(mine);
  const drill = unit("miner", Roles.drill, pos(name));
  const a = unit("first", Roles.coolant, pos(name));
  const b = unit("second", Roles.coolant, pos(name));
  const crew = [drill, a, b];
  for (const creep of crew) {
    creep.spawning = true;
    creep.ticksToLive = undefined;
  }
  tick(mine);
  assert.deepEqual(requested, { UH2O: 720, LHO2: 960 });
  assert.equal(intents.length, 0);
  for (const creep of crew) {
    creep.spawning = false;
    creep.ticksToLive = 1499;
  }
  tick(mine);
  assert.equal(actions.length, 0);
  attackLab.mineralType = "UH2O";
  attackLab.store.UH2O = 720;
  healLab.mineralType = "LHO2";
  healLab.store.LHO2 = 960;
  tick(mine);
  assert.deepEqual(intents, [
    ["miner", "UH2O"],
    ["first", "LHO2"],
  ]);
  assert.equal(actions.length, 0);
  // No body change means the lab did not finish. Re-submit without sending the crew away.
  intents.length = 0;
  tick(mine);
  assert.deepEqual(intents, [
    ["miner", "UH2O"],
    ["first", "LHO2"],
  ]);
  assert.equal(actions.length, 0);
  for (const part of drill.body) part.boost = "UH2O";
  for (const part of a.body) part.boost = "LHO2";
  intents.length = 0;
  tick(mine);
  assert.deepEqual(intents, [["second", "LHO2"]]);
  assert.ok(actions.some(([action, id]) => action === "move" && id === "miner"));
  for (const part of b.body) part.boost = "LHO2";
  for (const creep of crew) creep.pos = pos(target, 24);
  bank.hits = 864000;
  const heal = b.heal;
  b.heal = () => c.ERR_NOT_IN_RANGE;
  assert.deepEqual(tick(mine), Array(4).fill(Roles.transport));
  assert.equal(mine.breakIn, 400);
  assert.ok(!actions.some(([action]) => action === "attack"));
  b.heal = heal;
  tick(mine);
  assert.ok(actions.some(([action]) => action === "attack"));
  drill.body[0].hits = 0;
  tick(mine);
  assert.equal(mine.breakIn, Math.ceil(bank.hits / (23 * 90)));
});

test("an interrupted boost survives a reset but a stalled lab cancels the departure", () => {
  const prior = scenario();
  prior.bank.ticksToDecay = 1600;
  const original = prior.register();
  prior.tick(original);
  const { bank, register, tick, unit, Roles, name, pos, colony, actions } = scenario();
  bank.ticksToDecay = 1550;
  const mine = register(JSON.parse(JSON.stringify(original.memory)));
  const drill = unit("miner", Roles.drill, pos(name));
  drill.ticksToLive = 1498;
  colony.spawns[0].recycleCreep = () => 0;
  tick(mine);
  assert.equal(drill.memory.needBoosts[0], "UH2O");
  drill.ticksToLive = 1400;
  assert.deepEqual(tick(mine), []);
  assert.equal(mine.mining, false);
  assert.ok(!drill.memory.needBoosts?.length);
  assert.ok(!actions.some(([action]) => action === "attack"));
});
