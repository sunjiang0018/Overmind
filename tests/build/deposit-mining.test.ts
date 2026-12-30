import assert from "node:assert/strict";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { highwayScenario } from "../helpers/highway";
import { createStore } from "../helpers/store";
import type { TestScope } from "../helpers/types";

function scenario() {
  const world = highwayScenario();
  const { c, colony, tile, objects, Overmind, Memory, actions, name } = world;
  delete objects.bank;
  const deposit = (objects.deposit = {
    id: "deposit",
    pos: tile,
    look: c.LOOK_DEPOSITS,
    depositType: c.RESOURCE_SILICON,
    cooldown: 0,
    lastCooldown: 0,
    ticksToDecay: 20000,
  });
  const factory = (colony.factory = {
    id: "factory",
    my: true,
    isActive: () => true,
    pos: colony.pos,
    store: createStore({}, c.FACTORY_CAPACITY),
    cooldown: 0,
    produce(product: string) {
      actions.push(["produce", product]);
      return c.OK;
    },
  });
  colony.spawns[0].recycleCreep = (creep: TestScope) => actions.push(["recycle", creep.name]);
  function register(memory: TestScope = { C: name }) {
    tile.createFlag("DP", c.COLOR_YELLOW, c.COLOR_GREEN);
    Memory.flags.DP = memory;
    Overmind.registerDirectives(true);
    return Overmind.directives.DP;
  }
  const settings = Memory.settings.depositCollection;
  const scan = () => Overmind.overseer.handleHighwayMining([colony]);
  return { ...world, deposit, settings, factory, scan, register };
}

test("deposit-only observation and discovery require a safe reachable site and a working factory", () => {
  const {
    Game,
    Overmind,
    colony,
    settings,
    deposit,
    factory,
    scan,
    target,
    site,
    tick,
    Roles,
    Pathing,
    CommandCenter,
    c,
    storage,
    terminal,
    objects,
    pos,
  } = scenario();
  scan();
  assert.equal(settings.enabled, false);
  settings.enabled = true;
  const seen: string[] = [];
  const center = Object.assign(Object.create(CommandCenter.prototype), {
    colony,
    pos: colony.pos,
    observer: { my: true, isActive: () => true, observeRoom: (room: string) => seen.push(room) },
  });
  Game.time = 1200;
  for (let i = 0; i < 60; i++) {
    center.runObserver();
    Game.time++;
  }
  assert.ok(seen.includes(target));
  Game.cpu.bucket = 8000;
  scan();
  Game.cpu.bucket = 9999;
  factory.my = false;
  scan();
  factory.my = true;
  colony.level = 6;
  scan();
  colony.level = 7;
  deposit.lastCooldown = settings.maxCooldown + 1;
  scan();
  deposit.lastCooldown = 0;
  deposit.ticksToDecay = 180;
  scan();
  deposit.ticksToDecay = 10000;
  storage.store.silicon = 2000;
  terminal.store.silicon = 1000;
  scan();
  storage.store.silicon = 0;
  Pathing.distance = () => undefined;
  scan();
  Pathing.distance = () => 745;
  scan();
  assert.equal(Object.keys(Game.flags).length, 0);
  Pathing.distance = () => 90;
  objects.other = { ...deposit, id: "second", pos: pos(target, 9) };
  scan();
  assert.equal(Object.keys(Game.flags).length, 1);
  const [flag] = Object.values<TestScope>(Game.flags);
  assert.equal(flag.secondaryColor, c.COLOR_GREEN);
  assert.equal(flag.memory.C, colony.name);
  assert.equal(flag.memory.resource, "silicon");
  delete Game.rooms[target];
  Overmind.registerDirectives(true);
  const directive = Overmind.directives[flag.name];
  assert.deepEqual(tick(directive), [Roles.depositMiner]);
  Game.rooms[target] = site;
  scan();
  assert.equal(Object.keys(Game.flags).length, 1);
  settings.enabled = false;
  assert.deepEqual(tick(directive), []);
  assert.equal(Game.flags[flag.name], undefined);
});

