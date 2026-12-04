import { chooseMineTrip, minePickupPriority, mineWaitBudget } from "../src/logistics/minePickup";
import { createStore } from "./helpers/store";
import { classMembers } from "./helpers/source";
import type { TestScope } from "./helpers/types";
import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import ts from "typescript";
import { constants } from "./helpers/constants";
import * as toolkit from "es-toolkit";
import { sortBy } from "es-toolkit/compat";
const helpers = { ...toolkit, sortBy };
const compile = (source: string) =>
  ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  }).outputText;
function method(file: string, className: string, name: string) {
  return classMembers(file, className, [name]);
}
function load(
  source: string,
  scope: TestScope,
  requireModule = () => {
    throw Error("Unexpected dependency");
  },
) {
  const exports: TestScope = {};
  new Function("scope", `with(scope){return function(exports,require){${compile(source)}\n}}`)(
    scope,
  )(exports, requireModule);
  return exports;
}
test("transport predictions leave read-only live cargo unchanged for energy and mineral loads", () => {
  const scope: TestScope = {
    ...helpers,
    getRoomObjectRef: (o: { id: string }) => o.id,
    isResource: () => false,
    getStoreContents: (store: Record<string, number>) => Object.entries(store),
  };
  const Network = load(
    `export class Network {${method("src/logistics/LogisticsNetwork.ts", "LogisticsNetwork", "computePredictedTransporterCarry")}}`,
    scope,
  ).Network;
  const net = Object.assign(new Network(), {
    targetToRequest: { source: 0 },
    requests: [{ resourceType: "energy" }],
    predictedRequestAmount: () => -200,
  });
  const original = Object.freeze(createStore({ energy: 100 }, 1000));
  const transport = { task: { target: { id: "source" } }, store: original };
  assert.deepEqual(net.computePredictedTransporterCarry(transport), { energy: 300 });
  assert.deepEqual(original, { energy: 100 });
  net.requests[0] = { resourceType: "all", target: { store: { energy: 100, H: 100 } } };
  assert.deepEqual(net.computePredictedTransporterCarry(transport), { energy: 200, H: 100 });
  assert.deepEqual(original, { energy: 100 });
  net.predictedRequestAmount = () => -2000;
  assert.deepEqual(net.computePredictedTransporterCarry(transport), { energy: 550, H: 450 });
  net.requests[0] = { resourceType: "energy" };
  assert.deepEqual(net.computePredictedTransporterCarry(transport), { energy: 1000 });
  net.predictedRequestAmount = () => 2000;
  assert.deepEqual(net.computePredictedTransporterCarry(transport), { energy: 0 });
  assert.deepEqual(original, { energy: 100 });
});

test("a singleton logistics request can be assigned without a precomputed rate cache", () => {
  const Network = load(
    `export class Network {${["transporterPreferences", "invalidateCache"]
      .map((name) => method("src/logistics/LogisticsNetwork.ts", "LogisticsNetwork", name))
      .join("\n")}}`,
    helpers,
  ).Network;
  const request = { id: "0" },
    transport = { name: "transport_1" };
  const net = Object.assign(new Network(), {
    requests: [request],
    cache: {
      nextAvailability: { transport_1: [5, {}] },
      predictedTransporterCarry: { transport_1: { energy: 500 } },
      resourceChangeRate: {},
    },
    resourceChangeRate: () => 1,
  });
  assert.equal(net.transporterPreferences(transport)[0], request);
  assert.doesNotThrow(() => net.invalidateCache(transport, request));
  assert.deepEqual(net.cache.nextAvailability, {});
  assert.deepEqual(net.cache.predictedTransporterCarry, {});
  net.cache.resourceChangeRate["0"] = { transport_1: 12, transport_2: 5 };
  net.invalidateCache(transport, request);
  assert.deepEqual(net.cache.resourceChangeRate["0"], { transport_2: 5 });
});

