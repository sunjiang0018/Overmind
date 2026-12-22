import {
  synchronizeUnits,
  calculateFormationStrength,
  getBodyBoosts,
} from "../src/utilities/creepUtils";
import { createStore } from "./helpers/store";
import type { TestScope } from "./helpers/types";
import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import ts from "typescript";
import { remove } from "es-toolkit";
import { classMembers, transpile } from "./helpers/source";
import { createGameRuntime } from "./helpers/game-runtime";
import { constants } from "./helpers/constants";

test("truncateNumber preserves sign and handles exponent notation without extending Number", () => {
  const { truncateNumber, toPercent } = createGameRuntime().load("Miscellaneous");
  assert.equal(truncateNumber(-1.2345, 2), -1.23);
  assert.equal(truncateNumber(1e-7, 2), 0);
  assert.equal(truncateNumber(123.999, 2), 123.99);
  assert.equal(truncateNumber(-1.239, 0), -1);
  assert.equal(toPercent(0.1234, 2), "12.34%");
  assert.equal(Object.hasOwn(Number.prototype, "truncate"), false);
  assert.equal(Object.hasOwn(Number.prototype, "toPercent"), false);
});

test("marketDeal uses each tick market receiver and marks only successful owned terminal intents", () => {
  const scope: TestScope = { Game: { time: 1, rooms: {}, market: {} }, OK: 0 };
  const runtime = createGameRuntime(scope);
  const { marketDeal } = runtime.load("Game");
  const { isTerminalReady } = runtime.load("Structures");
  const terminal = Object.freeze({ my: true, cooldown: 0 });
  scope.Game.rooms = { target: { terminal } };
  const calls: TestScope[] = [];
  const makeMarket = (response: number) => ({
    deal(orderId: string, amount: number, targetRoomName?: string) {
      calls.push({ thisArg: this, orderId, amount, targetRoomName });
      return response;
    },
  });
  const first = makeMarket(0),
    originalDeal = first.deal;
  scope.Game.market = first;
  assert.equal(marketDeal("first", 5, "target"), 0);
  assert.equal(calls[0].thisArg, first);
  assert.equal(first.deal, originalDeal);
  assert.equal(isTerminalReady(terminal), false);

  scope.Game.time++;
  const second = makeMarket(-6);
  scope.Game.market = second;
  assert.equal(isTerminalReady(terminal), true);
  assert.equal(marketDeal("failed", 1, "target"), -6);
  assert.equal(calls[1].thisArg, second);
  assert.equal(isTerminalReady(terminal), true);
  scope.Game.market = makeMarket(0);
  marketDeal("no-room", 1);
  assert.equal(isTerminalReady(terminal), true);
  scope.Game.rooms.target.terminal = { my: false, cooldown: 0 };
  marketDeal("foreign", 1, "target");
  assert.equal(isTerminalReady(scope.Game.rooms.target.terminal), true);
  scope.Game.rooms.target.terminal = terminal;
  marketDeal("success", 1, "target");
  assert.equal(isTerminalReady(terminal), false);
});

function roomStructuresScope() {
  const objects: TestScope = {};
  const scope: TestScope = {
    Room: class Room {
      constructor(
        public name: string,
        public _structures: TestScope[],
      ) {}
      find(type: number) {
        return type === constants.FIND_STRUCTURES ? this._structures : [];
      }
    },
    Game: {
      time: 1000,
      objects,
      getObjectById: (id: string) => objects[id] || null,
      map: { getRoomTerrain: () => ({ get: () => 0 }) },
    },
  };
  scope.helpers = createGameRuntime(scope).load("RoomStructures");
  return scope;
}

