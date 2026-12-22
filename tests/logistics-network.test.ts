import {
  chooseMineTrip,
  haulLifetime,
  minePickupPriority,
  mineWaitBudget,
} from "../src/logistics/minePickup";
import { createStore } from "./helpers/store";
import { classMembers, transpile } from "./helpers/source";
import type { TestScope } from "./helpers/types";
import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { constants } from "./helpers/constants";
import * as toolkit from "es-toolkit";
import { defaults, max, sortBy } from "es-toolkit/compat";
const helpers = { ...toolkit, sortBy };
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
  new Function("scope", `with(scope){return function(exports,require){${transpile(source)}\n}}`)(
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
      nextAvailability: new Map([["transport_1", [5, {}]]]),
      predictedTransporterCarry: new Map([["transport_1", { energy: 500 }]]),
      resourceChangeRate: new Map(),
    },
    resourceChangeRate: () => 1,
  });
  assert.equal(net.transporterPreferences(transport)[0], request);
  assert.doesNotThrow(() => net.invalidateCache(transport, request));
  assert.equal(net.cache.nextAvailability.size, 0);
  assert.equal(net.cache.predictedTransporterCarry.size, 0);
  net.cache.resourceChangeRate.set(
    "0",
    new Map([
      ["transport_1", 12],
      ["transport_2", 5],
    ]),
  );
  net.invalidateCache(transport, request);
  assert.deepEqual(net.cache.resourceChangeRate.get("0"), new Map([["transport_2", 5]]));
});

