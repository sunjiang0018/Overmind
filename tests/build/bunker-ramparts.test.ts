import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";

test("bunkers retire interior ramparts and keep planned perimeter defenses", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  context.check = assert;
  vm.runInContext(
    `(() => {
      const name = "E38N46", pos = (x, y) => new RoomPosition(x, y, name);
      const center = pos(20, 30), spawn = pos(24, 30), gate = pos(28, 31), wall = pos(28, 32);
      const created = [], removed = [];
      RoomPosition.prototype.isEqualTo = function(p) { return this.x === p.x && this.y === p.y; };
      RoomPosition.prototype.getRangeTo = function(o) {
        const p = o.pos ?? o;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
      };
      RoomPosition.prototype.lookFor = () => [];
      RoomPosition.prototype.createConstructionSite = function(type) {
        created.push([this.x, this.y, type].join(","));
        return OK;
      };
      const site = p => ({pos:p, structureType:STRUCTURE_RAMPART, owner:{username:MY_USERNAME},
        remove:() => removed.push(p)});
      const room = Game.rooms[name] = {name, find:() => [site(center), site(gate)]};
      const colony = {name, room, layout:"bunker", level:8, controller:{level:8, pos:pos(39, 42)},
        memory:{colonyDefense:{enabled:true, priorityRamparts:[center]}},
        spawns:[{pos:spawn}], towers:[], constructionSites:[]};
      const planner = colony.roomPlanner = new RoomPlanner(colony);
      planner.memory.active = false;
      planner.memory.bunkerData = {anchor:center};
      planner.shouldRecheck = () => true;
      const barriers = planner.barrierPlanner;
      barriers.memory.barrierCoordsPacked = packCoordList([center, gate, wall]);
      barriers.memory.wallCoordsPacked = packCoord(wall);
      for (colony.level of [3, 7, 8]) {
        created.length = 0;
        barriers.run();
        check.equal(created.join("|"), "28,31,rampart|28,32,constructedWall");
        check.equal(barriers.fortificationTarget({pos:spawn, structureType:STRUCTURE_RAMPART}, 10000), 0);
        check(!colonyCriticalRamparts(colony).some(p => p.isEqualTo(center) || p.isEqualTo(spawn)));
      }
      planner.removeMisplacedConstructionSites();
      check.equal(removed.length, 1);
      check.equal(removed[0], center);
      Overmind.colonies[name] = colony;
      colony.assets = {energy:300000};
      RoomPosition.prototype.lookFor = () => [{structureType:STRUCTURE_TOWER}];
      check.equal(DirectiveNukeResponse.shouldReinforceLocation(spawn), false);
      check.equal(DirectiveNukeResponse.shouldReinforceLocation(gate), true);
      delete planner.memory.bunkerData;
      colony.layout = "twoPart";
      check(colonyCriticalRamparts(colony).some(p => p.isEqualTo(spawn)));
    })()`,
    context,
  );
});