test("Room walls/constructedWalls/barriers stay defined and repairables exclude invader cores", () => {
  const scope: TestScope = roomStructuresScope();
  const wall = {
    id: "wall",
    structureType: constants.STRUCTURE_WALL,
    hits: 1000,
    pos: { x: 4, y: 5 },
  };
  const indestructible = {
    id: "indestructible",
    structureType: constants.STRUCTURE_WALL,
    hits: undefined,
    pos: { x: 5, y: 5 },
  };
  const rampart = {
    id: "rampart",
    structureType: constants.STRUCTURE_RAMPART,
    hits: 500,
    my: true,
    isPublic: false,
    isWalkable: true,
    pos: { x: 6, y: 5 },
  };
  const core = {
    id: "core",
    structureType: constants.STRUCTURE_INVADER_CORE,
    hits: 100,
    pos: { x: 7, y: 5 },
  };
  const structures: TestScope[] = [wall, indestructible, rampart, core];
  for (const structure of structures) {
    structure.isWalkable = Boolean(structure.isWalkable);
    scope.Game.objects[structure.id] = structure;
  }
  const room = new scope.Room("W1N1", structures);

  assert.deepEqual(
    Array.from(scope.helpers.getRoomWalls(room), (s: TestScope) => s.id),
    ["wall", "indestructible"],
  );
  assert.deepEqual(
    Array.from(scope.helpers.getRoomConstructedWalls(room), (s: TestScope) => s.id),
    ["wall", "indestructible"],
  );
  assert.deepEqual(
    Array.from(scope.helpers.getRoomBarriers(room), (s: TestScope) => s.id),
    ["rampart", "wall", "indestructible"],
  );
  assert.equal(scope.helpers.getRoomBarriers(room).includes(undefined), false);
  assert.equal(
    scope.helpers
      .getRoomRepairables(room)
      .some((s: TestScope) => s.structureType === constants.STRUCTURE_INVADER_CORE),
    false,
  );
  assert.deepEqual(
    Array.from(scope.helpers.getRoomWalkableRamparts(room), (s: TestScope) => s.id),
    ["rampart"],
  );
});

test("Room.walls aliases the generated constructedWalls cache rather than reading an undefined field", () => {
  const scope: TestScope = roomStructuresScope();
  const wall = {
    id: "wall",
    structureType: constants.STRUCTURE_WALL,
    hits: 1000,
    pos: { x: 4, y: 5 },
    isWalkable: false,
  };
  scope.Game.objects.wall = wall;
  const room = new scope.Room("W3N3", [wall]);
  assert.equal(scope.helpers.getRoomWalls(room), scope.helpers.getRoomConstructedWalls(room));
  assert.deepEqual(Array.from(scope.helpers.getRoomWalls(room)), [wall]);
});

test("walkableRamparts matches per-rampart walkability and excludes walls or blocking structures", () => {
  const scope: TestScope = roomStructuresScope();
  const makeStructure = (id: string, structureType: string, x: number, y: number, extra = {}) => {
    const structure = {
      id,
      structureType,
      pos: { x, y },
      hits: 100,
      isWalkable: true,
      my: true,
      ...extra,
    };
    scope.Game.objects[id] = structure;
    return structure;
  };
  const openRampart = makeStructure("open", constants.STRUCTURE_RAMPART, 10, 10);
  const blockedRampart = makeStructure("blocked", constants.STRUCTURE_RAMPART, 11, 10);
  const wallTileRampart = makeStructure("wallTile", constants.STRUCTURE_RAMPART, 12, 10);
  const tower = makeStructure("tower", constants.STRUCTURE_TOWER, 11, 10, { isWalkable: false });
  const room = new scope.Room("W2N2", [openRampart, blockedRampart, wallTileRampart, tower]);
  // Simulate wall terrain at (12, 10) only.
  scope.Game.map.getRoomTerrain = () => ({
    get: (x: number, y: number) => (x === 12 && y === 10 ? constants.TERRAIN_MASK_WALL : 0),
  });

  assert.deepEqual(
    Array.from(scope.helpers.getRoomWalkableRamparts(room), (s: TestScope) => s.id),
    ["open"],
  );
});

test("room and creep caches preserve object shape, cache empty results, and expire across ticks", () => {
  const runtime = createGameRuntime({ Game: { time: 1 } });
  const rooms = runtime.load("Room"),
    creeps = runtime.load("Creep");
  let finds = 0,
    hostiles: TestScope[] = [];
  const room = Object.freeze({
    name: "W1N1",
    find: () => {
      finds++;
      return hostiles;
    },
  });
  const keys = Reflect.ownKeys(room);
  assert.equal(rooms.getRoomHostiles(room), hostiles);
  assert.equal(rooms.getRoomHostiles(room), hostiles);
  assert.equal(finds, 1);
  assert.deepEqual(Reflect.ownKeys(room), keys);
  const body = [{ type: "work", boost: "UH" }];
  const creep = Object.freeze({ body });
  const boosts = creeps.getCreepBoosts(creep);
  assert.equal(creeps.getCreepBoosts(creep), boosts);
  body.push({ type: "attack", boost: "KO" });
  assert.deepEqual(creeps.getCreepBoosts(creep), ["UH"]);
  hostiles = [{ owner: { username: "enemy" } }];
  runtime.scope.Game.time++;
  assert.deepEqual(rooms.getRoomHostiles(room), hostiles);
  assert.equal(finds, 2);
  assert.deepEqual(creeps.getCreepBoosts(creep), ["UH", "KO"]);
  assert.deepEqual(Reflect.ownKeys(creep), ["body"]);
});