function transporterHarness(
  energy: number,
  predicted = 0,
  choices: { dQ: number; dt: number; targetRef: string }[] = [],
) {
  const haulOrders: TestScope[] = [];
  const storage = { id: "storage", pos: { x: 24, y: 40 } };
  const target = { id: "requestTarget", store: { energy: 0 } };
  const request = { id: "0", target, multiplier: 1, resourceType: "energy", amount: -256 };
  const calls = { park: 0, invalidate: 0 };
  const Tasks = Object.fromEntries(
    ["transfer", "transferAll", "withdraw", "withdrawAll", "pickup"].map((name) => [
      name,
      (target: TestScope, resourceType?: string) => ({
        name,
        target,
        resourceType,
        fork(child: TestScope) {
          child.parent = this;
          return child;
        },
      }),
    ]),
  );
  const scope: TestScope = {
    ...helpers,
    ...constants,
    Tasks,
    Overmind: { overseer: { getDirectivesOfType: () => haulOrders } },
    Game: { rooms: {} } as TestScope,
    getRoomRuins: (room: TestScope) => room.ruins,
    getStoreContents: Object.entries,
    TaskCollectMine: class {
      name = "collectMine";
      constructor(
        public target: TestScope,
        public plannedLoad: number,
      ) {}
      fork(child: TestScope) {
        child.parent = this;
        return child;
      }
    },
    Roles: { worker: "worker", pioneer: "pioneer", upgrader: "upgrader" },
    getRoomObjectRef: (target: TestScope) => target.id,
    roomPositionFindClosestByMultiRoomRange: (_pos: unknown, targets: TestScope[]) => targets[0],
    isResource: () => false,
    isTombstone: () => false,
    isRuin: () => false,
    isDirective: () => false,
    isAnyZerg: () => false,
    deref: (id: string) => (id === storage.id ? storage : target),
  };
  const Transport = load(
    `export class Transport {${[
      "ruinOrders",
      "supplyWithoutStorage",
      "handleTransporter",
      "handleSmolTransporter",
    ]
      .map((name) => method("src/overlords/core/transporter.ts", "TransportOverlord", name))
      .join("\n")}}`,
    scope,
  ).Transport;
  const colony: TestScope = {
    name: "E57S45",
    storage,
    spawns: [],
    extensions: [],
    creeps: [],
    logisticsNetwork: {
      transporterPreferences: () => [request],
      bufferChoices: () => choices,
      predictedRequestAmount: () => predicted,
      invalidateCache: () => calls.invalidate++,
    },
  };
  const overlord = Object.assign(new Transport(), { colony });
  const transporter: TestScope = {
    name: "transport",
    memory: {},
    store: createStore({ energy }, 1200),
    hasMineralsInCarry: false,
    pos: {},
    task: null,
    park() {
      calls.park++;
    },
  };
  return { overlord, transporter, calls, storage, target, request, colony, haulOrders, scope };
}

test("idle colony trucks share ruin trips and deliver the last minerals before picking up energy", () => {
  const h = transporterHarness(0);
  const Order = load(
    `export class Order {${method("src/directives/resource/haul.ts", "DirectiveHaul", "assignRuinTrip")}}`,
    h.scope,
  ).Order;
  const order = Object.assign(new Order(), {
    name: "ruins",
    colony: h.colony,
    pos: { roomName: "remote" },
    totalResources: 2000,
    memory: { roomRuinHaulers: 5 },
    overlords: { haul: { isSuspended: false } },
  });
  const energy = { id: "energy", store: { energy: 1000 } };
  const mixed = { id: "terminal", store: { energy: 900, GH: 100 } };
  h.scope.Game.rooms.remote = { ruins: [energy, mixed] };
  h.colony.storage.store = createStore({}, 10000);
  h.colony.overlords = { logistics: { transporters: [h.transporter] } };
  h.haulOrders.push(order);
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.resourceType, "GH");
  assert.equal(h.transporter.task.target, mixed);
  assert.equal(h.transporter.task.parent.target, h.storage);
  assert.equal(h.transporter.memory.ruinHaul, "ruins");
  assert.equal(h.calls.park, 0);
  mixed.store.GH = 0;
  h.colony.overlords.logistics.transporters.push({
    memory: { ruinHaul: "ruins" },
    hasMineralsInCarry: true,
  });
  assert.equal(order.assignRuinTrip(h.transporter), false);
  h.colony.overlords.logistics.transporters.pop();
  assert.equal(order.assignRuinTrip(h.transporter), true);
  assert.equal(h.transporter.task.resourceType, "energy");
});

