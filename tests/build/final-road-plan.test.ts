import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { loadBundle } from "../helpers/screeps-runtime";

test("a surveyed outpost keeps its built lane on a blind replan and rejects the parallel branch", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  context.check = assert;
  vm.runInContext(
    `(() => {
    const outpost = "E38N45", home = "E38N46";
    const pos = (x, y) => new RoomPosition(x, y, outpost);
    const original = [pos(38,19), pos(38,20), pos(38,21)], duplicate = pos(37,20);
    const packed = packCoordList(original);
    const planner = Object.create(RoadPlanner.prototype);
    planner.colony = {name:home, roomNames:[home,outpost]};
    planner.roomPlanner = {active:true, map:{road:[]}};
    planner.memory = {fixedOutpostRoads:{[outpost]:packed}, roadCoordsPacked:{[outpost]:packCoord(duplicate)}};
    Game.map.getRoomTerrain = () => ({get:() => 0});
    const costs = planner.generateRoadPlanningCostMatrix(outpost, [original[2]]);
    check.equal(costs.get(38,20), 1);
    check.equal(costs.get(37,20), 255);
    check.equal(costs.get(38,21), 255);
    check(costs.get(43,0) < 255);
    check(!planner.roadShouldBeHere(duplicate));
    check.equal(packCoordList(planner.getRoadPositions(outpost)), packed);
    planner.roadPositions = [duplicate];
    planner.finalize();
    check.equal(planner.memory.roadCoordsPacked[outpost], packed);
    const colony = Object.create(Colony.prototype);
    colony.name = "E37N46";
    check(colony.prioritizesController);
    colony.name = home;
    check(colony.prioritizesController);
  })()`,
    context,
  );
});

test("cancelled tiles stay out of automatic paving, including priority and surveyed roads", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  context.check = assert;
  vm.runInContext(
    `(() => {
    const home = "E37N46", remote = "E37N47";
    const pos = (x, y, room = home) => new RoomPosition(x, y, room);
    const cancelled = pos(25, 1), retained = pos(24, 1);
    const sameCoord = pos(25, 1, remote), fixed = pos(18, 1, remote);
    const planner = Object.create(RoadPlanner.prototype);
    planner.memory = {
      roadCoordsPacked: { [home]: packCoordList([cancelled, retained]), [remote]: "" },
      fixedOutpostRoads: { [remote]: packCoordList([fixed, sameCoord]) },
      excludedRoadCoords: { [home]: packCoord(cancelled), [remote]: packCoord(fixed) },
    };
    planner.colony = { name: home, pos: retained, memory: {},
      priorityRoads: [cancelled, fixed], constructionSites: [] };
    planner.roomPlanner = { requestRecheck() {} };
    const placed = [];
    RoomPosition.prototype.lookFor = () => [];
    RoomPosition.prototype.getRangeTo = () => 1;
    RoomPosition.prototype.isEqualTo = function(p) {
      return this.roomName === p.roomName && this.x === p.x && this.y === p.y;
    };
    RoomPosition.prototype.createConstructionSite = function(type) {
      check.equal(type, STRUCTURE_ROAD);
      placed.push(this.roomName + ":" + this.x + ":" + this.y);
      return OK;
    };
    Game.rooms[home] = { name: home };
    Game.rooms[remote] = { name: remote };
    planner.buildMissing();
    check.deepEqual([...placed].sort(), ["E37N46:24:1", "E37N47:25:1"]);
  })()`,
    context,
  );
});