test("the deposit bucket override gates both observation and dispatch independently of power", () => {
  const {
    Game,
    Memory,
    settings,
    CommandCenter,
    colony,
    objects,
    bank,
    pos,
    target,
    scan,
    c,
    Overmind,
    tick,
    Roles,
  } = scenario();
  const seen: string[] = [];
  const center = Object.assign(Object.create(CommandCenter.prototype), {
    colony,
    pos: colony.pos,
    observer: { my: true, isActive: () => true, observeRoom: (room: string) => seen.push(room) },
  });
  Object.assign(settings, { enabled: true, maxRange: 8, minBucket: 3000 });
  Object.assign(Memory.settings.powerCollection, { enabled: true, minBucket: 4000, maxRange: 12 });
  objects.bank = { ...bank, pos: pos(target, 12) };
  Game.time = 1200;
  Game.cpu.bucket = 3000;
  center.runObserver();
  scan();
  assert.equal(seen.length, 0);
  assert.equal(Object.keys(Game.flags).length, 0);

  Game.time++;
  Game.cpu.bucket = 3001;
  center.runObserver();
  assert.equal(seen.length, 1);
  Game.map.findRoute = () => Array(9);
  scan();
  assert.equal(Object.keys(Game.flags).length, 0);
  Game.map.findRoute = () => Array(8);
  scan();
  const flags = Object.values<TestScope>(Game.flags);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].secondaryColor, c.COLOR_GREEN);
  assert.equal(flags[0].memory.automatic, true);
  Overmind.registerDirectives(true);
  assert.deepEqual(tick(Overmind.directives[flags[0].name]), [Roles.depositMiner]);
});

test("power scans do not widen to deposit range or dispatch deposits until bucket exceeds 8000", () => {
  const { Game, Memory, settings, CommandCenter, colony, objects, bank, pos, target, scan, c } =
    scenario();
  const seen: string[] = [];
  const center = Object.assign(Object.create(CommandCenter.prototype), {
    colony,
    pos: colony.pos,
    observer: { my: true, isActive: () => true, observeRoom: (room: string) => seen.push(room) },
  });
  Game.time = 1200;
  Game.cpu.bucket = 8000;
  settings.enabled = true;
  settings.maxRange = 5;
  center.runObserver();
  assert.equal(seen.length, 0);

  Memory.settings.powerCollection.enabled = true;
  Memory.settings.powerCollection.maxRange = 2;
  objects.bank = { ...bank, pos: pos(target, 12) };
  for (let i = 0; i < 10; i++) {
    center.runObserver();
    Game.time++;
  }
  assert.equal(seen.length, 10);
  // E40N44 through E40N48 are the only highway rooms within two rooms of E38N46.
  assert.ok(seen.every((room) => /^E40N4[4-8]$/.test(room)));
  scan();
  assert.deepEqual(
    Object.values<TestScope>(Game.flags).map((f) => f.secondaryColor),
    [c.COLOR_RED],
  );
  Game.cpu.bucket = 8001;
  scan();
  assert.ok(Object.values<TestScope>(Game.flags).some((f) => f.secondaryColor === c.COLOR_GREEN));
});

