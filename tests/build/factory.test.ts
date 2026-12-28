import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";
import { bindOperator } from "../helpers/operator";
import { createStore } from "../helpers/store";
import type { TestScope } from "../helpers/types";

function scenario() {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  const { FactoryProduction, LogisticsNetwork, TransportOverlord, Zerg, Roles, Pathing } =
    vm.runInContext(
      "({ FactoryProduction, LogisticsNetwork, TransportOverlord, Zerg, Roles, Pathing })",
      context,
    );
  const { Game, Overmind, COMMODITIES } = context;
  const name = "E37N46";
  const room = (Game.rooms[name] = { name, find: () => [] });
  const pos = (x: number, y: number) => new context.RoomPosition(x, y, name);
  context.RoomPosition.prototype.getRangeTo = function (p: RoomPosition) {
    return Math.max(Math.abs(p.x - this.x), Math.abs(p.y - this.y));
  };
  Pathing.distance = () => 2;
  const storage = { id: "storage", room, pos: pos(23, 23), store: createStore({}, 1000000) };
  const terminal = { id: "terminal", room, pos: pos(25, 23), store: createStore({}, 300000) };
  const products: string[] = [];
  const factory = {
    id: "factory",
    room,
    pos: pos(24, 25),
    my: true,
    level: undefined as number | undefined,
    effects: [] as { effect: number; level: number; ticksRemaining: number }[],
    isActive: () => true,
    store: createStore({}, context.FACTORY_CAPACITY),
    cooldown: 0,
    produce(product: string) {
      const recipe = COMMODITIES[product];
      if (recipe.level) {
        assert.equal(this.level, recipe.level);
        assert.ok(
          factory.effects.some(
            (effect) =>
              effect.effect === context.PWR_OPERATE_FACTORY &&
              effect.level === this.level &&
              effect.ticksRemaining > 0,
          ),
        );
      }
      assert.equal(this.cooldown, 0);
      for (const [resource, amount] of Object.entries<number>(recipe.components)) {
        assert.ok(this.store[resource] >= amount);
        this.store[resource] -= amount;
      }
      assert.ok(this.store.getFreeCapacity()! >= recipe.amount);
      this.store[product] = (this.store[product] || 0) + recipe.amount;
      this.cooldown = recipe.cooldown;
      products.push(product);
      return context.OK;
    },
  };
  const colony: TestScope = {
    name,
    room,
    level: 7,
    memory: {},
    state: {},
    storage,
    terminal,
    factory,
    hiveClusters: [],
    prioritizesController: true,
    bunker: { anchor: pos(24, 23) },
  };
  const objects: TestScope = { storage, terminal, factory };
  Game.getObjectById = (id: string) => objects[id] ?? null;
  const network = (colony.logisticsNetwork = new LogisticsNetwork(colony));
  const production = (colony.factoryProduction = new FactoryProduction(colony, factory));
  const logistics = Object.assign(Object.create(TransportOverlord.prototype), { colony });
  const move = (source: TestScope, destination: TestScope, resource: string, amount: number) => {
    assert.ok(amount > 0 && amount <= source.store[resource]);
    assert.ok(amount <= destination.store.getFreeCapacity());
    source.store[resource] -= amount;
    destination.store[resource] = (destination.store[resource] || 0) + amount;
    return context.OK;
  };
  function truck(id: string) {
    const creep = (Game.creeps[id] = {
      name: id,
      id,
      room,
      pos: pos(24, 24),
      body: [],
      ticksToLive: 1200,
      memory: { role: Roles.transport, C: name, task: null },
      store: createStore({}, 1000),
      withdraw(target: TestScope, resource: string, amount: number) {
        return move(target, this, resource, amount);
      },
      transfer(target: TestScope, resource: string, amount: number) {
        return move(this, target, resource, amount);
      },
    });
    return new Zerg(creep);
  }
  const hauler = truck("truck");
  function init() {
    Game.time++;
    if (factory.cooldown) factory.cooldown--;
    Overmind.cache.refresh();
    hauler.refresh();
    network.refresh();
    production.refresh();
    for (const operator of Object.values<TestScope>(Overmind.directives)) {
      operator.refresh();
      operator.init();
    }
    production.init();
    assert.ok(network.requests.length <= 1);
    return network.requests[0];
  }
  function simulate(ticks: number) {
    for (let i = 0; i < ticks; i++) {
      const order = init();
      for (const operator of Object.values<TestScope>(Overmind.directives)) operator.run();
      if (hauler.isIdle && order) logistics.handleSmolTransporter(hauler);
      production.run();
      if (hauler.hasValidTask) assert.equal(hauler.run(), context.OK);
    }
  }
  return {
    context,
    colony,
    factory,
    storage,
    terminal,
    production,
    products,
    network,
    logistics,
    truck,
    hauler,
    init,
    simulate,
  };
}