function transporterHarness(
  energy: number,
  predicted = 0,
  choices: { dQ: number; dt: number; targetRef: string }[] = [],
) {
  const haulOrders: TestScope[] = [];
  const storage = { id: "storage", pos: { x: 24, y: 40 }, store: createStore({}, 10000) };
  const target = { id: "requestTarget", store: { energy: 0 } };
  const request = { id: "0", target, multiplier: 1, resourceType: "energy", amount: -256 };
  const calls = { park: 0, invalidate: 0 };
  const Tasks = Object.fromEntries(
    ["transfer", "transferAll", "withdraw", "withdrawAll", "pickup", "goToRoom"].map((name) => [
      name,
      (target: TestScope, argument?: string | boolean) => ({
        name,
        target,
        resourceType: typeof argument === "string" ? argument : undefined,
        skipEnergy: name === "transferAll" && argument === true,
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
    Game: { time: 100, rooms: {} } as TestScope,
    getRoomRuins: (room: TestScope) => room.ruins,
    getRoomDangerousHostiles: (room: TestScope) => room.hostiles,
    Pathing: { distance: () => 50 },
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
      "ruinFleetLimit",
      "hasCappedFleet",
      "init",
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
      bestDispatch: () => ({ request, mineRoute: choices[0] }),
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

test("new transporter tombstones request small loads in outposts, on haul routes and at haul sites", () => {
  const scope = {
    ...helpers,
    ...constants,
    getRoomDrops: () => ({}),
    mineralOutpost: () => false,
    getRoomTombstones: (room: TestScope) => room.tombstones,
    Roles: { transport: "transport" },
    LogisticsNetwork: { settings: { droppedEnergyThreshold: 200 } },
    Overmind: { colonyMap: { home: "home", remote: "home" } },
  };
  const Colony = load(
    `export class Colony {${method("src/Colony.ts", "Colony", "tombstones")}}`,
    scope,
  ).Colony;
  const Overseer = load(
    `export class Overseer {${classMembers("src/Overseer.ts", "Overseer", ["registerLogisticsRequests", "registerTombstoneRequests"])}}`,
    scope,
  ).Overseer;
  const tomb = (name: string, my: boolean, energy: number) => ({
    pos: { roomName: "remote" },
    creep: { name, my },
    store: createStore({ energy }, null),
  });
  const home = {
    name: "home",
    tombstones: [tomb("worker_1", true, 20), tomb("transport_2", false, 20)],
  };
  const remote = { name: "remote", tombstones: [tomb("transport_3", true, 0)] };
  const transit = { name: "road", tombstones: [tomb("worker_5", true, 800)] };
  const site = { name: "site", tombstones: [tomb("transport_4", false, 800)] };
  const requestOutput = vi.fn();
  const colony = Object.assign(new Colony(), {
    rooms: [home, remote],
    getCreepsByRole: () => [{ room: remote }, { room: transit }, { room: transit }],
    logisticsNetwork: { requestOutput },
  });
  const overseer = new Overseer();
  overseer.getDirectivesOfType = () => [
    { colony, room: site, overlords: { haul: { isSuspended: false } } },
  ];
  overseer.registerLogisticsRequests(colony);
  assert.equal(requestOutput.mock.calls.length, 0);
  const cargo = tomb("transport_1", true, 20);
  remote.tombstones.push(cargo);
  const roadCargo = tomb("transport_6", true, 10);
  transit.tombstones.push(roadCargo);
  const siteCargo = tomb("transport_7", true, 200);
  site.tombstones.push(siteCargo);
  overseer.registerLogisticsRequests(colony);
  const opts = { resourceType: "all", multiplier: 2 };
  assert.deepEqual(requestOutput.mock.calls, [
    [cargo, opts],
    [roadCargo, opts],
    [siteCargo, opts],
  ]);
});

test("idle transporters withdraw actual tombstone cargo and reserve only what they can carry", () => {
  const loads: Record<string, number>[] = [{ energy: 180 }, { energy: 100, H: 80 }];
  for (const cargo of loads) {
    const h = transporterHarness(0);
    const scope: TestScope = {
      ...h.scope,
      defaults,
      max,
      getDefaultLogisticsMemory: () => ({}),
      Mem: { wrap: () => ({}) },
      roomPositionGetMultiRoomRangeTo: () => 5,
      getTargetedBy: () => [] as string[],
    };
    const Network = load(
      `export class LogisticsNetwork {${classMembers("src/logistics/LogisticsNetwork.ts", "LogisticsNetwork", () => true)}}`,
      scope,
    ).LogisticsNetwork;
    const net = new Network(h.colony);
    h.colony.logisticsNetwork = net;
    h.transporter.store = createStore({}, 150);
    const routine = { id: "container", pos: {}, store: createStore({ energy: 180 }, 2000) };
    const target = { id: "tomb", pos: {}, store: createStore({ ...cargo }, null) };
    net.requestOutput(routine);
    net.requestOutput(target, { resourceType: "all", multiplier: 2 });
    h.overlord.handleSmolTransporter(h.transporter);
    assert.equal(h.transporter.task?.target, target);
    assert.equal(h.transporter.task.name, cargo.H ? "withdrawAll" : "withdraw");

    scope.Roles.transport = "transport";
    scope.Overmind.zerg = { first: { ...h.transporter, roleName: "transport" } };
    scope.getTargetedBy = () => ["first"];
    const next = { name: "next", store: createStore({}, 150), pos: {} };
    assert.equal(net.predictedRequestAmount(next, net.requests[1]), -30);
    scope.Overmind.zerg.second = { ...next, roleName: "transport" };
    scope.getTargetedBy = () => ["first", "second"];
    assert.equal(net.predictedRequestAmount({ ...next, name: "third" }, net.requests[1]), 0);
  }
});

test("ruin orders adopt every hauler even when reassignment shrinks the live roster", () => {
  const Haul = load(
    `export class Haul {${method("src/overlords/situational/hauler.ts", "HaulingOverlord", "init")}}`,
    {},
  ).Haul;
  const logistics = {};
  const haulers: TestScope[] = [];
  const trucks = ["first", "second", "third"].map((name) => ({
    name,
    memory: {} as { ruinHaul?: string },
    store: createStore({}, 100),
    set overlord(next: unknown) {
      assert.equal(next, logistics);
      haulers.splice(haulers.indexOf(this), 1);
    },
  }));
  haulers.push(...trucks);
  const haul = Object.assign(new Haul(), {
    haulers,
    colony: { overlords: { logistics } },
    directive: { name: "ruins", memory: { roomRuinHaulers: 3 } },
  });

  haul.init();

  assert.equal(haulers.length, 0);
  for (const truck of trucks) assert.equal(truck.memory.ruinHaul, "ruins");
});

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

test("a transporter arriving at a ruin order takes an outstanding local tombstone pickup first", () => {
  const h = transporterHarness(0, -180, [{ dQ: 180, dt: 2, targetRef: "requestTarget" }]);
  h.scope.isTombstone = (target: TestScope) => target === h.target;
  const pos = { roomName: "remote" };
  Object.assign(h.target, { pos });
  h.transporter.pos = pos;
  h.transporter.memory.ruinHaul = "ruins";
  const assignRuinTrip = vi.fn(() => true);
  h.haulOrders.push({
    name: "ruins",
    colony: h.colony,
    pos,
    totalResources: 2000,
    memory: { roomRuinHaulers: 2 },
    overlords: { haul: { isSuspended: false } },
    assignRuinTrip,
  });
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.target, h.target);
  assert.equal(h.transporter.task.name, "withdraw");
  assert.equal(assignRuinTrip.mock.calls.length, 0);
});

function ruinAssistHarness() {
  const h = transporterHarness(0);
  const Order = load(
    `export class Order {${classMembers("src/directives/resource/haul.ts", "DirectiveHaul", ["hasAssistEnergy", "assignEnergyAssist", "assignRuinTrip"])}}`,
    h.scope,
  ).Order;
  const target = { pos: {}, ticksToDecay: 300, store: { energy: 3000, H: 500 } };
  const room = { ruins: [{ ...target, store: { energy: 20 } }, target], hostiles: [] };
  h.scope.Game.rooms.E38N45 = room;
  const battery = { pos: {}, store: createStore({}, 2000) };
  Object.assign(h.transporter, {
    pos: { roomName: "E37N46" },
    ticksToLive: 500,
    bodypartCounts: { carry: 10 },
  });
  const secondTruck: TestScope = { ...h.transporter, name: "second", memory: {} };
  const fleet = [h.transporter, secondTruck];
  Object.assign(h.colony, {
    name: "E37N46",
    room: { hostiles: [] },
    roomPlanner: { roadPlanner: { roadCoverage: 1 } },
    state: {},
    storage: undefined,
    hatchery: { batteries: [battery] },
    upgradeSite: {},
    overlords: { logistics: { transporters: fleet } },
  });
  const order = Object.assign(new Order(), {
    name: "ruins",
    colony: { name: "E38N46" },
    pos: { roomName: "E38N45" },
    memory: { roomRuinHaulers: 7, energyAssist: { colony: h.colony.name, extraTransporters: 2 } },
    overlords: { haul: { isSuspended: false } },
  });
  h.haulOrders.push(order);
  return { ...h, order, target, battery, secondTruck, fleet };
}

test("a spare truck on another colony's ruin order takes only energy back to its own battery", () => {
  const h = ruinAssistHarness();
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.memory.ruinHaul, h.order.name);
  const pickup = h.transporter.task;
  assert.equal(pickup.name, "withdraw");
  assert.equal(pickup.resourceType, "energy");
  assert.equal(pickup.target, h.target);
  assert.equal(pickup.parent.target, h.battery);
  assert.equal(pickup.parent.parent.target, h.colony.name);
  h.overlord.handleSmolTransporter(h.secondTruck);
  assert.equal(h.secondTruck.memory.ruinHaul, h.order.name);
});

test("only E38N46 on shard3 caps its ordinary transport fleet at four", () => {
  const h = transporterHarness(0);
  h.colony.name = "E38N46";
  h.colony.roomPlanner = { roadPlanner: { roadCoverage: 1 } };
  h.scope.Game.shard = { name: "shard3" };
  h.scope.Setups = { transporters: { default: { getBodyPotential: () => 30 } } };
  const wishlist = vi.fn();
  Object.assign(h.overlord, {
    transporters: [{ bodypartCounts: { carry: 30 } }],
    memory: {},
    neededTransportPower: () => 105,
    wishlist,
  });
  h.overlord.init();
  assert.equal(wishlist.mock.lastCall?.[0], 4);
  h.overlord.neededTransportPower = () => 130;
  h.overlord.init();
  assert.equal(wishlist.mock.lastCall?.[0], 4);
  h.overlord.neededTransportPower = () => 30;
  h.overlord.init();
  assert.equal(wishlist.mock.lastCall?.[0], 2);
  h.overlord.neededTransportPower = () => 105;
  h.scope.Game.shard.name = "shard2";
  h.overlord.init();
  assert.equal(wishlist.mock.lastCall?.[0], 5);
  h.scope.Game.shard.name = "shard3";
  h.colony.name = "E37N46";
  h.overlord.init();
  assert.equal(wishlist.mock.lastCall?.[0], 5);
});

test("the helper adds two trucks to ordinary logistics until the last known ruin energy expires", () => {
  const h = ruinAssistHarness();
  h.scope.Setups = { transporters: { default: { getBodyPotential: () => 10 } } };
  const wishlist = vi.fn();
  Object.assign(h.overlord, {
    transporters: h.fleet,
    memory: {},
    neededTransportPower: () => 12,
    wishlist,
  });
  h.overlord.init();
  assert.equal(wishlist.mock.calls.at(-1)?.[0], 4);
  delete h.scope.Game.rooms.E38N45;
  h.overlord.init();
  assert.equal(wishlist.mock.calls.at(-1)?.[0], 4);
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.name, "goToRoom");
  assert.equal(h.transporter.task.target, "E38N45");
  h.scope.Game.time += 300;
  h.overlord.init();
  assert.equal(wishlist.mock.calls.at(-1)?.[0], 2);
  h.scope.Game.rooms.E38N45 = { ruins: [{ store: { H: 50 } }] };
  h.overlord.init();
  assert.equal(wishlist.mock.calls.at(-1)?.[0], 2);
});

test("a useful local request takes priority over ruin assistance", () => {
  const h = ruinAssistHarness();
  h.colony.logisticsNetwork.bufferChoices = () => [
    { dQ: 200, dt: 5, targetRef: h.request.target.id },
  ];
  h.colony.logisticsNetwork.predictedRequestAmount = () => -200;
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.target, h.request.target);
  assert.equal(h.transporter.memory.ruinHaul, undefined);
});

test("spare spawn time funds ruin haulers after ordinary replacements and keeps a local fleet", () => {
  const h = ruinAssistHarness();
  h.order.memory.energyAssist.useSpareSpawnCapacity = true;
  h.target.store.energy = 20000;
  Object.assign(h.colony, {
    spawns: [{}],
    upgradeSite: { surplusEnergy: 20000 },
  });
  h.colony.room.energyCapacityAvailable = 1000;
  const setup = { generateBody: () => Array(20).fill("carry"), getBodyPotential: () => 20 };
  Object.assign(h.scope, {
    MEM: { COLONY: "C", OVERLORD: "O" },
    DEFAULT_PRESPAWN: 40,
    Setups: { transporters: { default: setup } },
    OverlordPriority: { tasks: { haul: 1100 } },
  });
  const worker = {
    memory: { data: { origin: h.colony.name } },
    body: Array(48).fill({ type: "work" }),
  };
  const reserver = { ...worker, body: Array(28).fill({ type: "claim" }) };
  h.scope.Game.creeps = { worker, reserver };
  const wishlist = vi.fn();
  Object.assign(h.overlord, {
    transporters: h.fleet,
    memory: {},
    neededTransportPower: () => 20,
    ref: "E37N46>logistics",
    lifetimeFilter: () => h.fleet,
    wishlist,
  });
  h.overlord.init();
  // (95% of one spawn minus a worker and a short-lived reserver) sustains 17 twenty-part trucks.
  assert.equal(wishlist.mock.calls.at(-1)?.[0], 17);
  assert.equal(wishlist.mock.calls.at(-1)?.[2].priority, 1100);
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.memory.ruinHaul, undefined);
  h.fleet.push({ ...h.secondTruck, name: "third", memory: {} });
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.memory.ruinHaul, h.order.name);
  h.overlord.handleSmolTransporter(h.secondTruck);
  assert.equal(h.secondTruck.memory.ruinHaul, undefined);
  h.colony.upgradeSite.surplusEnergy = 100;
  h.overlord.init();
  assert.equal(wishlist.mock.calls.at(-1)?.[0], 2);
  h.colony.upgradeSite.surplusEnergy = 20000;
  h.target.ticksToDecay = 75;
  h.overlord.init();
  assert.equal(wishlist.mock.calls.at(-1)?.[0], 2);
});