test("a blind manual flag uses an observer or scout, survives lost vision and harvests only when ready", () => {
  const { Game, colony, target, site, register, tick, Roles, unit, actions, deposit, queue, c } =
    scenario();
  delete Game.rooms[target];
  const directive = register();
  const requests: string[] = [];
  colony.observer = { my: true, isActive: () => true };
  colony.commandCenter = { requestRoomObservation: (room: string) => requests.push(room) };
  assert.deepEqual(tick(directive), []);
  assert.deepEqual(requests, [target]);
  delete colony.observer;
  assert.deepEqual(tick(directive), [Roles.scout]);
  Game.rooms[target] = site;
  assert.deepEqual(tick(directive), [Roles.depositMiner]);
  const body = queue[0].setup.create(colony).body;
  assert.equal(body.filter((part: string) => part === c.WORK).length, 10);
  assert.equal(body.filter((part: string) => part === c.CARRY).length, 15);
  assert.equal(body.filter((part: string) => part === c.MOVE).length, 25);
  const miner = unit("miner", Roles.depositMiner, colony.pos);
  delete Game.rooms[target];
  assert.deepEqual(tick(directive), []);
  assert.deepEqual(actions, [["move", "miner", deposit.pos, 1]]);
  Game.rooms[target] = site;
  miner.pos = deposit.pos;
  deposit.cooldown = 1;
  tick(directive);
  assert.deepEqual(actions, []);
  deposit.cooldown = 0;
  tick(directive);
  assert.deepEqual(actions, [["harvest", "miner", deposit]]);
  miner.store.silicon = 745;
  tick(directive);
  assert.deepEqual(actions, [["move", "miner", colony.storage, 1]]);
});

test("one miner makes two trips, respects cooldown and returns the last partial load at the stock limit", () => {
  const {
    register,
    tick,
    unit,
    Roles,
    actions,
    colony,
    storage,
    deposit,
    settings,
    Game,
    c,
    target,
    pos,
  } = scenario();
  settings.maxStock = 1000;
  const directive = register();
  assert.deepEqual(tick(directive), [Roles.depositMiner]);
  const miner = unit("miner", Roles.depositMiner, colony.pos);
  const loads: number[] = [];
  let harvested = 0;
  for (let elapsed = 0; elapsed < 1100 && Game.flags.DP; elapsed++) {
    miner.ticksToLive--;
    deposit.ticksToDecay--;
    deposit.cooldown = Math.max(0, deposit.cooldown - 1);
    assert.deepEqual(tick(directive), []);
    for (const [action, , destination, resource, amount] of actions as [
      string,
      string,
      TestScope,
      string,
      number,
    ][]) {
      if (action === "move") {
        // Resolve the trip with a fixed delay and no collisions.
        const travel = directive.memory.travel;
        miner.ticksToLive -= travel;
        Game.time += travel;
        deposit.cooldown = Math.max(0, deposit.cooldown - travel);
        miner.pos = destination === storage ? colony.pos : pos(target, 24);
      } else if (action === "harvest") {
        assert.equal(destination, deposit);
        assert.equal(deposit.cooldown, 0);
        const yieldPerTick = miner.getActiveBodyparts(c.WORK) * c.HARVEST_DEPOSIT_POWER;
        assert.ok(miner.store.getFreeCapacity() >= yieldPerTick);
        miner.store.silicon = (miner.store.silicon || 0) + yieldPerTick;
        harvested += yieldPerTick;
        deposit.cooldown = deposit.lastCooldown = Math.ceil(
          c.DEPOSIT_EXHAUST_MULTIPLY * harvested ** c.DEPOSIT_EXHAUST_POW,
        );
        deposit.ticksToDecay = c.DEPOSIT_DECAY_TIME;
      } else if (action === "transfer") {
        assert.equal(destination, storage);
        assert.equal(resource, "silicon");
        loads.push(amount);
        storage.store.silicon = (storage.store.silicon || 0) + amount;
        miner.store.silicon -= amount;
      } else if (action === "recycle") {
        assert.equal(miner.store.silicon, 0);
        delete Game.creeps.miner;
      }
    }
  }
  assert.deepEqual(loads, [750, 250]);
  assert.equal(storage.store.silicon, 1000);
  assert.equal(colony.memory.factoryDeposits.silicon, 1000);
  assert.equal(Game.flags.DP, undefined);
});

