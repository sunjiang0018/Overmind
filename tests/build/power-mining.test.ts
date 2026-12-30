import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { highwayScenario as scenario } from "../helpers/highway";
import { powerScenario } from "../helpers/power";
import { createStore } from "../helpers/store";
import type { TestScope } from "../helpers/types";

test("idle observer scans highways, explicit requests win, and a single visible tick pins a viable home", () => {
  const { c, Memory, Game, CommandCenter, colony, target, Overmind, tile, bank, Pathing } =
    scenario();
  const seen: string[] = [];
  const center = Object.assign(Object.create(CommandCenter.prototype), {
    colony,
    pos: colony.pos,
    observer: {
      my: true,
      isActive: () => true,
      observeRoom(room: string) {
        seen.push(room);
        return c.OK;
      },
    },
  });
  Game.time = 1200;
  center.runObserver();
  assert.equal(seen.length, 0);
  Memory.settings.powerCollection.enabled = true;
  const scan = () => Overmind.overseer.handleHighwayMining([colony]);
  Game.cpu.bucket = 4000;
  center.runObserver();
  scan();
  assert.equal(seen.length, 0);
  assert.equal(Object.keys(Game.flags).length, 0);
  center.requestRoomObservation("E37N47");
  center.runObserver();
  assert.deepEqual(seen, ["E37N47"]);
  center.observeRoom = undefined;
  Game.cpu.bucket = 4001;
  for (let i = 0; i < 80; i++) {
    Game.time++;
    center.runObserver();
  }
  assert.ok(seen.includes(target));
  assert.equal(seen.length, 81);
  colony.state.bootstrapping = true;
  scan();
  colony.state.bootstrapping = false;
  colony.room.energyCapacityAvailable = 4200;
  scan();
  colony.room.energyCapacityAvailable = 5600;
  bank.power = 200;
  scan();
  bank.power = 5000;
  bank.ticksToDecay = 2000;
  scan();
  bank.ticksToDecay = 4000;
  Pathing.distance = () => undefined;
  scan();
  assert.equal(Object.keys(Game.flags).length, 0);
  Pathing.distance = () => 90;
  scan();
  const [flag] = Object.values<TestScope>(Game.flags);
  assert.equal(flag.pos, tile);
  assert.equal(flag.memory.C, colony.name);
  assert.equal(flag.memory.totalResources, 5000);
  assert.equal(flag.memory.travel, 90);
  Overmind.registerDirectives(true);
  scan();
  assert.equal(Object.keys(Game.flags).length, 1);
});

test("automatic dispatch picks the nearest available colony and reserves it immediately", () => {
  const { Overmind, Game, Memory, objects, target, bank, colony, pos, Pathing } = scenario();
  Memory.settings.powerCollection.enabled = true;
  const closer = { ...colony, name: "E39N46", pos: pos("E39N46") };
  objects.second = { ...bank, id: "second", pos: pos(target, 12) };
  objects.third = { ...bank, id: "third", pos: pos(target, 37) };
  Pathing.distance = (start: RoomPosition) => (start === closer.pos ? 48 : 85);
  Overmind.overseer.handleHighwayMining([colony, closer]);
  const flags = Object.values<TestScope>(Game.flags);
  assert.equal(flags.length, 2);
  assert.equal(flags.find((flag) => flag.pos === bank.pos)?.memory.C, closer.name);
  assert.equal(flags.find((flag) => flag.pos === objects.second.pos)?.memory.C, colony.name);
});

test("an incomplete path defers manual dispatch and retries without removing the flag", () => {
  const { Game, register, Pathing, Roles, tick } = scenario();
  const directive = register();
  let searches = 0;
  Pathing.distance = () => (++searches === 1 ? undefined : 88);
  for (let i = 0; i < 25; i++) assert.deepEqual(tick(directive), []);
  assert.equal(searches, 1);
  assert.ok(Game.flags.PB);
  assert.deepEqual(tick(directive), [Roles.drill, Roles.coolant, Roles.coolant]);
  assert.equal(directive.travel, 88);
});

