import assert from "node:assert/strict";
import ts from "typescript";
import { test } from "vite-plus/test";
import { classMembers } from "./helpers/source";
import { constants } from "./helpers/constants";
import type { TestScope } from "./helpers/types";

function subject(file: string, name: string, members: string[], scope: TestScope = {}): TestScope {
  const code = ts.transpileModule(
    `class Subject { ${classMembers(file, name, members)} } return new Subject();`,
    { compilerOptions: { target: ts.ScriptTarget.ES2024 } },
  ).outputText;
  return new Function("scope", `with (scope) { ${code} }`)({ ...constants, ...scope });
}

for (const room of ["E58S42", "E57S45", "W1N1"]) {
  test(`${room} uses the standard colony roles without a dedicated battle squad`, () => {
    const Role = class {};
    const colony = subject("src/Colony.ts", "Colony", ["spawnMoarOverlords"], {
      DefaultOverlord: Role,
      WorkerOverlord: Role,
      TransportOverlord: Role,
      RandomWalkerScoutOverlord: Role,
      isRcl7SupportTarget: (name: string) => name === "E37N46",
    });
    Object.assign(colony, { name: room, memory: {}, hiveClusters: [] });
    colony.spawnMoarOverlords();
    assert.deepEqual(Object.keys(colony.overlords), ["default", "work", "logistics", "scout"]);
  });
}

test("tower supply uses ordinary energy thresholds even with retained battle memory", () => {
  const requests: TestScope[] = [];
  const towers = [100, 400, 600].map((energy) => ({ store: { energy } }));
  const crawler = subject(
    "src/hiveClusters/sporeCrawler.ts",
    "SporeCrawler",
    ["settings", "registerEnergyRequests"],
    {
      getStoredEnergy: (tower: TestScope) => tower.store.energy,
      getRoomHostiles: () => [{}],
      SporeCrawler: { settings: { requestThreshold: 500, criticalEnergyThreshold: 250 } },
    },
  );
  Object.assign(crawler, {
    towers,
    room: {},
    colony: {
      memory: { southWatch: { restore: { finished: false } } },
      logisticsNetwork: {
        requestInput: (tower: TestScope, options: TestScope) => requests.push({ tower, options }),
      },
    },
  });
  crawler.registerEnergyRequests();
  assert.deepEqual(requests, [
    { tower: towers[0], options: { multiplier: 2, dAmountdt: 10 } },
    { tower: towers[1], options: { multiplier: 1, dAmountdt: 10 } },
  ]);
});

test("retained mine-restart and evacuation settings do not rewrite spawn priorities", () => {
  const hatchery = subject("src/hiveClusters/hatchery.ts", "Hatchery", ["enqueue"]);
  const colony = {
    memory: { restartMiningUntil: 999999999, terminalEvacuation: { returnEnergy: true } },
  };
  Object.assign(hatchery, { colony, productionQueue: {}, productionPriorities: [] });
  for (const role of ["transport", "upgrader", "drone"]) {
    const request = { priority: 500, setup: { role }, overlord: { colony } };
    hatchery.enqueue(request);
    assert.equal(hatchery.productionQueue[500].at(-1), request);
  }
  assert.deepEqual(hatchery.productionPriorities, [500]);
});

test("the former home room uses the ordinary RCL6 upgrader budget", () => {
  const requests: unknown[][] = [];
  const upgrader = subject("src/overlords/core/upgrader.ts", "UpgradingOverlord", ["init"], {
    Setups: { upgraders: { default: { getBodyPotential: () => 10 } } },
    UpgradeSite: { settings: { energyBuffer: 10000 } },
  });
  Object.assign(upgrader, {
    colony: { name: "E58S42", level: 6, assets: { energy: 50000 }, memory: {} },
    upgradeSite: { controller: { ticksToDowngrade: 10000 }, upgradePowerNeeded: 20 },
    wishlist: (...args: unknown[]) => requests.push(args),
  });
  upgrader.init();
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], 2);
  upgrader.colony.assets.energy = 0;
  upgrader.init();
  assert.equal(requests.length, 1);
});

test("controller focus spends the operating surplus within the available upgrade slots", () => {
  const site = subject(
    "src/hiveClusters/upgradeSite.ts",
    "UpgradeSite",
    ["operatingReserve", "surplusEnergy", "getUpgradePowerNeeded", "init"],
    {
      DEFCON: { safe: 0 },
      ColonyStage: { Larva: 0 },
      $: { number: (_: unknown, key: string, compute: () => number) => compute() },
      roomPositionAvailableNeighbors: () =>
        [true, true, false].map((ok) => ({ inRangeTo: () => ok })),
      Setups: { upgraders: { default: { getBodyPotential: () => 9 } } },
      getStoredEnergy: (s: TestScope) => s.store.energy,
      hasMinerals: () => false,
    },
  );
  const requests: TestScope[] = [];
  const bank = { store: { energy: 268000 } };
  const room = { storage: bank, energyCapacityAvailable: 1300 };
  Object.assign(site, {
    room,
    controller: { level: 4, ticksToDowngrade: 10000 },
    battery: {
      id: "input",
      pos: {},
      store: { energy: 0, getCapacity: () => 2000, getFreeCapacity: () => 2000 },
    },
    colony: {
      prioritizesController: true,
      storage: bank,
      state: {},
      defcon: 0,
      stage: 1,
      logisticsNetwork: { requestInput: (_: unknown, opts: TestScope) => requests.push(opts) },
    },
  });
  assert.equal(site.getUpgradePowerNeeded(), 18);
  site.controller.level = 8;
  assert.equal(site.getUpgradePowerNeeded(), constants.CONTROLLER_MAX_UPGRADE_PER_TICK);
  bank.store.energy = 5300;
  site.upgradePowerNeeded = site.getUpgradePowerNeeded();
  site.init();
  assert.deepEqual(requests, [{ amount: 300, dAmountdt: 0 }]);
  bank.store.energy = 5000;
  assert.equal(site.getUpgradePowerNeeded(), 0);
  site.init();
  assert.equal(requests.length, 1);
  bank.store.energy = 268000;
  site.colony.state.bootstrapping = true;
  assert.equal(site.surplusEnergy, 0);
  site.colony.state.bootstrapping = false;
  site.colony.defcon = 1;
  assert.equal(site.surplusEnergy, 0);
});

test("focused RCL4 requests additional upgraders below the standard 100k threshold", () => {
  const requests: number[] = [];
  const overlord = subject("src/overlords/core/upgrader.ts", "UpgradingOverlord", ["init"], {
    Setups: { upgraders: { default: { getBodyPotential: () => 9 } } },
  });
  Object.assign(overlord, {
    room: { energyCapacityAvailable: 1300 },
    colony: { prioritizesController: true, level: 4, assets: { energy: 45000 } },
    upgradeSite: {
      controller: { ticksToDowngrade: 10000 },
      surplusEnergy: 40000,
      upgradePowerNeeded: 27,
    },
    wishlist: (n: number) => requests.push(n),
  });
  overlord.init();
  overlord.upgradeSite.surplusEnergy = 0;
  overlord.init();
  assert.deepEqual(requests, [3]);
});
