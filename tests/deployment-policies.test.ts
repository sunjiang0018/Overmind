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