test("the mobile fleet stages and retrieves all seven mineral pairs using the engine recipes", () => {
  const { storage, terminal, factory, products, simulate } = scenario();
  storage.store.energy = 200000;
  for (const [raw, packed] of [
    ["H", "reductant"],
    ["O", "oxidant"],
    ["U", "utrium_bar"],
    ["L", "lemergium_bar"],
    ["K", "keanium_bar"],
    ["Z", "zynthium_bar"],
    ["X", "purifier"],
  ]) {
    terminal.store[raw] = 20500;
    simulate(30);
    assert.equal(products.at(-1), packed);
    assert.equal(terminal.store[raw], 20000);
    assert.equal(storage.store[packed], 100);
    terminal.store[raw] = 6500;
    simulate(30);
    assert.equal(products.at(-1), raw);
    assert.equal(storage.store[raw], 500);
    assert.equal(storage.store[packed], 0);
    assert.equal(factory.store.getUsedCapacity(), 0);
  }
  assert.equal(products.length, 14);
  assert.equal(storage.store.energy, 200000 - 14 * 200);
});

test("battery batches stop at the reserve, respect cooldown, and unpack before minerals", () => {
  const { storage, terminal, factory, products, simulate } = scenario();
  storage.store.energy = 502400;
  simulate(65);
  assert.deepEqual(products, Array(4).fill("battery"));
  assert.equal(storage.store.energy, 500000);
  assert.equal(storage.store.battery, 200);
  storage.store.energy = 99000;
  terminal.store.utrium_bar = 100;
  simulate(55);
  assert.deepEqual(products.slice(4), ["energy", "energy"]);
  assert.equal(storage.store.energy, 100000);
  assert.equal(storage.store.battery, 100);
  assert.equal(factory.store.getUsedCapacity(), 0);
  storage.store.energy += 200;
  simulate(35);
  assert.equal(products.at(-1), "U");
  assert.equal(storage.store.energy, 100000);
});

test("one truck claims each load, counts its existing cargo and limits both transfer legs", () => {
  const { storage, factory, init, truck, hauler, logistics, network } = scenario();
  storage.store.energy = 500600;
  factory.store.energy = 150;
  hauler.store.energy = 50;
  assert.equal(init().amount, 450);
  logistics.handleSmolTransporter(hauler);
  assert.equal(hauler.task.target, storage);
  assert.equal(hauler.task.data.amount, 400);
  assert.equal(hauler.task.parent.target, factory);
  assert.equal(hauler.task.parent.data.amount, 450);
  const other = truck("other");
  other.park = () => {};
  logistics.handleSmolTransporter(other);
  assert.equal(other.task, null);
  assert.equal(init(), undefined);
  assert.equal(hauler.run(), 0);
  assert.equal(init(), undefined);
  assert.equal(hauler.run(), 0);
  assert.equal(factory.store.energy, 600);
  assert.equal(network.requests.length, 0);
});

test("a full factory clears stale stock before expanding batteries and uses terminal space", () => {
  const { storage, terminal, factory, hauler, init, logistics, production, products } = scenario();
  storage.store.H = 1000000;
  factory.store.battery = 50;
  factory.store.U = 49950;
  const output = init();
  assert.equal(output.resourceType, "U");
  assert.equal(output.amount, -49950);
  production.run();
  assert.equal(products.length, 0);
  logistics.handleSmolTransporter(hauler);
  assert.equal(hauler.task.target, factory);
  assert.equal(hauler.task.data.amount, 1000);
  assert.equal(hauler.task.parent.target, terminal);
  assert.equal(hauler.run(), 0);
  init();
  production.run();
  assert.deepEqual(products, ["energy"]);
  assert.equal(hauler.run(), 0);
  assert.equal(terminal.store.U, 1000);
});

test("a load of unpacked energy on its way home does not trigger another battery order", () => {
  const { storage, factory, init, hauler, logistics } = scenario();
  storage.store.energy = 99500;
  storage.store.battery = 100;
  factory.store.energy = 500;
  assert.equal(init().amount, -500);
  logistics.handleSmolTransporter(hauler);
  assert.equal(hauler.run(), 0);
  assert.equal(hauler.task.target, storage);
  assert.equal(init(), undefined);
  assert.equal(hauler.run(), 0);
  assert.equal(init(), undefined);
});