test("a room scan also seeds the ID cache and missing structures leave the survivor order intact", () => {
  const scope = roomStructuresScope();
  const game = createGameRuntime(scope);
  const rooms = game.load("Room");
  const structures = game.load("RoomStructures");
  const roads = ["a", "b", "c"].map((id) => ({ id, structureType: constants.STRUCTURE_ROAD }));
  for (const road of roads) scope.Game.objects[road.id] = road;
  let scans = 0;
  const room = {
    name: "W1N1",
    find(type: number) {
      assert.equal(type, constants.FIND_STRUCTURES);
      scans++;
      return roads;
    },
  };
  assert.equal(rooms.getRoomStructures(room), roads);
  assert.deepEqual(structures.getRoomRoads(room), roads);
  scope.Game.time++;
  delete scope.Game.objects.b;
  assert.deepEqual(structures.getRoomRoads(room), [roads[0], roads[2]]);
  assert.equal(scans, 1);
});

test("cached undefined singletons resolve once per tick, separate room objects, and refresh expired IDs", () => {
  const scope: TestScope = roomStructuresScope(),
    api = scope.helpers;
  let finds = 0,
    resolves = 0,
    objects: TestScope = {};
  const room = Object.freeze({
    name: "missing",
    find: () => {
      finds++;
      return [];
    },
  });
  scope.Game.getObjectById = (id: string) => {
    resolves++;
    return objects[id] || null;
  };
  assert.equal(api.getRoomFactory(room), undefined);
  assert.equal(api.getRoomFactory(room), undefined);
  assert.equal(finds, 1);
  const factory = { id: "factory", structureType: constants.STRUCTURE_FACTORY };
  const populated = Object.freeze({
    name: "home",
    find: () => {
      finds++;
      return [factory];
    },
  });
  // IDs can outlive the object returned by the engine.
  assert.equal(api.getRoomFactory(populated), undefined);
  assert.equal(api.getRoomFactory(populated), undefined);
  assert.equal(resolves, 1);
  objects.factory = factory;
  scope.Game.time++;
  assert.equal(api.getRoomFactory(populated), factory);
  assert.equal(resolves, 2);
  const replacement = Object.freeze({
    name: "home",
    find: () => {
      throw new Error("IDs should be reused");
    },
  });
  assert.equal(api.getRoomFactory(replacement), factory);
  assert.equal(resolves, 3);
  scope.Game.time += 51;
  delete objects.factory;
  assert.equal(api.getRoomFactory(populated), undefined);
  assert.equal(finds, 3);
});

test("a severed connection is cached for one tick without consuming either terminal's intent", () => {
  let checks = 0,
    sends = 0;
  const receiver = { cooldown: 0 };
  const sender = {
    room: { name: "W1N1" },
    cooldown: 0,
    send() {
      sends++;
      return constants.OK;
    },
  };
  const game = {
    time: 1,
    rooms: { W2N2: { terminal: receiver } },
    map: {
      hasTerminalConnection() {
        checks++;
        return game.time > 1;
      },
    },
  };
  const runtime = createGameRuntime({ Game: game });
  const api = runtime.load("Structures");
  const send = () => api.sendTerminalResources(sender, "energy", 1000, "W2N2");
  assert.equal(send(), constants.ERR_NO_PATH);
  assert.equal(runtime.load("terminalState").hasTerminalConnection("W2N2", "W1N1"), false);
  assert.equal(checks, 1);
  assert.equal(sends, 0);
  assert.equal(api.isTerminalReady(sender), true);
  assert.equal(api.hasTerminalReceived(receiver), undefined);
  game.time++;
  assert.equal(send(), constants.OK);
  assert.equal(checks, 2);
  assert.equal(sends, 1);
  assert.equal(api.isTerminalReady(sender), false);
  assert.equal(api.hasTerminalReceived(receiver), true);
});

test("terminal sends preserve receiver and return code, mark arrivals, and reset without instance writes", () => {
  const scope: TestScope = { Game: { time: 1, rooms: {} } };
  const runtime = createGameRuntime(scope),
    api = runtime.load("Structures");
  let response = -6;
  const calls: TestScope[] = [];
  const sender = Object.freeze({
    room: { name: "source" },
    cooldown: 0,
    send(...args: unknown[]) {
      calls.push([this, ...args]);
      return response;
    },
  });
  const receiver = Object.freeze({ cooldown: 0 });
  scope.Game.rooms.target = { terminal: receiver };
  assert.equal(api.sendTerminalResources(sender, "energy", 10, "target", "note"), -6);
  assert.equal(api.isTerminalReady(sender), true);
  assert.equal(api.hasTerminalReceived(receiver), undefined);
  response = 0;
  assert.equal(api.sendTerminalResources(sender, "energy", 10, "target", "note"), 0);
  assert.deepEqual(calls[1], [sender, "energy", 10, "target", "note"]);
  assert.equal(api.isTerminalReady(sender), false);
  assert.equal(api.hasTerminalReceived(receiver), true);
  scope.Game.time++;
  assert.equal(api.isTerminalReady(sender), true);
  assert.equal(api.hasTerminalReceived(receiver), undefined);
  assert.equal(api.sendTerminalResources(sender, "energy", 1, "invisible"), 0);
});

