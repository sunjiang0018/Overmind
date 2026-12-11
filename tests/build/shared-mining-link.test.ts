import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { loadBundle } from "../helpers/screeps-runtime";

const mockRoomPositions = `
Object.assign(RoomPosition.prototype, {
  getRangeTo(o) { const p = o.pos ?? o; return Math.max(Math.abs(this.x-p.x), Math.abs(this.y-p.y)); },
  inRangeTo(o, n) { return this.getRangeTo(o) <= n; },
  isNearTo(o) { return this.inRangeTo(o, 1); },
  isEqualTo(o) { return this.inRangeTo(o, 0); },
  findInRange(items, n, opts) { return (Array.isArray(items) ? items : colony.room.find(items))
    .filter(o => this.inRangeTo(o, n) && (!opts?.filter || opts.filter(o))); },
  findClosestByRange(items) { return items.sort((a,b) => this.getRangeTo(a) - this.getRangeTo(b))[0]; },
  lookFor(type) { return (type === LOOK_SOURCES ? sources : structures).filter(o => this.isEqualTo(o)); },
});
`;

test("E38N46 builds one shared link and both miners transfer from distinct harvest tiles", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  context.check = assert;
  vm.runInContext(
    `(() => {
      const name = "E38N46", pos = (x, y) => new RoomPosition(x, y, name);
      const north = { id: "north", pos: pos(24, 9) }, south = { id: "south", pos: pos(24, 10) };
      const container = { id: "container", pos: pos(24, 8), structureType: STRUCTURE_CONTAINER };
      const link = { id: "shared", pos: pos(25, 8), structureType: STRUCTURE_LINK };
      const old = { pos: pos(26, 9), structureType: STRUCTURE_LINK };
      const colony = { name, links: [{pos: pos(23, 4)}, old], constructionSites: [],
        controller: { pos: pos(20, 5), level: 6 }, availableLinks: [old] };
      const sources = [north, south];
      const structures = [container];
      colony.room = Game.rooms[name] = { name, controller: colony.controller, find: type =>
        type === FIND_SOURCES ? sources : type === FIND_STRUCTURES ? structures :
        type === FIND_MY_CONSTRUCTION_SITES ? colony.constructionSites : [] };
      Game.getObjectById = id => structures.find(s => s.id === id);
      Game.map.getRoomTerrain = () => ({ get: (x,y) =>
        (y === 8 && x >= 24 || y === 9 && x >= 25) ? 0 : TERRAIN_MASK_WALL });
      ${mockRoomPositions}
      const planner = Object.assign(Object.create(RoomPlanner.prototype), { colony, map: {link: []} });
      check(planner.nextNeededLinkPos().isEqualTo(link.pos));
      check(planner.structureShouldBeHere(STRUCTURE_LINK, link.pos));
      check(!planner.structureShouldBeHere(STRUCTURE_LINK, old.pos));
      const site = { pos: link.pos, structureType: STRUCTURE_LINK };
      colony.constructionSites.push({pos: pos(25,9), structureType: STRUCTURE_CONTAINER}, site);
      check.equal(planner.nextNeededLinkPos(), undefined);
      const mine = source => {
        const m = Object.assign(Object.create(MiningOverlord.prototype), { colony, pos: source.pos });
        m.populateStructures();
        m.harvestPos = m.nearbyHarvestPos;
        return m;
      };
      for (const source of sources) {
        const m = mine(source);
        check.equal(m.constructionSite, site);
        check.equal(m.link, undefined);
        check.equal(m.harvestPos.getRangeTo(site), 1);
        let built;
        m.standardMiningActions({ pos: m.harvestPos, memory: {}, store: { energy: 50, getCapacity: () => 50 },
          getActiveBodyparts: () => 6, build: s => { built = s; } });
        check.equal(built, site);
      }
      colony.constructionSites.length = 0;
      colony.links.push(link);
      colony.availableLinks.push(link);
      structures.push(link);
      check.equal(planner.nextNeededLinkPos(), undefined);
      const network = new LinkNetwork(colony);
      for (const [source, stand] of [[north, container.pos], [south, pos(25, 9)]]) {
        const m = mine(source);
        check(m.harvestPos.isEqualTo(stand));
        check.equal(m.link, link);
        let transferred;
        m.linkMiningActions({ pos: stand, memory: {}, store: { energy: 50, getCapacity: () => 50 },
          harvest: s => { check.equal(s, source); check(stand.isNearTo(s)); return OK; },
          transfer: l => { check(stand.isNearTo(l)); transferred = l; } });
        check.equal(transferred, link);
        network.requestTransmit(m.link);
      }
      check.equal(network.transmit.length, 1);
      Game.shard.name = "shard2";
      check.equal(getPlannedMiningLinks(name).length, 0);
    })()`,
    context,
  );
});