test("a recipe change recovers old inputs and a partial load never consumes the next batch", () => {
  const { storage, factory, init, hauler, logistics, products, simulate } = scenario();
  storage.store.energy = 200000;
  storage.store.U = 20000;
  factory.store.U = 500;
  factory.store.energy = 350;
  assert.equal(init().amount, -150);
  logistics.handleSmolTransporter(hauler);
  assert.equal(hauler.task.data.amount, 150);
  assert.equal(hauler.run(), 0);
  assert.equal(factory.store.energy, 200);
  storage.store.H = 6500;
  storage.store.reductant = 100;
  assert.equal(init().resourceType, "U");
  simulate(60);
  assert.deepEqual(products, ["H", "utrium_bar"]);
  assert.equal(factory.store.getUsedCapacity(), 0);
});

test("idle factories keep unrelated goods and wait for a whole batch of surplus", () => {
  const { storage, terminal, factory, init, simulate, products } = scenario();
  storage.store.energy = 500599;
  terminal.store.X = 20499;
  factory.store.wire = 750;
  assert.equal(init(), undefined);
  storage.store.energy++;
  simulate(30);
  assert.deepEqual(products, ["battery"]);
  assert.equal(storage.store.energy, 500000);
  assert.equal(factory.store.wire, 750);
  assert.equal(terminal.store.X, 20499);
  assert.equal(init(), undefined);
});

test("shortages wait for complete ingredients and space to return an expanded load", () => {
  const { storage, terminal, factory, init, production, products } = scenario();
  storage.store.energy = 100199;
  terminal.store.oxidant = 100;
  assert.equal(init(), undefined);
  storage.store.energy = 99000;
  storage.store.battery = 49;
  assert.equal(init(), undefined);
  storage.store.wire = storage.store.getFreeCapacity()!;
  terminal.store.wire = terminal.store.getFreeCapacity()!;
  factory.store.battery = 50;
  assert.equal(init(), undefined);
  production.run();
  assert.deepEqual(products, []);
  terminal.store.wire -= 500;
  init();
  production.run();
  assert.deepEqual(products, ["energy"]);
});

test("inactive or missing factories, recovery and evacuation do not schedule factory work", () => {
  const { colony, storage, factory, production, init, products } = scenario();
  storage.store.energy = 600000;
  factory.store.energy = 600;
  const paused = () => {
    assert.equal(init(), undefined);
    production.run();
    assert.deepEqual(products, []);
  };
  colony.level = 6;
  paused();
  colony.level = 7;
  for (const flag of ["bootstrapping", "isEvacuating", "isRebuilding"]) {
    colony.state[flag] = true;
    paused();
    delete colony.state[flag];
  }
  factory.my = false;
  paused();
  factory.my = true;
  factory.isActive = () => false;
  paused();
  factory.isActive = () => true;
  colony.factory = undefined;
  paused();
  colony.factory = factory;
  colony.level = 8;
  init();
  production.run();
  assert.deepEqual(products, ["battery"]);
});

test("local orders make missing bars, process deposits and stop at the first whole batch above target", () => {
  const { colony, storage, terminal, factory, products, simulate } = scenario();
  colony.memory.factory = { targets: { invalid: 1, energy: 1, wire: 21 } };
  storage.store.energy = 100280;
  storage.store.U = 7500;
  terminal.store.silicon = 200;
  factory.store.mist = 75;
  simulate(85);
  assert.deepEqual(products, ["utrium_bar", "wire", "wire"]);
  assert.equal(storage.store.energy, 100000);
  assert.equal(storage.store.U, 7000);
  assert.equal(storage.store.utrium_bar, 60);
  assert.equal(storage.store.wire, 40);
  assert.equal(factory.store.mist, 75);
  assert.equal(factory.store.getUsedCapacity(), 75);
  assert.equal(colony.memory.factoryCargo, undefined);
});