test("a manual flag scouts an unseen site, remembers the bank and replaces only necessary waves", () => {
  const { Game, site, target, register, tick, Roles, unit, queue, bank, colony } = scenario();
  delete Game.rooms[target];
  const directive = register();
  assert.deepEqual(tick(directive), [Roles.scout]);
  Game.rooms[target] = site;
  assert.deepEqual(tick(directive), [Roles.drill, Roles.coolant, Roles.coolant]);
  const bodies = queue.map((request) => request.setup.create(colony).body);
  assert.deepEqual(
    bodies.map((body) => body.length),
    [48, 32, 32],
  );
  delete Game.rooms[target];
  assert.deepEqual(tick(directive), [Roles.drill, Roles.coolant, Roles.coolant]);
  assert.equal(directive.remainingPower, 5000);
  Game.rooms[target] = site;
  const drill = unit("miner", Roles.drill);
  unit("first", Roles.coolant);
  unit("second", Roles.coolant);
  drill.ticksToLive = 300;
  assert.deepEqual(tick(directive), [Roles.drill]);
  bank.hits = 100000;
  assert.deepEqual(tick(directive), Array(4).fill(Roles.transport));
  assert.equal(directive.memory.state, 2);
});

test("only successful in-range healing supports attacks and the last hit waits for nearby trucks", () => {
  const { Game, bank, actions, register, tick, Roles, unit, pos, target, c } = scenario();
  const directive = register();
  const drill = unit("miner", Roles.drill);
  const attacked = () => actions.some(([name]) => name === "attack");
  tick(directive);
  assert.equal(attacked(), false);
  const first = unit("healer", Roles.coolant);
  const heal = first.heal;
  first.heal = () => c.ERR_NOT_IN_RANGE;
  tick(directive);
  assert.equal(attacked(), false);
  first.heal = heal;
  drill.hits -= 120;
  tick(directive);
  assert.equal(attacked(), false);
  unit("second", Roles.coolant);
  tick(directive);
  assert.equal(attacked(), true);
  bank.hits = 720;
  tick(directive);
  assert.equal(attacked(), false);
  for (let i = 0; i < 4; i++) unit("truck" + i, Roles.transport, pos(target, 22));
  assert.deepEqual(tick(directive), []);
  assert.equal(attacked(), true);
  delete Game.creeps.truck0;
  tick(directive);
  assert.equal(attacked(), false);
  bank.ticksToDecay = 7;
  tick(directive);
  assert.equal(attacked(), true);
});

test("haulers reserve the bank ruin, ignore unrelated cargo and confirm partial deposits next tick", () => {
  const {
    name,
    c,
    pos,
    objects,
    tile,
    register,
    tick,
    Roles,
    unit,
    actions,
    terminal,
    storage,
    Game,
    colony,
  } = scenario();
  const directive = register();
  tick(directive);
  delete objects.bank;
  objects.energy = {
    pos: tile,
    look: c.LOOK_RESOURCES,
    resourceType: c.RESOURCE_ENERGY,
    amount: 2000,
  };
  const ruin = (objects.ruin = {
    pos: tile,
    look: c.LOOK_RUINS,
    store: createStore({ power: 2000 }, null),
    structure: { id: "bank", structureType: c.STRUCTURE_POWER_BANK },
  });
  const a = unit("a", Roles.transport),
    b = unit("b", Roles.transport);
  assert.deepEqual(tick(directive), []);
  assert.deepEqual(actions, [
    ["withdraw", "a", ruin, "power", 1600],
    ["withdraw", "b", ruin, "power", 400],
  ]);
  assert.equal(directive.memory.state, 3);
  delete objects.ruin;
  a.store.power = 1600;
  b.store.power = 400;
  a.pos = b.pos = pos(name);
  terminal.store.energy = 299900;
  tick(directive);
  assert.equal(directive.memory.state, 4);
  assert.equal(directive.memory.totalCollected, 0);
  assert.deepEqual(actions, [
    ["transfer", "a", terminal, "power", 100],
    ["transfer", "b", storage, "power", 400],
  ]);
  a.store.power = 1500;
  terminal.store.energy = 300000;
  b.transfer = () => c.ERR_FULL;
  tick(directive);
  assert.equal(directive.memory.totalCollected, 100);
  assert.deepEqual(actions, [["transfer", "a", storage, "power", 1500]]);
  a.store.power = 0;
  b.transfer = () => c.OK;
  tick(directive);
  assert.equal(directive.memory.totalCollected, 1600);
  assert.equal(a.memory.O, colony.overlords.logistics.ref);
  b.store.power = 0;
  tick(directive);
  assert.equal(directive.memory.totalCollected, 2000);
  tick(directive);
  assert.equal(Game.flags.PB, undefined);
});