test("E37N46 replaces its old mine site and unlocks the second planned link at RCL7", () => {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  context.check = assert;
  vm.runInContext(
    `(() => {
      const name = "E37N46", pos = (x, y) => new RoomPosition(x, y, name);
      const sources = [{ id: "west", pos: pos(4,7) }, { id: "east", pos: pos(41,34) }];
      const targets = [pos(6,7), pos(40,36)];
      const containers = [pos(5,6), pos(41,35)].map((pos, i) =>
        ({ pos, id: "container" + i, structureType: STRUCTURE_CONTAINER }));
      const old = { pos: pos(4,5), structureType: STRUCTURE_LINK, owner: { username: MY_USERNAME },
        remove() { colony.constructionSites.splice(colony.constructionSites.indexOf(this), 1); } };
      const structures = [...containers];
      const colony = { name, level: 6, controller: {pos: pos(36,17), level: 6},
        links: [{pos: pos(25,24)}, {pos: pos(33,20)}], constructionSites: [old],
        availableLinks: [], commandCenter: {link: {}}, bunker: {}, sources, extractors: [] };
      colony.room = Game.rooms[name] = { name, controller: colony.controller, find: type =>
        type === FIND_SOURCES ? sources : type === FIND_STRUCTURES ? structures :
        [FIND_MY_CONSTRUCTION_SITES, FIND_CONSTRUCTION_SITES].includes(type) ? colony.constructionSites : [] };
      Game.getObjectById = id => structures.find(s => s.id === id);
      ${mockRoomPositions}
      RoomPosition.prototype.createConstructionSite = function(type) {
        colony.constructionSites.push({ pos: this, structureType: type });
        return OK;
      };
      const planner = Object.assign(Object.create(RoomPlanner.prototype), { colony, map: {link: []}, memory: {} });
      const obstacles = planner.getObstacles();
      for (const target of targets) {
        check(obstacles.some(p => p.isEqualTo(target)));
        check(planner.structureShouldBeHere(STRUCTURE_LINK, target));
      }
      planner.removeMisplacedConstructionSites();
      check.equal(colony.constructionSites.length, 0);
      for (const [i, target] of targets.entries()) {
        planner.buildNeededLinks();
        const [site] = colony.constructionSites;
        check.equal(colony.constructionSites.length, 1);
        check(site.pos.isEqualTo(target));
        planner.buildNeededLinks();
        check.equal(colony.constructionSites.length, 1);
        const mine = Object.assign(Object.create(MiningOverlord.prototype), { colony, pos: sources[i].pos });
        mine.populateStructures();
        check.equal(mine.constructionSite, site);
        check(mine.nearbyHarvestPos.isEqualTo(containers[i].pos));
        colony.links.push(site);
        colony.availableLinks.push(site);
        colony.constructionSites.pop();
        mine.populateStructures();
        check.equal(mine.link, site);
        check(mine.nearbyHarvestPos.isNearTo(site));
        planner.buildNeededLinks();
        check.equal(colony.constructionSites.length, 0);
        colony.level = colony.controller.level = 7;
      }
      check.equal(planner.nextNeededLinkPos(), undefined);
      Game.shard.name = "shard2";
      check.equal(getPlannedMiningLinks(name).length, 0);
    })()`,
    context,
  );
});