test("the mobile fleet processes only delivered batches of all four highway resources", () => {
  const { colony, storage, terminal, factory, products, simulate } = scenario();
  const inputs = [
    ["silicon", "U", "wire"],
    ["biomass", "L", "cell"],
    ["metal", "Z", "alloy"],
    ["mist", "K", "condensate"],
  ];
  storage.store.energy = 200000;
  colony.memory.factoryDeposits = {};
  for (const [raw, mineral] of inputs) {
    storage.store[mineral] = 7500;
    terminal.store[raw] = 500;
    colony.memory.factoryDeposits[raw] = 250;
  }
  simulate(280);
  for (const [raw, mineral, product] of inputs) {
    assert.equal(products.filter((name) => name === product).length, 2);
    assert.equal(storage.store[product], 40);
    assert.equal(storage.store[mineral], 7000);
    assert.equal(terminal.store[raw], 300);
    assert.equal(colony.memory.factoryDeposits[raw], 50);
  }
  assert.equal(factory.store.getUsedCapacity(), 0);
  assert.equal(colony.memory.factory, undefined);
});

test("explicit factory orders take priority and cap automatic batches even after a failed intent", () => {
  const { colony, storage, factory, products, simulate, context } = scenario();
  storage.store.energy = 200000;
  storage.store.U = 7500;
  storage.store.silicon = 300;
  colony.memory.factoryDeposits = { silicon: 200 };
  colony.memory.factory = { targets: { wire: 20 } };
  const produce = factory.produce;
  factory.produce = () => context.ERR_BUSY;
  simulate(15);
  assert.equal(colony.memory.factoryDeposits.silicon, 200);
  factory.produce = produce;
  simulate(80);
  assert.deepEqual(products, ["utrium_bar", "wire"]);
  assert.equal(colony.memory.factoryDeposits.silicon, 100);
  delete colony.memory.factory;
  simulate(50);
  assert.deepEqual(products, ["utrium_bar", "wire", "wire"]);
  assert.equal(colony.memory.factoryDeposits, undefined);
  assert.equal(storage.store.silicon, 100);
});

test("commodity orders reserve space for all inputs and collect cancelled batches after a reset", () => {
  const { colony, storage, factory, init, simulate } = scenario();
  storage.store.energy = 200000;
  storage.store.silicon = 400;
  storage.store.utrium_bar = 80;
  factory.store.mist = 49900;
  colony.memory.factory = { targets: { wire: 80 } };
  assert.equal(init().resourceType, "mist");
  factory.store.mist = 0;
  factory.store.silicon = 400;
  init();
  const restored = scenario();
  restored.colony.memory = JSON.parse(JSON.stringify(colony.memory));
  delete restored.colony.memory.factory;
  restored.storage.store.energy = 200000;
  restored.factory.store.silicon = 400;
  restored.factory.store.mist = 100;
  restored.simulate(10);
  assert.equal(restored.storage.store.silicon, 400);
  assert.equal(restored.factory.store.mist, 100);
  assert.equal(restored.colony.memory.factoryCargo, undefined);
  simulate(75);
  assert.equal(storage.store.wire, 80);
});

function poweredFactory() {
  const world = scenario();
  const { context, colony, storage, factory } = world;
  const { creep, actions, flag } = bindOperator(context, colony);
  const power = context.PWR_OPERATE_FACTORY;
  colony.level = 8;
  colony.memory.factory = { targets: { composite: 20 } };
  storage.store.energy = 200000;
  Object.assign(factory.store, context.COMMODITIES.composite.components);
  creep.powers[power] = { level: 1, cooldown: 0 };
  creep.store.ops = context.POWER_INFO[power].ops;
  return { ...world, creep, actions, flag, power };
}

test("first use needs explicit permission, exactly matching levels and one ready batch", () => {
  const { colony, factory, creep, actions, products, simulate, power, flag } = poweredFactory();
  simulate(1);
  colony.memory.factory.assignLevel = 2;
  simulate(1);
  colony.memory.factory.assignLevel = 1;
  factory.level = 2;
  simulate(1);
  factory.level = undefined;
  creep.powers[power].level = 3;
  simulate(1);
  creep.powers[power].level = 1;
  creep.powers[power].cooldown = 8;
  simulate(1);
  creep.powers[power].cooldown = 0;
  flag.memory.powerPriorities = [];
  simulate(1);
  delete flag.memory.powerPriorities;
  factory.cooldown = 2;
  simulate(1);
  assert.deepEqual(actions, []);
  assert.deepEqual(products, []);
  simulate(20);
  assert.ok(actions.length > 0);
  assert.deepEqual(actions[0], ["use", power, factory]);
  assert.deepEqual(products, []);
});