test("confirmed deliveries alone enable the factory, including split loads across a reset", () => {
  const first = scenario();
  const start = first.register();
  const worker = first.unit("miner", first.Roles.depositMiner);
  worker.store.silicon = 120;
  worker.ticksToLive = 130;
  first.tick(start);
  assert.deepEqual(first.actions, [["move", "miner", first.storage, 1]]);
  worker.pos = first.colony.pos;
  first.storage.store.energy = 999920;
  first.tick(start);
  assert.deepEqual(first.actions, [["transfer", "miner", first.storage, "silicon", 80]]);
  assert.equal(first.colony.memory.factoryDeposits, undefined);

  const { register, tick, unit, Roles, actions, colony, terminal, storage, c, factory, Game } =
    scenario();
  const directive = register(JSON.parse(JSON.stringify(start.memory)));
  const miner = unit("miner", Roles.depositMiner, colony.pos);
  miner.memory = JSON.parse(JSON.stringify(worker.memory));
  miner.store.silicon = 40;
  storage.store.silicon = 80;
  storage.store.energy = 999920;
  terminal.store.energy = 300000;
  tick(directive);
  assert.deepEqual(actions, []);
  assert.equal(colony.memory.factoryDeposits.silicon, 80);
  terminal.store.energy = 0;
  tick(directive);
  assert.deepEqual(actions, [["transfer", "miner", terminal, "silicon", 40]]);
  tick(directive);
  assert.equal(colony.memory.factoryDeposits.silicon, 80);
  miner.store.silicon = 0;
  terminal.store.silicon = 40;
  tick(directive);
  assert.equal(colony.memory.factoryDeposits.silicon, 120);
  assert.deepEqual(actions, [["move", "miner", directive.pos, 1]]);
  const { FactoryProduction } = vm.runInContext("({FactoryProduction})", c);
  const requests: TestScope[] = [];
  colony.hiveClusters = [];
  colony.logisticsNetwork = {
    buffers: [storage, terminal],
    requestInput: (_target: TestScope, order: TestScope) => requests.push(order),
    requestOutput: () => {},
  };
  const production = new FactoryProduction(colony, factory);
  storage.store.energy = 200000;
  storage.store.U = 7000;
  Object.assign(factory.store, { energy: 40, utrium_bar: 20 });
  production.init();
  production.run();
  assert.equal(requests[0].resourceType, "silicon");
  assert.equal(requests[0].amount, 100);
  assert.equal(colony.memory.factoryDeposits.silicon, 120);
  storage.store.silicon = 0;
  terminal.store.silicon = 20;
  factory.store.silicon = 100;
  Game.time++;
  production.refresh();
  production.init();
  production.run();
  assert.deepEqual(actions.at(-1), ["produce", "wire"]);
  assert.equal(colony.memory.factoryDeposits.silicon, 20);
});

test("exhaustion, hostiles, expiry and stock limits recall the miner before removing the flag", () => {
  for (const cause of ["exhausted", "hostile", "expired", "stock", "missing"]) {
    const {
      register,
      tick,
      unit,
      Roles,
      actions,
      colony,
      storage,
      deposit,
      hostiles,
      c,
      settings,
      objects,
      Game,
      target,
    } = scenario();
    const directive = register();
    const miner = unit("miner", Roles.depositMiner);
    tick(directive);
    miner.store.silicon = 50;
    if (cause === "exhausted") deposit.lastCooldown = settings.maxCooldown + 1;
    if (cause === "hostile") hostiles.push({ body: [{ type: c.ATTACK, hits: 100 }] });
    if (cause === "stock") storage.store.silicon = settings.maxStock;
    if (cause === "missing") delete objects.deposit;
    if (cause === "expired") {
      delete Game.rooms[target];
      Game.time = directive.memory.decayAt;
    }
    assert.deepEqual(tick(directive), []);
    assert.deepEqual(actions, [["move", "miner", storage, 1]]);
    miner.pos = colony.pos;
    tick(directive);
    assert.deepEqual(actions, [["transfer", "miner", storage, "silicon", 50]]);
    miner.store.silicon = 0;
    tick(directive);
    assert.deepEqual(actions, [["recycle", "miner"]]);
    assert.equal(colony.memory.factoryDeposits.silicon, 50);
    delete Game.creeps.miner;
    assert.deepEqual(tick(directive), []);
    assert.equal(Game.flags.DP, undefined);
  }
});