const ruinAssistBlockers: Record<string, (h: ReturnType<typeof ruinAssistHarness>) => void> = {
  "another colony is assigned": (h) => (h.order.memory.energyAssist.colony = "other"),
  "the order is suspended": (h) => (h.order.overlords.haul.isSuspended = true),
  "the colony is bootstrapping": (h) => (h.colony.state.bootstrapping = true),
  "home is threatened": (h) => h.colony.room.hostiles.push({}),
  "the target is threatened": (h) => h.scope.Game.rooms.E38N45.hostiles.push({}),
  "the target has never been seen": (h) => delete h.scope.Game.rooms.E38N45,
  "only minerals remain": (h) => (h.scope.Game.rooms.E38N45.ruins = [{ store: { H: 50 } }]),
  "the home battery is full": (h) => (h.battery.store.energy = 2000),
  "the truck cannot get back in time": (h) => (h.transporter.ticksToLive = 90),
  "the ruin decays before pickup": (h) => (h.target.ticksToDecay = 40),
};

test.each(Object.entries(ruinAssistBlockers))(
  "a spare truck stays home when %s",
  (_reason, block) => {
    const h = ruinAssistHarness();
    block(h);
    h.overlord.handleSmolTransporter(h.transporter);
    assert.equal(h.transporter.task, null);
    assert.equal(h.calls.park, 1);
  },
);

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

