import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { loadBundle } from "../helpers/screeps-runtime";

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
      check.equal(getSharedMiningLinkPos("E37N46"), undefined);
      Game.shard.name = "shard2";
      check.equal(getSharedMiningLinkPos(name), undefined);
    })()`,
    context,
  );
});