function energyTarget(id: string, energy: number, capacity: number) {
  return {
    id,
    pos: { roomName: "E57S45" },
    store: { energy, getFreeCapacity: () => capacity - energy },
  };
}

function workerTarget(role = "worker", energy = 0, work = 2): TestScope {
  return {
    ...energyTarget(role, energy, 100),
    memory: { role },
    spawning: false,
    getActiveBodyparts: () => work,
  };
}

test("a full transport in a new colony delivers to Spawn despite source-only requests", () => {
  const h = transporterHarness(200, -1800, [{ dQ: 0, dt: 2, targetRef: "requestTarget" }]);
  delete h.colony.storage;
  const spawn = energyTarget("spawn", 231, 300);
  h.colony.spawns = [spawn];
  h.colony.creeps = [workerTarget()];
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.name, "transfer");
  assert.equal(h.transporter.task.target, spawn);
  assert.equal(h.transporter.task.resourceType, "energy");
  assert.equal(h.calls.park, 0);
});

test("without Storage, transporters supply extensions after Spawn is full", () => {
  const h = transporterHarness(200);
  delete h.colony.storage;
  h.colony.spawns = [energyTarget("spawn", 300, 300)];
  const extension = energyTarget("extension", 0, 50);
  h.colony.extensions = [extension];
  h.overlord.handleTransporter(h.transporter, undefined);
  assert.equal(h.transporter.task.target, extension);
});

test("without Storage, transporters feed hungry workers even while workers are recharging", () => {
  for (const role of ["worker", "pioneer", "upgrader"]) {
    const h = transporterHarness(200);
    delete h.colony.storage;
    h.colony.spawns = [energyTarget("spawn", 300, 300)];
    const worker = workerTarget(role);
    worker.memory.task = { name: "withdraw" };
    h.colony.creeps = [worker];
    h.overlord.handleSmolTransporter(h.transporter);
    assert.equal(h.transporter.task.target, worker);
    assert.equal(h.transporter.task.resourceType, "energy");
  }
});

test("emergency worker supply skips miners, spawning, remote, full and inactive workers", () => {
  const h = transporterHarness(200);
  delete h.colony.storage;
  const spawning = workerTarget();
  spawning.spawning = true;
  const remote = workerTarget();
  remote.pos.roomName = "E58S42";
  const eligible = workerTarget("worker", 49);
  h.colony.creeps = [
    workerTarget("drone"),
    spawning,
    remote,
    workerTarget("worker", 100),
    workerTarget("worker", 0, 0),
    workerTarget("worker", 50),
    eligible,
  ];
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.target, eligible);
});

test("mixed cargo can still deliver its energy in a colony without Storage", () => {
  const h = transporterHarness(100);
  delete h.colony.storage;
  h.transporter.store.H = 100;
  h.transporter.hasMineralsInCarry = true;
  const worker = workerTarget();
  h.colony.creeps = [worker];
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.name, "transfer");
  assert.equal(h.transporter.task.target, worker);
});

test("empty transports keep collecting energy instead of receiving a delivery task", () => {
  const h = transporterHarness(0, -200, [{ dQ: 200, dt: 10, targetRef: "requestTarget" }]);
  delete h.colony.storage;
  h.colony.spawns = [energyTarget("spawn", 0, 300)];
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.name, "withdraw");
  assert.equal(h.transporter.task.target, h.target);
});

