import { highwayScenario } from "./highway";
import { createStore } from "./store";
import type { TestScope } from "./types";

export function powerScenario() {
  const world = highwayScenario();
  const { c, colony, bank, Memory, Game, Overmind, storage, terminal, objects, pos, name } = world;
  Memory.settings.powerCollection.enabled = true;
  Memory.settings.powerCollection.minPower = 2500;
  Object.assign(storage.store, { energy: 500000, UH: 1440, UH2O: 720, XUH2O: 720 });
  Object.assign(terminal.store, { LO: 1920, LHO2: 960, XLHO2: 960 });
  const requested: Record<string, number> = {};
  const intents: string[][] = [];
  function lab(id: string) {
    const obj: TestScope = {
      id,
      my: true,
      isActive: () => true,
      pos: pos(name, 24),
      store: createStore({ energy: 2000 }, { energy: 2000 }),
      boostCreep(creep: TestScope) {
        intents.push([creep.name, obj.mineralType]);
        return c.OK;
      },
    };
    objects[id] = obj;
    return obj;
  }
  const attackLab = lab("labA");
  const healLab = lab("labH");
  const moveLab = lab("labM");
  const boostingLabs = [attackLab, healLab];
  colony.evolutionChamber = {
    boostingLabs,
    requestBoosts(boosts: Record<string, number>) {
      for (const [compound, amount] of Object.entries(boosts))
        requested[compound] = (requested[compound] ?? 0) + amount;
    },
    boostLabFor: (compound: string) => boostingLabs.find((l) => l.mineralType === compound),
  };
  function longHaul() {
    boostingLabs.push(moveLab);
    storage.store.ZO = 960;
    Memory.settings.powerCollection.maxRange = 12;
    Memory.settings.powerCollection.minBucket = 3000;
    Game.map.findRoute = () => Array(11);
    world.Pathing.distance = () => 430;
    bank.power = 2880;
    bank.hits = 1239200;
    bank.ticksToDecay = 3224;
  }
  function scan(remaining: number, homes = [colony]) {
    bank.ticksToDecay = remaining;
    Overmind.overseer.handleHighwayMining(homes);
    return Object.values<TestScope>(Game.flags)[0]?.memory;
  }
  return { ...world, requested, intents, attackLab, healLab, moveLab, longHaul, scan };
}