test("a hostile at the loot site recalls empty trucks and loaded trucks wait for deposit space", () => {
  const {
    objects,
    register,
    tick,
    hostiles,
    c,
    unit,
    Roles,
    actions,
    pos,
    name,
    terminal,
    storage,
    tile,
    colony,
  } = scenario();
  const directive = register();
  tick(directive);
  delete objects.bank;
  objects.power = {
    pos: tile,
    look: c.LOOK_RESOURCES,
    resourceType: c.RESOURCE_POWER,
    amount: 3600,
  };
  hostiles.push({ body: [{ type: c.ATTACK, hits: 100 }] });
  unit("loaded", Roles.transport, pos(name), 800);
  unit("empty", Roles.transport);
  terminal.store.energy = 300000;
  storage.store.energy = 1000000;
  assert.deepEqual(tick(directive), []);
  assert.equal(directive.memory.state, 4);
  assert.deepEqual(actions, [["move", "empty", colony.pos, 3]]);
  storage.store.energy = 0;
  assert.deepEqual(tick(directive), []);
  assert.deepEqual(actions[0], ["transfer", "loaded", storage, "power", 800]);
});

test("loose power survives a reset and an empty tile or expired bank does not spawn a new team", () => {
  const world = scenario();
  const first = world.register();
  world.tick(first);
  const { Game, target, objects, tile, c, register, tick, unit, Roles, actions } = scenario();
  const directive = register(JSON.parse(JSON.stringify(first.memory)));
  delete objects.bank;
  objects.energy = {
    pos: tile,
    look: c.LOOK_RESOURCES,
    resourceType: c.RESOURCE_ENERGY,
    amount: 1000,
  };
  const drop = (objects.power = {
    pos: tile,
    look: c.LOOK_RESOURCES,
    resourceType: c.RESOURCE_POWER,
    amount: 800,
  });
  unit("truck", Roles.transport);
  assert.deepEqual(tick(directive), []);
  assert.deepEqual(actions, [["pickup", "truck", drop]]);
  delete objects.power;
  delete Game.creeps.truck;
  assert.deepEqual(tick(directive), []);
  assert.equal(Game.flags.PB, undefined);

  const other = scenario();
  const expired = other.register({
    C: other.name,
    state: 1,
    hits: 10000,
    travel: 100,
    decayAt: other.Game.time + 1,
  });
  delete other.Game.rooms[target];
  assert.deepEqual(other.tick(expired), []);
  assert.equal(other.Game.flags.PB, undefined);
});

test("a full 2M bank supports successive unboosted waves and one timed convoy", () => {
  runConvoy(4800, 3);
});

test("two UH waves hand over a full bank and return the entire load before the trucks expire", () => {
  runConvoy(2300, 2, { boosts: ["UH", "LO"] });
});

test("one UH2O wave breaks a short-lived bank and calls the convoy in time", () => {
  runConvoy(1750, 1, { boosts: ["UH2O", "LHO2"] });
});

test("E45N50 returns 2880 power over 430 tiles using only two ZO trucks and an ordinary crew", () => {
  runConvoy(3224, 2, { distant: true });
});

test("a shorter E45N50 deadline combines combat and MOVE boosts", () => {
  runConvoy(1850, 1, { distant: true, boosts: ["UH", "LO"] });
});

test("a fast drill does not cause long-range trucks to leave a full wave early", () => {
  runConvoy(1600, 1, { distant: true, boosts: ["UH2O", "LHO2"] });
});