test("Storage colonies retain their existing unload behavior", () => {
  const h = transporterHarness(200);
  h.colony.spawns = [energyTarget("spawn", 0, 300)];
  h.colony.creeps = [workerTarget()];
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.target, h.storage);
});

test("no Storage and no energy consumer leaves loaded cargo intact", () => {
  const h = transporterHarness(200);
  delete h.colony.storage;
  h.colony.spawns = [energyTarget("spawn", 300, 300)];
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task, null);
  assert.equal(h.transporter.store.energy, 200);
});

test("loaded transports return to Storage when the only request is already covered", () => {
  // Live regression: 1200 and 298 energy, one -256 output request, predicted amount 0 and no buffer choices.
  for (const energy of [1200, 298]) {
    const h = transporterHarness(energy);
    h.overlord.handleSmolTransporter(h.transporter);
    assert.equal(h.transporter.task.name, "transfer");
    assert.equal(h.transporter.task.target, h.storage);
    assert.equal(h.calls.park, 0);
    assert.equal(h.calls.invalidate, 1);
  }
});

test("unfulfillable requests unload minerals or park empty transports without zero-amount withdrawals", () => {
  const minerals = transporterHarness(0);
  minerals.transporter.store.H = 100;
  minerals.transporter.hasMineralsInCarry = true;
  minerals.overlord.handleSmolTransporter(minerals.transporter);
  assert.equal(minerals.transporter.task.name, "transferAll");
  assert.equal(minerals.transporter.task.target, minerals.storage);
  const empty = transporterHarness(0, 500, [{ dQ: 0, dt: 10, targetRef: "storage" }]);
  empty.overlord.handleSmolTransporter(empty.transporter);
  assert.equal(empty.transporter.task, null);
  assert.equal(empty.calls.park, 1);
});

test("transports continue useful pickups and deliveries instead of always returning home", () => {
  const pickup = transporterHarness(0, -200, [{ dQ: 200, dt: 10, targetRef: "requestTarget" }]);
  pickup.overlord.handleSmolTransporter(pickup.transporter);
  assert.equal(pickup.transporter.task.name, "withdraw");
  assert.equal(pickup.transporter.task.target, pickup.target);
  const delivery = transporterHarness(300, 200, [{ dQ: 200, dt: 10, targetRef: "requestTarget" }]);
  delivery.overlord.handleSmolTransporter(delivery.transporter);
  assert.equal(delivery.transporter.task.name, "transfer");
  assert.equal(delivery.transporter.task.target, delivery.target);
});

test("a mine booking binds a collection task and its warehouse delivery to the same truck", () => {
  const h = transporterHarness(536, -964, [{ dQ: 964, dt: 90, targetRef: "requestTarget" }]);
  Object.assign(h.request, { mine: { container: h.target } });
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.name, "collectMine");
  assert.equal(h.transporter.task.target, h.target);
  assert.equal(h.transporter.task.parent.name, "transfer");
  assert.equal(h.transporter.task.parent.target, h.colony.storage);
  const via = transporterHarness(536, -1395, [{ dQ: 1395, dt: 116, targetRef: "storage" }]);
  Object.assign(via.request, { mine: { container: via.target } });
  via.overlord.handleSmolTransporter(via.transporter);
  const unload = via.transporter.task;
  assert.equal(unload.name, "transferAll");
  assert.equal(unload.target, via.storage);
  assert.equal(unload.parent.target, via.target);
  assert.equal(unload.parent.plannedLoad, 1395);
  assert.equal(unload.parent.parent.target, via.storage);
});

