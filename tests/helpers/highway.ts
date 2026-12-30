import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { loadBundle } from "./screeps-runtime";
import { createStore } from "./store";
import type { TestScope } from "./types";

export function highwayScenario() {
  const { context: c } = loadBundle(path.resolve("dist/main.js"));
  const { Game, Memory, Overmind, RoomPosition } = c;
  const { CommandCenter, Pathing, Zerg, Roles } = vm.runInContext(
    "({CommandCenter, Pathing, Zerg, Roles})",
    c,
  );
  c.PHASE = "run";
  const name = "E38N46",
    target = "E40N46";
  const pos = (roomName: string, x = 25, y = 25) => new RoomPosition(x, y, roomName);
  const tile = pos(target);
  const queue: TestScope[] = [];
  const actions: unknown[][] = [];
  const hostiles: TestScope[] = [];
  const objects: TestScope = {};
  const site: TestScope = (Game.rooms[target] = {
    name: target,
    find: (type: number) =>
      type === c.FIND_HOSTILE_CREEPS
        ? hostiles
        : type === c.FIND_DEPOSITS
          ? Object.values<TestScope>(objects).filter((o) => o.depositType)
          : type === c.FIND_STRUCTURES
            ? Object.values<TestScope>(objects).filter((o) => o.structureType)
            : [],
  });
  const bank: TestScope = (objects.bank = {
    id: "bank",
    pos: tile,
    room: site,
    structureType: c.STRUCTURE_POWER_BANK,
    hits: c.POWER_BANK_HITS,
    hitsMax: c.POWER_BANK_HITS,
    ticksToDecay: 4800,
    power: 5000,
    look: c.LOOK_STRUCTURES,
  });
  const room = (Game.rooms[name] = { name, energyCapacityAvailable: 5600 });
  const storage = { pos: pos(name), store: createStore({}, 1000000) };
  const terminal = { pos: pos(name), store: createStore({}, 300000) };
  const colony: TestScope = (Overmind.colonies[name] = {
    room,
    name,
    pos: pos(name),
    memory: {},
    flags: [],
    state: {},
    level: 7,
    defcon: 0,
    spawns: [{ pos: pos(name) }, { pos: pos(name) }],
    storage,
    terminal,
    hatchery: { pos: pos(name), enqueue: (request: TestScope) => queue.push(request) },
    overlords: { logistics: { ref: "home>logistics", recalculateCreeps() {} } },
  });
  colony.overlords.logistics.colony = colony;
  Pathing.distance = () => 85;
  Game.map.findRoute = () => [{}, {}];
  Game.getObjectById = (id: string) => objects[id];
  Object.assign(RoomPosition.prototype, {
    getRangeTo(object: TestScope) {
      const other = object.pos ?? object;
      return this.roomName === other.roomName
        ? Math.max(Math.abs(this.x - other.x), Math.abs(this.y - other.y))
        : Infinity;
    },
    isNearTo(object: TestScope) {
      return this.getRangeTo(object) <= 1;
    },
    isEqualTo(object: TestScope) {
      return this.getRangeTo(object) === 0;
    },
    lookFor(type: string) {
      assert.ok(Game.rooms[this.roomName]);
      return Object.values<TestScope>(objects).filter((o) => o.look === type && this.isEqualTo(o));
    },
    createFlag(id: string, color: number, secondaryColor: number) {
      Game.flags[id] = {
        name: id,
        pos: this,
        color,
        secondaryColor,
        get room() {
          return Game.rooms[target];
        },
        get memory() {
          return (Memory.flags[id] ??= {});
        },
        remove() {
          delete Game.flags[id];
          return c.OK;
        },
      };
      return id;
    },
  });
  Zerg.prototype.goTo = function (destination: TestScope, opts: TestScope) {
    actions.push(["move", this.name, destination, opts.range]);
    return c.OK;
  };
  function register(memory: TestScope = { C: name }) {
    tile.createFlag("PB", c.COLOR_YELLOW, c.COLOR_RED);
    Memory.flags.PB = memory;
    Overmind.registerDirectives(true);
    return Overmind.directives.PB;
  }
  function unit(id: string, role: string, location = pos(target, 24), power = 0) {
    const mine = Object.values<TestScope>(Overmind.directives).find((d) => d.crew);
    const ref = mine ? mine.crew.ref : role === Roles.transport ? "PB>powerHaul" : "PB>powerDrill";
    const count = role === Roles.depositMiner ? 10 : role === Roles.drill ? 24 : 16;
    const part =
      role === Roles.depositMiner
        ? c.WORK
        : role === Roles.drill
          ? c.ATTACK
          : role === Roles.transport
            ? c.MOVE
            : c.HEAL;
    const body = Array.from({ length: count }, () => ({ type: part, hits: 100 }));
    if (role === Roles.transport)
      body.push(...Array.from({ length: 32 }, () => ({ type: c.CARRY, hits: 100 })));
    const intent =
      (action: string) =>
      (...args: unknown[]) => {
        actions.push([action, id, ...args]);
        return c.OK;
      };
    const creep: TestScope = (Game.creeps[id] = {
      id,
      name: id,
      my: true,
      memory: { C: name, O: ref, role, task: null },
      pos: location,
      get room() {
        return Game.rooms[this.pos.roomName];
      },
      store:
        role === Roles.depositMiner
          ? createStore({}, 750)
          : createStore({ power }, role === Roles.transport ? 1600 : 0),
      body,
      ticksToLive: 1200,
      hits: 4800,
      hitsMax: 4800,
      spawning: false,
      getActiveBodyparts: (type: string) =>
        body.filter((p) => p.type === type && p.hits > 0).length,
      harvest: intent("harvest"),
      attack: intent("attack"),
      heal: intent("heal"),
      rangedHeal: intent("ranged"),
      withdraw: intent("withdraw"),
      pickup: intent("pickup"),
      transfer: intent("transfer"),
    });
    return creep;
  }
  function tick(directive: TestScope) {
    Game.time++;
    queue.length = actions.length = 0;
    Overmind.cache.refresh();
    Overmind.overseer.refresh();
    directive.refresh();
    const managers = Object.values<TestScope>(directive.overlords);
    for (const manager of managers) manager.refresh();
    directive.init();
    for (const manager of managers) {
      manager.preInit();
      manager.init();
    }
    directive.run();
    for (const manager of managers) manager.run();
    return queue.map((request) => request.setup.role);
  }
  return {
    c,
    Game,
    Memory,
    Overmind,
    tile,
    target,
    hostiles,
    objects,
    name,
    site,
    bank,
    colony,
    terminal,
    storage,
    Roles,
    Pathing,
    CommandCenter,
    pos,
    queue,
    actions,
    register,
    unit,
    tick,
  };
}
