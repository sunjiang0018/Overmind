import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import type { TransportRequest } from "../../src/logistics/TransportRequestGroup";
import { loadBundle } from "../helpers/screeps-runtime";
import { createStore } from "../helpers/store";

test("labs load UH reagents, unload the finished batch and select the next reaction", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  const { EvolutionChamber, TransportRequestGroup, LabStatus } = vm.runInContext(
    "({ EvolutionChamber, TransportRequestGroup, LabStatus })",
    context,
  );
  const lab = (id: string) => ({
    id,
    mineralType: null as ResourceConstant | null,
    store: createStore({ energy: 2000 }, { energy: 2000, U: 3000, H: 3000, O: 3000, UH: 3000 }),
  });
  const utriumLab = lab("input-1");
  const hydrogenLab = lab("input-2");
  const productLab = lab("output");
  const labs = [utriumLab, hydrogenLab, productLab];
  const assets = { U: 7000, H: 7000, L: 7000, O: 7000, UH: 0, LO: 0 };
  const colony = { assets, labs, terminal: {}, state: {} };
  context.Overmind.colonies = { E38N46: colony };
  context.Overmind.terminalNetwork = { getAssets: () => assets };
  const requests = new TransportRequestGroup();
  const chamber = Object.assign(Object.create(EvolutionChamber.prototype), {
    colony,
    memory: {
      activeReaction: { mineralType: "UH", amount: 1600 },
      status: LabStatus.AcquiringMinerals,
      statusTick: context.Game.time,
      stats: { totalProduction: {}, avgUsage: 0 },
    },
    reagentLabs: [utriumLab, hydrogenLab],
    labs,
    productLabs: [productLab],
    labReservations: {},
    neededBoosts: {},
    terminalNetwork: { lockResource() {} },
    transportRequests: requests,
  });
  function supplyRequests() {
    const queued = Object.values<TransportRequest[]>(requests.supplyByID).flat();
    return queued.map(({ target, resourceType, amount }) => [target.id, resourceType, amount]);
  }

  chamber.init();
  assert.equal(chamber.memory.status, LabStatus.LoadingLabs);
  assert.deepEqual(supplyRequests(), [
    ["input-1", "U", 1600],
    ["input-2", "H", 1600],
  ]);

  context.Game.time++;
  requests.refresh();
  utriumLab.mineralType = "U";
  utriumLab.store.U = 400;
  hydrogenLab.mineralType = "O";
  hydrogenLab.store.O = 100;
  chamber.init();
  assert.deepEqual(supplyRequests(), [["input-1", "U", 1200]]);
  const [withdrawal] = requests.withdrawByID[hydrogenLab.id];
  assert.equal(withdrawal.resourceType, "O");
  assert.equal(withdrawal.amount, 100);

  context.Game.time++;
  requests.refresh();
  utriumLab.store.U = 1600;
  delete hydrogenLab.store.O;
  hydrogenLab.mineralType = "H";
  hydrogenLab.store.H = 1600;
  chamber.init();
  assert.equal(chamber.memory.status, LabStatus.Synthesizing);
  assert.deepEqual(supplyRequests(), []);

  context.Game.time++;
  requests.refresh();
  utriumLab.mineralType = null;
  hydrogenLab.mineralType = null;
  delete utriumLab.store.U;
  delete hydrogenLab.store.H;
  productLab.mineralType = "UH";
  productLab.store.UH = assets.UH = 1600;
  chamber.init();
  assert.equal(chamber.memory.status, LabStatus.UnloadingLabs);
  const [productWithdrawal] = requests.withdrawByID[productLab.id];
  assert.equal(productWithdrawal.resourceType, "UH");
  assert.equal(productWithdrawal.amount, 1600);

  context.Game.time++;
  requests.refresh();
  productLab.store.UH = 100;
  chamber.init();
  assert.equal(chamber.memory.status, LabStatus.UnloadingLabs);
  assert.equal(chamber.memory.activeReaction.mineralType, "UH");
  assert.equal(requests.withdrawByID[productLab.id][0].amount, 100);

  context.Game.time++;
  requests.refresh();
  productLab.mineralType = null;
  delete productLab.store.UH;
  chamber.init();
  assert.equal(chamber.memory.status, LabStatus.Idle);
  assert.equal(chamber.memory.activeReaction, undefined);
  chamber.run();
  assert.equal(chamber.memory.activeReaction.mineralType, "LO");
  assert.equal(chamber.memory.activeReaction.amount, 1600);
});

test("empty boost labs request the full reservation and each non-move boost is considered", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  const { EvolutionChamber, Overlord } = vm.runInContext(
    "({ EvolutionChamber, Overlord })",
    context,
  );
  const requests: number[] = [];
  EvolutionChamber.prototype.registerBoosterLabRequests.call(
    {
      labReservations: { lab: { mineralType: "LHO2", amount: 510 } },
      transportRequests: {
        requestInput: (_lab: unknown, _priority: number, opts: { amount: number }) =>
          requests.push(opts.amount),
      },
    },
    [{ id: "lab", mineralType: null, store: { energy: 2000 } }],
  );
  assert.deepEqual(requests, [510]);
  const choices: string[] = [];
  context.Overmind.colonies.E38N46 = {
    evolutionChamber: {
      boostLabFor: (boost: string) => {
        choices.push(boost);
      },
    },
  };
  Overlord.prototype.handleBoosting({
    room: { name: "E38N46" },
    needsBoosts: true,
    getNeededBoosts: () => ({ LHO2: 510, KHO2: 60 }),
  });
  assert.deepEqual(choices, ["LHO2", "KHO2"]);
});

test("operated labs account for larger reactions and unload unusable remainders", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  const { EvolutionChamber, LabStatus } = vm.runInContext(
    "({ EvolutionChamber, LabStatus })",
    context,
  );
  const amount =
    context.LAB_REACTION_AMOUNT + context.POWER_INFO[context.PWR_OPERATE_LAB].effect[1];
  const calls: string[] = [];
  const productLab = (id: string) => ({
    id,
    cooldown: 0,
    mineralType: "UH",
    store: createStore({ UH: 0 }, { UH: 3000 }),
    effects: [{ effect: context.PWR_OPERATE_LAB, level: 2, ticksRemaining: 5 }],
    runReaction() {
      calls.push(id);
      return context.OK;
    },
  });
  const chamber = Object.assign(Object.create(EvolutionChamber.prototype), {
    memory: {
      status: LabStatus.Synthesizing,
      statusTick: context.Game.time,
      activeReaction: { mineralType: "UH", amount: 100 },
      stats: { totalProduction: {} },
    },
    reagentLabs: [
      { mineralType: "U", store: { U: amount + 5 } },
      { mineralType: "H", store: { H: amount + 5 } },
    ],
    productLabs: [productLab("first"), productLab("second"), productLab("reserved")],
    labReservations: { reserved: { mineralType: "XUH2O", amount: 50 } },
    stats() {},
  });
  assert.equal(chamber.activeProductLabs.length, 2);
  chamber.run();
  assert.deepEqual(calls, ["first"]);
  assert.equal(chamber.memory.stats.totalProduction.UH, amount);
  context.Game.time++;
  chamber.reagentLabs[0].store.U = 5;
  chamber.reagentLabs[1].store.H = 5;
  chamber.initLabStatus();
  assert.equal(chamber.memory.status, LabStatus.UnloadingLabs);
});