test("a mine pickup counts a ground pickup towards its target and never extends its wait deadline", () => {
  const game = { time: 100 };
  const Collect = load(
    `export class Collect {${classMembers("src/tasks/instances/collectMine.ts", "TaskCollectMine", ["work", "drop", "isValidTask"])}}`,
    { ...constants, Game: game },
  ).Collect;
  let drops = [{ resourceType: "energy", amount: 100 }];
  const container = { store: createStore({ energy: 1200 }, 2000), pos: { lookFor: () => drops } };
  const loads: number[] = [];
  const wanted: number[] = [];
  const creep = {
    store: createStore({ energy: 0 }, 1500),
    colony: {
      logisticsNetwork: {
        mineWaitTime: (_truck: unknown, _container: unknown, n: number) => {
          wanted.push(n);
          return 3;
        },
      },
    },
    pickup: () => constants.OK,
    withdraw: () => {
      loads.push(game.time);
      return constants.OK;
    },
  };
  const pickup = Object.assign(new Collect(), {
    data: { plannedLoad: 1400 },
    target: container,
    creep,
  });
  pickup.work();
  assert.equal(pickup.data.plannedLoad, 1300);
  drops = [];
  creep.store.energy = 100;
  for (game.time = 101; game.time <= 104; game.time++) pickup.work();
  assert.deepEqual(wanted, [1300, 1300, 1300]);
  assert.deepEqual(loads, [104]);
  assert.equal(pickup.isValidTask(), false);
});

test("remote dispatch sees a same-tick booking, partially loaded trucks and the time needed to get home", () => {
  for (const key of ["ENERGY_REGEN_TIME", "ENERGY_DECAY", "CREEP_LIFE_TIME"])
    vi.stubGlobal(key, constants[key]);
  const Network = load(
    `export class Network {${classMembers("src/logistics/LogisticsNetwork.ts", "LogisticsNetwork", [
      "mineChoice",
      "mineWaitTime",
      "mineTravelTime",
      "resourceChangeRate",
      "transporterPreferences",
    ])}}`,
    {
      ...helpers,
      ...constants,
      chooseMineTrip,
      mineWaitBudget,
      minePickupPriority,
      Game: { time: 10 },
      Pathing: { distance: () => 89 },
    },
  ).Network;
  const box = (id: string) => ({ id, pos: {}, store: createStore({ energy: 800 }, 2000) });
  const request = (id: string, stored: number) => ({
    id,
    multiplier: 1,
    mine: {
      container: box(id),
      homeDistance: 89,
      stock: {
        stored,
        capacity: 2000,
        dropped: 0,
        harvestRate: 10,
        sourceCapacity: 3000,
        sourceEnergy: 3000,
        regeneration: 300,
      },
    },
  });
  const a = request("a", 1000),
    b = request("b", 800);
  const truck = () => ({
    pos: { roomName: "E59S43", isNearTo: () => false },
    store: createStore({ energy: 0 }, 1500),
    ticksToLive: 1000,
    task: null as TestScope | null,
  });
  const first = truck(),
    second = truck();
  const net = Object.assign(new Network(), {
    requests: [a, b],
    targetToRequest: { a: 0, b: 1 },
    colony: {
      storage: {
        id: "warehouse",
        pos: { roomName: "E58S42" },
        store: createStore({ energy: 0 }, 100000),
      },
      overlords: { logistics: { transporters: [first, second] } },
    },
  });
  assert.equal(net.transporterPreferences(second)[0], a);
  first.task = { name: "collectMine", target: a.mine.container, tick: 10, data: {} };
  assert.equal(net.transporterPreferences(second)[0], b);
  second.store.energy = 536;
  assert.equal(net.mineChoice(second, b.mine).dQ, 964);
  second.pos.roomName = "E58S42";
  assert.equal(net.mineChoice(second, b.mine).targetRef, "warehouse");
  second.task = {
    name: "transferAll",
    target: net.colony.storage,
    data: {},
    _parent: { name: "collectMine", _target: { ref: b.mine.container.id } },
  };
  assert.equal(net.mineChoice(first, b.mine), undefined);
  assert.equal(net.mineWaitTime(first, b.mine.container, 1000), 0);
  second.task = null;
  assert.ok(net.mineWaitTime(first, b.mine.container, 1000) > 0);
  second.ticksToLive = 120;
  assert.equal(net.mineChoice(second, b.mine), undefined);
});