test("a mixed transporter deposits its minerals before taking another energy job", () => {
  const h = transporterHarness(924, 200, [{ dQ: 200, dt: 10, targetRef: "requestTarget" }]);
  h.transporter.store = createStore({ energy: 924, Z: 576 }, 1500);
  h.transporter.hasMineralsInCarry = true;
  h.request.amount = 200;
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.name, "transferAll");
  assert.equal(h.transporter.task.target, h.storage);
  assert.equal(h.transporter.task.skipEnergy, true);

  h.storage.store.energy = 10000;
  const terminal = { id: "terminal", store: createStore({}, 10000) };
  Object.assign(h.colony, { terminal });
  h.request.amount = -200;
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.target, terminal);
  assert.equal(h.transporter.task.skipEnergy, false);

  Object.assign(h.request, { amount: 200, resourceType: "Z" });
  h.overlord.handleSmolTransporter(h.transporter);
  assert.equal(h.transporter.task.name, "transfer");
  assert.equal(h.transporter.task.target, h.target);
  assert.equal(h.transporter.task.resourceType, "Z");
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
  assert.equal(h.transporter.task.parent.name, "transferAll");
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
      "mineRate",
      "mineCapacity",
      "mineReservations",
      "distanceToStorage",
      "mineChoice",
      "mineWaitTime",
      "mineTravelTime",
      "resourceChangeRate",
      "bestDispatch",
      "bestRequest",
      "transporterPreferences",
    ])}}`,
    {
      ...helpers,
      ...constants,
      chooseMineTrip,
      haulLifetime,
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
  assert.equal(net.bestRequest(second), a);
  first.task = { name: "collectMine", target: a.mine.container, tick: 10, data: {} };
  assert.equal(net.transporterPreferences(second)[0], b);
  assert.equal(net.bestRequest(second), b);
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
  const reservations = vi.spyOn(net, "mineReservations");
  const travel = vi.spyOn(net, "mineTravelTime");
  const storage = vi.spyOn(net, "distanceToStorage");
  second.ticksToLive = 91;
  assert.equal(net.bestDispatch(second).mineRoute, undefined);
  assert.equal(travel.mock.calls.length, 0);
  second.ticksToLive = 1000;
  const decision = net.bestDispatch(second);
  assert.equal(reservations.mock.calls.length, 1);
  assert.equal(storage.mock.calls.length, 1);
  assert.equal(travel.mock.calls.length, 3, "two direct trips and one existing reservation");
  assert.deepEqual(decision.mineRoute, net.mineChoice(second, decision.request.mine));
  second.store.energy = 1500;
  travel.mockClear();
  assert.equal(net.bestDispatch(second).mineRoute.targetRef, "warehouse");
  assert.equal(travel.mock.calls.length, 1, "a full truck only needs the existing reservation");
  assert.equal(travel.mock.calls[0][0], first);
});

test("equally efficient pickup buffers prefer the last choice and leave the input unchanged", () => {
  const direct = { dQ: 300, dt: 30, targetRef: "requestTarget" };
  const viaStorage = { dQ: 600, dt: 60, targetRef: "storage" };
  for (const choices of [
    [direct, viaStorage],
    [viaStorage, direct],
  ]) {
    const original = choices.slice();
    const h = transporterHarness(536, -600, choices);
    h.overlord.handleSmolTransporter(h.transporter);
    assert.equal(h.transporter.task.name, original.at(-1) === direct ? "withdraw" : "transferAll");
    assert.deepEqual(choices, original);
  }
});

test("logistics scores recheck zero rates and expire after assignment or refresh", () => {
  const Network = load(
    `export class Network {${classMembers("src/logistics/LogisticsNetwork.ts", "LogisticsNetwork", [
      "cache",
      "resourceChangeRate",
      "nextAvailability",
      "predictedTransporterCarry",
      "invalidateCache",
      "refresh",
    ])}}`,
    { ...helpers, Mem: { wrap: () => ({}) }, getDefaultLogisticsMemory: () => ({}) },
  ).Network;
  const transport = { name: "constructor" };
  const request = { id: "__proto__", multiplier: 2 };
  const choices = vi
    .fn()
    .mockReturnValueOnce([{ dQ: 0, dt: 1 }])
    .mockReturnValue([
      { dQ: 5, dt: 1 },
      { dQ: 2, dt: 0 },
    ]);
  const net = Object.assign(new Network(), {
    colony: { memory: {} },
    bufferChoices: choices,
    computeNextAvailability: vi.fn(() => [1, {}]),
    computePredictedTransporterCarry: vi.fn(() => ({ energy: 50 })),
  });
  function checkScores(count: number) {
    assert.equal(net.resourceChangeRate(transport, request), 40);
    assert.equal(net.resourceChangeRate(transport, request), 40);
    assert.equal(net.nextAvailability(transport), net.nextAvailability(transport));
    assert.equal(
      net.predictedTransporterCarry(transport),
      net.predictedTransporterCarry(transport),
    );
    assert.equal(choices.mock.calls.length, count + 1);
    assert.equal(net.computeNextAvailability.mock.calls.length, count);
    assert.equal(net.computePredictedTransporterCarry.mock.calls.length, count);
  }
  assert.equal(net.resourceChangeRate(transport, request), 0);
  checkScores(1);
  net.invalidateCache(transport, request);
  checkScores(2);
  net.refresh();
  checkScores(3);
});

test("single-pass dispatch matches the full ranking and evaluates each request once", () => {
  const Network = load(
    `export class Network {${classMembers("src/logistics/LogisticsNetwork.ts", "LogisticsNetwork", ["bestDispatch", "bestRequest", "transporterPreferences"])}}`,
    helpers,
  ).Network;
  const truck = { name: "truck" };
  for (const rates of [
    [],
    [0],
    [3, 3, 1],
    [0, 0, 0],
    [-Infinity, 0, Infinity, Infinity],
    [NaN, 2, NaN, 2],
    [NaN, NaN],
  ]) {
    const requests = rates.map((rate, id) => ({ id, rate }));
    const scored: number[] = [];
    const net = Object.assign(new Network(), {
      requests,
      resourceChangeRate(t: unknown, r: (typeof requests)[number]) {
        assert.equal(t, truck);
        scored.push(r.id);
        return r.rate;
      },
    });
    const expected = net.transporterPreferences(truck)[0];
    scored.length = 0;
    assert.equal(net.bestRequest(truck), expected);
    assert.deepEqual(
      scored,
      rates.map((_, i) => i),
    );
  }
});