test("reference, targeting, serialization, and store helpers support engine and application objects", () => {
  const runtime = createGameRuntime({ Overmind: { cache: { targets: { id: ["creep"] } } } });
  const api = runtime.load("RoomObject"),
    structures = runtime.load("Structures");
  const pos = { x: 1, y: 2, roomName: "W1N1" };
  const object = Object.freeze({ id: "id", name: "name", pos });
  assert.equal(api.getRoomObjectRef(object), "id");
  assert.equal(api.getRoomObjectRef({ name: "flag", pos }), "flag");
  assert.equal(api.getRoomObjectRef({ pos }), "");
  assert.equal(api.getRoomObjectRef({ ref: "wrapper", id: "id", pos }), "wrapper");
  assert.deepEqual(api.getTargetedBy(object), ["creep"]);
  assert.deepEqual(api.getTargetedBy({ ref: "wrapper", pos, targetedBy: ["other"] }), ["other"]);
  assert.deepEqual(api.roomObjectSerialize(object), { pos, ref: "id" });
  assert.notEqual(api.roomObjectSerialize(object).pos, pos);
  assert.deepEqual(structures.getStoreContents({ energy: 10, H: 2 }), [
    ["energy", 10],
    ["H", 2],
  ]);
  assert.equal(
    structures.isStructureFull({
      structureType: "container",
      store: createStore({ energy: 7, H: 3 }, 10),
    }),
    true,
  );
  assert.equal(
    structures.isStructureEmpty({
      structureType: "spawn",
      store: createStore({ energy: 0 }, { energy: 300 }),
    }),
    true,
  );
});

test("task serialization and Zerg task assignment keep real target IDs without a ref getter", () => {
  const runtime = createGameRuntime({
    Game: { time: 42 },
    Overmind: { cache: { targets: { old: ["worker", "other"] } } },
  });
  const { getRoomObjectRef, resolveTaskTarget } = runtime.load("RoomObject");

  const members = classMembers;
  const target = Object.freeze({ id: "new", pos: { x: 3, y: 4, roomName: "W1N1" } });
  const source = `
    class Task {${members(
      "src/tasks/Task.ts",
      "Task",
      (n) =>
        ts.isConstructorDeclaration(n) ||
        (ts.isGetAccessorDeclaration(n) && ["target", "targetManifest"].includes(n.name.getText())),
    )}}
    class Zerg {${members("src/zerg/Zerg.ts", "Zerg", (n) => ts.isSetAccessorDeclaration(n) && n.name.getText() === "task")}}
    exports.Task = Task; exports.Zerg = Zerg;
  `;
  const output: TestScope = {};
  new Function(
    "exports",
    "Game",
    "Overmind",
    "getRoomObjectRef",
    "remove",
    "resolveTaskTarget",
    transpile(source),
  )(
    output,
    runtime.scope.Game,
    runtime.scope.Overmind,
    getRoomObjectRef,
    remove,
    resolveTaskTarget,
  );
  runtime.scope.deref = (ref: string) => (ref === "new" ? target : null);
  const task = new output.Task("build", target);
  assert.deepEqual(task._target, { ref: "new", _pos: target.pos });
  assert.equal(task.target, target);
  assert.deepEqual(task.targetManifest, [target]);
  const worker = new output.Zerg();
  worker.name = "worker";
  worker.memory = { task: { _target: { ref: "old" } } };
  worker.task = { target, proto: { _target: { ref: "new" } } };
  assert.deepEqual(runtime.scope.Overmind.cache.targets, { old: ["other"], new: ["worker"] });
  assert.deepEqual(worker.memory.task._target, { ref: "new" });
});