test("only one operator spends OPS, failed casts retry and production waits for the actual effect", () => {
  const { context, colony, factory, creep, actions, products, power, simulate, storage } =
    poweredFactory();
  factory.level = 1;
  const second = bindOperator(context, colony, "Operator2");
  second.creep.powers[power] = { level: 1, cooldown: 0 };
  second.creep.store.ops = 100;
  const use = creep.usePower;
  creep.usePower = () => context.ERR_NOT_ENOUGH_RESOURCES;
  simulate(1);
  assert.deepEqual(products, []);
  creep.usePower = use;
  simulate(1);
  assert.deepEqual(actions, [["use", power, factory]]);
  assert.deepEqual(products, []);
  factory.effects = [{ effect: power, level: 1, ticksRemaining: 1000 }];
  simulate(12);
  assert.deepEqual(products, ["composite"]);
  assert.equal(storage.store.composite, 20);
  assert.equal(actions.length, 1);
  assert.deepEqual(second.actions, []);
});

test("a pre-operated factory can run without a flag, but wrong, expired or unrelated effects never qualify", () => {
  const { colony, factory, storage, products, context, simulate } = scenario();
  storage.store.energy = 200000;
  colony.memory.factory = { targets: { crystal: 6 } };
  factory.level = 2;
  Object.assign(factory.store, context.COMMODITIES.crystal.components);
  factory.effects = [
    { effect: context.PWR_OPERATE_FACTORY, level: 2, ticksRemaining: 0 },
    { effect: context.PWR_OPERATE_FACTORY, level: 1, ticksRemaining: 45 },
    { effect: context.PWR_OPERATE_STORAGE, level: 2, ticksRemaining: 45 },
  ];
  simulate(1);
  assert.deepEqual(products, []);
  factory.effects[0].ticksRemaining = 50;
  simulate(30);
  assert.deepEqual(products, ["crystal"]);
  assert.equal(storage.store.crystal, 6);
});

test("the assigned operator collects only missing OPS before moving into factory range", () => {
  const { context, factory, terminal, actions, creep, power, simulate } = poweredFactory();
  factory.level = 1;
  creep.store.ops = 60;
  terminal.store.ops = 50;
  simulate(1);
  assert.deepEqual(actions.shift(), ["withdraw", terminal, "ops", 40]);
  creep.store.ops += 40;
  creep.pos = new context.RoomPosition(14, 14, creep.room.name);
  simulate(1);
  assert.deepEqual(actions.shift(), ["move", factory, context.POWER_INFO[power].range]);
  creep.pos = factory.pos;
  simulate(1);
  assert.deepEqual(actions, [["use", power, factory]]);
});

test("all commodity recipes accept exactly one local batch and deliver the product", () => {
  const { context } = scenario();
  const rawMaterials = ["energy", "H", "O", "U", "L", "K", "Z", "X", "G"];
  for (const [product, recipe] of Object.entries<CommodityEntry>(context.COMMODITIES)) {
    if (rawMaterials.includes(product)) continue;
    const { colony, factory, storage, simulate, products } = scenario();
    colony.memory.factory = { targets: { [product]: recipe.amount } };
    if (recipe.level) {
      factory.level = recipe.level;
      factory.effects = [
        { effect: context.PWR_OPERATE_FACTORY, level: recipe.level, ticksRemaining: 1000 },
      ];
    }
    for (const raw of rawMaterials) storage.store[raw] = raw === "energy" ? 100000 : 7000;
    for (const [resource, amount] of Object.entries(recipe.components)) {
      storage.store[resource] = (storage.store[resource] || 0) + amount;
    }
    simulate(40);
    assert.deepEqual(products, [product], product);
    assert.equal(storage.store[product], recipe.amount, product);
    assert.equal(storage.store.energy, 100000, product);
    assert.equal(factory.store.getUsedCapacity(), 0, product);
  }
});

test("a missing lower-level component skips an order without blocking another local recipe", () => {
  const { colony, context, storage, factory, products, simulate } = scenario();
  factory.level = 2;
  factory.effects = [{ effect: context.PWR_OPERATE_FACTORY, level: 2, ticksRemaining: 1000 }];
  colony.memory.factory = { targets: { transistor: 1, wire: 20 } };
  storage.store.energy = 200000;
  storage.store.silicon = 100;
  storage.store.utrium_bar = 20;
  storage.store.reductant = 85;
  simulate(30);
  assert.deepEqual(products, ["wire"]);
  assert.equal(storage.store.wire, 20);
  storage.store.switch = 4;
  simulate(30);
  assert.deepEqual(products, ["wire", "transistor"]);
  assert.equal(storage.store.transistor, 1);
  assert.equal(storage.store.wire, 5);
});