test("E37N46 routes around RCL8 buildings and preserves independently placed roads", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  context.check = assert;
  vm.runInContext(
    `(() => {
    const name = "E37N46";
    const pos = (x, y) => new RoomPosition(x, y, name);
    const futureTower = pos(22, 23);
    const manual = pos(31, 21);
    const route = pos(36, 37);
    const removed = [];
    const site = (id, pos) => ({
      id, pos, my: true, structureType: STRUCTURE_ROAD, owner: { username: MY_USERNAME },
      progress: 0, remove: () => removed.push(id),
    });
    const sites = [site("manual", manual), site("known-auto", futureTower)];
    const colony = {
      name, sources: [], extractors: [], controller: { pos: pos(36, 17), level: 4 },
      room: { name, find: () => sites }, memory: { roadsBeforeStorage: packCoord(futureTower) },
    };
    const planner = new RoomPlanner(colony);
    planner.memory.active = false;
    planner.memory.bunkerData = { anchor: pos(24, 23) };
    planner.recallMap(4);
    check(planner.map.road.some(p => packCoord(p) === packCoord(futureTower)));
    check(planner.getObstacles().some(p => packCoord(p) === packCoord(futureTower)));

    const roads = planner.roadPlanner;
    roads.roadPositions = [route];
    roads.finalize();
    const network = new Set(roads.memory.roadCoordsPacked[name]);
    check.equal(network.size, 53); // 52 unique final bunker roads plus one logistics tile.
    check(!network.has(packCoord(futureTower)));
    check(network.has(packCoord(route)));
    check.equal(colony.memory.roadsBeforeStorage, [...network].join(""));

    Game.time = 100020;
    roads.memory.automaticRoadSites = {
      [packCoord(futureTower)]: "known-auto",
      [packCoord(manual)]: "replaced-at-the-same-position",
    };
    planner.removeMisplacedConstructionSites();
    Game.constructionSites = { manual: sites[0] };
    Memory.constructionSites = { manual: 1 };
    Mem.cleanConstructionSites();
    check.equal(removed.length, 0);
    roads.reconcileRoadSites();
    check.equal(removed.join(","), "known-auto");
    check(roads.isManualRoad(manual));
    check(roads.roadShouldBeHere(manual));
    check(!network.has(packCoord(manual)));

    const worker = Object.create(WorkerOverlord.prototype);
    worker.colony = { ...colony, priorityRoads: [], roomPlanner: planner };
    worker.constructionSites = [sites[0]];
    worker.priorityDefenseSites = () => [];
    const builder = { pos: manual };
    manual.getRangeTo = () => 0;
    check(worker.buildActions(builder));
    check.equal(builder.task.name, "build");
    check.equal(builder.task._target.ref, "manual");
  })()`,
    context,
  );
});

test("mine roads minimize steps before new paving, and storage suspends road construction", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  context.check = assert;
  vm.runInContext(
    `(() => {
    const name = "E37N46", pos = (x,y) => new RoomPosition(x,y,name);
    const road = (x,y) => ({pos:pos(x,y), structureType:STRUCTURE_ROAD});
    const existing = [road(11,9), road(12,9), road(13,9)];
    const room = { name, find: t => t === FIND_STRUCTURES ? existing : [],
      getTerrain: () => ({get: () => TERRAIN_MASK_SWAMP}) };
    const origin = pos(10,10), goal = pos(14,10);
    const parallel = packCoordList([pos(11,10),pos(12,10),pos(13,10)]);
    const solve = (blocked = []) => shortestMineRoad(room, origin, goal, blocked, parallel);
    check.equal(packCoordList(solve()), packCoordList(existing.map(s => s.pos)));
    const reserved = pos(12,9);
    const bypass = solve([reserved]);
    check.equal(bypass.length, 3);
    check(!bypass.some(p => packCoord(p) === packCoord(reserved)));
    existing.splice(0, existing.length, ...[pos(10,9),pos(11,8),pos(12,8),pos(13,8),pos(14,9)].map(p => road(p.x,p.y)));
    check.equal(solve().length, 3);
    existing.length = 0;
    check.equal(packCoordList(solve()), parallel);

    const colony = Object.create(Colony.prototype);
    Object.assign(colony, { name, room, memory: {storageBeforeRoads:true, roadsBeforeStorage:parallel} });
    check.equal(colony.defersStorageForRoads, false);
    check.equal(colony.memory.roadsBeforeStorage, undefined);
    const planner = Object.create(RoadPlanner.prototype);
    planner.colony = colony;
    planner.buildMissing(); // No site placement or site deletion while storage is pending.
    Overmind.colonies[name] = colony;
    const testSite = type => {
      const task = Object.create(TaskBuild.prototype);
      Object.defineProperty(task,"target",{value:{structureType:type,my:true,progress:1,progressTotal:300,pos:origin}});
      return task.isValidTarget();
    };
    check.equal(testSite(STRUCTURE_ROAD), false);
    check.equal(testSite(STRUCTURE_STORAGE), true);
    room.storage = {my:true};
    check.equal(testSite(STRUCTURE_ROAD), true);
    check.equal(colony.memory.storageBeforeRoads, undefined);
  })()`,
    context,
  );
});