function runConvoy(
  lifetime: number,
  waves: number,
  { boosts, distant }: { boosts?: [string, string]; distant?: boolean } = {},
) {
  const {
    Game,
    c,
    Roles,
    colony,
    name,
    target,
    bank,
    register,
    unit,
    tick,
    actions,
    queue,
    pos,
    tile,
    objects,
    terminal,
    attackLab,
    healLab,
    moveLab,
    longHaul,
    intents,
    storage,
  } = powerScenario();
  if (distant) {
    longHaul();
    moveLab.mineralType = "ZO";
    moveLab.store.ZO = storage.store.ZO;
    storage.store.ZO = 0;
  }
  bank.ticksToDecay = lifetime;
  if (boosts) {
    attackLab.mineralType = boosts[0];
    healLab.mineralType = boosts[1];
    attackLab.store[boosts[0]] = storage.store[boosts[0]];
    healLab.store[boosts[1]] = terminal.store[boosts[1]];
    storage.store[boosts[0]] = terminal.store[boosts[1]] = 0;
  }
  const travel = distant ? 430 : 210;
  const mission = register({ C: name, travel });
  const spawned: string[] = [];
  // Model two spawn slots and fixed travel delays. Resolve submitted actions after every tick.
  const slots = [0, 0];
  for (let elapsed = 0; elapsed < 4600 && Game.flags.PB; elapsed++) {
    bank.ticksToDecay--;
    for (const creep of Object.values<TestScope>(Game.creeps)) {
      if (elapsed < creep.born) continue;
      creep.spawning = false;
      creep.ticksToLive = c.CREEP_LIFE_TIME - (elapsed - creep.born);
      if (creep.ticksToLive <= 0 || creep.recycled) {
        delete Game.creeps[creep.name];
        continue;
      }
      if (elapsed >= creep.arrival) creep.pos = pos(target, 24);
      if (elapsed >= creep.returnAt) creep.pos = pos(name);
    }
    intents.length = 0;
    tick(mission);
    // Only one successful boost per lab resolves on the next tick.
    const used = new Set<string>();
    for (const [id, mineral] of intents) {
      assert.ok(!used.has(mineral));
      used.add(mineral);
      const creep = Game.creeps[id];
      const lab =
        creep.memory.role === Roles.drill
          ? attackLab
          : creep.memory.role === Roles.transport
            ? moveLab
            : healLab;
      assert.equal(mineral, lab.mineralType);
      const eligible = creep.body.filter((part: TestScope) => c.BOOSTS[part.type]?.[mineral]);
      assert.ok(eligible.length > 0);
      lab.store[mineral] -= eligible.length * c.LAB_BOOST_MINERAL;
      lab.store.energy -= eligible.length * c.LAB_BOOST_ENERGY;
      assert.ok(lab.store[mineral] >= 0 && lab.store.energy >= 0);
      for (const part of eligible) part.boost = mineral;
      creep.arrival = elapsed + 1 + travel;
    }
    for (const request of queue.sort((a, b) => a.priority - b.priority)) {
      const slot = slots.findIndex((free) => free <= elapsed);
      if (slot === -1) break;
      const role = request.setup.role;
      const body = request.setup.create(colony).body;
      spawned.push(role);
      const creep = unit(role + spawned.length, role, pos(name));
      creep.spawning = true;
      creep.born = slots[slot] = elapsed + c.CREEP_SPAWN_TIME * body.length;
      const needsLab = role === Roles.transport ? distant : boosts;
      creep.arrival = needsLab ? Infinity : creep.born + travel;
    }
    for (const [action, id, object, , amount] of actions as [
      string,
      string,
      TestScope,
      string,
      number,
    ][]) {
      const creep = Game.creeps[id];
      if (action === "attack") {
        assert.ok(bank.ticksToDecay > 0);
        const multiplier = c.BOOSTS.attack[creep.body[0].boost]?.attack ?? 1;
        const damage = creep.getActiveBodyparts(c.ATTACK) * c.ATTACK_POWER * multiplier;
        creep.hits -= damage * c.POWER_BANK_HIT_BACK;
        assert.ok(creep.hits > 0);
        bank.hits -= damage;
        if (bank.hits <= 0) {
          assert.ok(mission.haul.stagedCapacity >= bank.power);
          delete objects.bank;
          objects.ruin = {
            pos: tile,
            look: c.LOOK_RUINS,
            store: createStore({ power: bank.power }, null),
            structure: { id: bank.id, structureType: c.STRUCTURE_POWER_BANK },
          };
        }
      } else if (action === "withdraw") {
        assert.ok(object.store.power >= amount);
        object.store.power -= amount;
        creep.store.power += amount;
        const boosted = creep.body.filter(
          (p: TestScope) => p.type === c.MOVE && p.boost === "ZO",
        ).length;
        assert.equal(boosted, distant ? 16 : 0);
        // Include the 14 swamp tiles on the measured E38N46 return route, with no roads.
        creep.returnAt = elapsed + (boosted ? travel + 14 * 4 : 2 * travel);
        assert.ok(creep.ticksToLive > creep.returnAt - elapsed);
      } else if (action === "transfer") {
        object.store.power = (object.store.power || 0) + amount;
        creep.store.power -= amount;
      } else if (action === "move" && object === colony.spawns[0]) {
        creep.recycled = true;
      }
    }
    for (const [action, id, patient] of actions as [string, string, TestScope][]) {
      if (action !== "heal" && action !== "ranged") continue;
      const healing = action === "heal" ? c.HEAL_POWER : c.RANGED_HEAL_POWER;
      const multiplier = c.BOOSTS.heal[Game.creeps[id].body[0].boost]?.heal ?? 1;
      const amount = Game.creeps[id].getActiveBodyparts(c.HEAL) * healing * multiplier;
      patient.hits = Math.min(patient.hitsMax, patient.hits + amount);
    }
  }
  assert.equal(terminal.store.power, bank.power);
  assert.equal(mission.memory.totalCollected, bank.power);
  if (distant) assert.equal(moveLab.store.ZO, 0);
  assert.equal(spawned.filter((role) => role === Roles.transport).length, distant ? 2 : 4);
  assert.equal(spawned.filter((role) => role === Roles.drill).length, waves);
  assert.equal(Game.flags.PB, undefined);
}