test("drop lookups expire each tick and combined totals leave live stores untouched", () => {
  const { load, scope } = createGameRuntime({ Game: { time: 1, rooms: { W1N1: {} } } });
  const { getPositionDrops, storeWithDrops } = load("drops");
  let resources = [
    { resourceType: "energy", amount: 10 },
    { resourceType: "H", amount: 3 },
    { resourceType: "energy", amount: 5 },
  ];
  let lookups = 0;
  const pos = Object.freeze({
    roomName: "W1N1",
    lookFor(type: string) {
      assert.equal(type, constants.LOOK_RESOURCES);
      lookups++;
      return resources;
    },
  });
  const live = Object.freeze({ energy: 40, O: 20 });
  const drops = getPositionDrops(pos);
  assert.deepEqual(storeWithDrops(drops, live), { energy: 55, H: 3, O: 20 });
  assert.deepEqual(storeWithDrops(drops), { energy: 15, H: 3 });
  assert.equal(getPositionDrops(pos), drops);
  assert.equal(lookups, 1);
  scope.Game.time++;
  resources = [];
  assert.deepEqual(storeWithDrops(getPositionDrops(pos)), { energy: 0 });
  assert.equal(getPositionDrops(pos), getPositionDrops(pos));
  assert.equal(lookups, 2);
  scope.Game.time++;
  delete scope.Game.rooms.W1N1;
  assert.deepEqual(storeWithDrops(getPositionDrops(pos), live), live);
  assert.equal(lookups, 2);
});

test("role synchronization keeps wrapper identity and order when assignments change", () => {
  const a = { name: "first" },
    b = { name: "constructor" },
    c = { name: "last" };
  const wrappers = [a, b, c];
  const added: string[] = [];
  const wrap = (unit: { name: string }) => {
    added.push(unit.name);
    return unit.name === "unsupported" ? undefined : { name: unit.name };
  };
  synchronizeUnits(wrappers, [c, b, a], wrap);
  assert.deepEqual(wrappers, [a, b, c]);
  assert.deepEqual(added, []);
  synchronizeUnits(wrappers, [c, { name: "__proto__" }, a, { name: "unsupported" }], wrap);
  assert.equal(wrappers[0], a);
  assert.equal(wrappers[1], c);
  assert.equal(wrappers[2].name, "__proto__");
  assert.deepEqual(added, ["__proto__", "unsupported"]);
  synchronizeUnits(wrappers, undefined, wrap);
  assert.equal(wrappers.length, 0);
});

test("body layout follows the creep ID, while boosts refresh with each tick", () => {
  const { scope, load } = createGameRuntime();
  const { getCreepBodypartCounts, getCreepBoostCounts } = load("Creep");
  const body: BodyPartDefinition[] = [
    { type: "move", hits: 0, boost: "ZO" },
    { type: "work", hits: 100, boost: "UO" },
    { type: "move", hits: 100, boost: "ZO" },
  ];
  const creep = { id: "constructor", body };
  const counts = getCreepBodypartCounts(creep);
  assert.deepEqual(counts, {
    move: 2,
    work: 1,
    carry: 0,
    attack: 0,
    ranged_attack: 0,
    tough: 0,
    heal: 0,
    claim: 0,
  });
  assert.deepEqual(getBodyBoosts(body), ["ZO", "UO"]);
  assert.equal(getCreepBoostCounts(creep).ZO, 2);
  scope.Game.time++;
  creep.body = body.map(({ type, hits }) => ({ type, hits }));
  assert.equal(getCreepBodypartCounts(creep), counts);
  assert.equal(getCreepBoostCounts(creep).ZO, undefined);
  assert.equal(getCreepBodypartCounts({ id: "other", body: [] }).move, 0);
  const formation = calculateFormationStrength([{ body }, creep] as Creep[]);
  assert.equal(formation.move, 4);
  assert.equal(formation.work, 2);
});

test("task lookups reuse live IDs, retry missing references and resolve names and new ticks afresh", () => {
  let calls = 0;
  const objects: TestScope = { a: { id: "a" }, flag: { name: "flag" } };
  const { scope, load } = createGameRuntime({
    deref: (ref: string) => {
      calls++;
      return objects[ref] ?? null;
    },
  });
  const { resolveTaskTarget } = load("RoomObject");
  assert.equal(resolveTaskTarget("a"), objects.a);
  assert.equal(resolveTaskTarget("a"), objects.a);
  assert.equal(calls, 1);
  assert.equal(resolveTaskTarget("b"), null);
  objects.b = { id: "b" };
  assert.equal(resolveTaskTarget("b"), objects.b);
  assert.equal(resolveTaskTarget("flag"), objects.flag);
  delete objects.flag;
  assert.equal(resolveTaskTarget("flag"), null);
  scope.Game.time++;
  objects.a = { id: "a" };
  assert.equal(resolveTaskTarget("a"), objects.a);
  assert.equal(calls, 6);
});
