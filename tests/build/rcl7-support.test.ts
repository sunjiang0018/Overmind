import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";

function scenario(body: string) {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  context.check = assert;
  vm.runInContext(
    `(() => {
    const name = "E37N46", donorName = "E38N46";
    const pos = (x,y) => new RoomPosition(x,y,name);
    const sites = [], built = [], queue = [];
    const anchor = pos(24,23);
    const c = Overmind.colonies[name] = {
      name, ref:name, level:6, pos:anchor, memory:{}, state:{}, defcon:0,
      controller:{id:"controller",my:true,level:6,pos:pos(36,17),ticksToDowngrade:120000},
      upgradeSite:{surplusEnergy:400000,upgradePowerNeeded:45,battery:{id:"battery",pos:pos(34,19),store:{energy:1200}}},
      storage:{id:"storage",pos:pos(23,23),store:{energy:405000}}, overlords:{work:{}},
      constructionSites:[], links:[{pos:pos(25,24)},{pos:pos(33,20)},{pos:pos(6,7)}],
      commandCenter:{link:{}}, bunker:{anchor}, sources:[], extractors:[]
    };
    c.room = Game.rooms[name] = { name, controller:c.controller, energyCapacityAvailable:2300,
      find: type => type === FIND_MY_CONSTRUCTION_SITES ? sites : type === FIND_STRUCTURES ? built : [] };
    const donor = Overmind.colonies[donorName] = {
      name:donorName, level:7, controller:{my:true}, state:{}, defcon:0, storage:{store:{energy:44000}},
      room:{name:donorName,energyCapacityAvailable:5600,find:type => type===FIND_SOURCES ? [{},{}] : []},
      getCreepsByRole: role => role===Roles.queen ? [{}] : [{room:donor.room},{room:donor.room}],
      hatchery:{enqueue: request => queue.push(request)}
    };
    Object.assign(RoomPosition.prototype,{
      isEqualTo(o){const p=o.pos??o;return p.x===this.x&&p.y===this.y&&this.roomName===p.roomName;},
      getRangeTo(o){const p=o.pos??o;return Math.max(Math.abs(p.x-this.x),Math.abs(p.y-this.y));},
      findInRange(objects,n){return objects.filter(o=>this.getRangeTo(o)<=n);},
      findClosestByRange(objects){return objects[0];},
      lookFor(type){return (type===LOOK_STRUCTURES?built:sites).filter(s=>this.isEqualTo(s));},
      createConstructionSite(type){
        const site={id:type+"-"+this.x+"-"+this.y,structureType:type,pos:this,my:true};
        sites.push(site);
        c.constructionSites.push(site);
        return OK;
      }
    });
    const planner=c.roomPlanner=new RoomPlanner(c);
    planner.memory.active=false;
    planner.memory.bunkerData={anchor};
    const aid=c.overlords.rcl7Support=new Rcl7SupportOverlord(c);
    const worker={
      room:donor.room, store:{energy:0,getCapacity:()=>800}, flee:()=>false,
      safelyInRoom(n){return n===this.room.name;}, goToRoom(n){this.destination=n;},
      get isIdle(){return !this.task;},run(){},reassign(o){this.next=o;}
    };
    ${body}
  })()`,
    context,
  );
}

test("E38N46 donates only spare spawn capacity and the two workers refuel in E37N46", () => {
  scenario(`
    check(isRcl7SupportTarget(name));
    check(!isRcl7SupportTarget(donorName));
    Game.shard.name="shard2";
    check(!isRcl7SupportTarget(name));
    Game.shard.name="shard3";
    donor.storage.store.energy=24999;
    aid.init();
    donor.storage.store.energy=44000;
    donor.defcon=1;
    aid.init();
    donor.defcon=0;
    donor.state.bootstrapping=true;
    aid.init();
    donor.state.bootstrapping=false;
    Game.cpu.bucket=499;
    aid.init();
    Game.cpu.bucket=5000;
    c.upgradeSite.surplusEnergy=0;
    aid.init();
    check.equal(queue.length,0);
    c.upgradeSite.surplusEnergy=400000;
    aid.init();
    check.equal(queue.length,1);
    const {setup,overlord,priority}=queue[0];
    check.equal(overlord,aid);
    check(priority > OverlordPriority.ownedRoom.transport && priority < OverlordPriority.upgrading.upgrade);
    const proto=Hatchery.prototype.generateProtoCreep.call({colony:donor},setup,overlord);
    check.equal(proto.memory.C,name);
    check.equal(proto.memory.O,name+">rcl7Support");
    check.equal(proto.body.filter(part=>part===WORK).length,16);
    aid.workers.push(worker,{spawning:true});
    aid.init();
    check.equal(queue.length,1);
    aid.run();
    check.equal(worker.destination,name);
    check(!worker.task);
    worker.room=c.room;
    aid.run();
    check.equal(worker.task._target.ref,"battery");
    worker.store.energy=800;
    worker.task=null;
    aid.run();
    check.equal(worker.task.name,"upgrade");
    check.equal(worker.task._target.ref,"controller");
    c.level=c.controller.level=7;
    aid.init();
    aid.run();
    check.equal(planner.memory.recheckStructuresAt,Game.time);
    check.equal(c.upgradeSite.upgradePowerNeeded,0);
    check(!worker.task);
    sites.push({structureType:STRUCTURE_LAB,id:"lab",pos:pos(27,20)},
      {structureType:STRUCTURE_SPAWN,id:"spawn",pos:pos(25,22)});
    Game.time++;
    aid.init();
    aid.run();
    check.equal(worker.task._target.ref,"spawn");
    worker.store.energy=0;
    worker.task=null;
    aid.run();
    check.equal(worker.task._target.ref,"storage");
    c.controller.ticksToDowngrade=500;
    c.upgradeSite.upgradePowerNeeded=30;
    aid.init();
    check.equal(c.upgradeSite.upgradePowerNeeded,30);
  `);
});

test("E38N46 keeps its factory site on a bunker recheck without changing the shared layout", () => {
  scenario(`
    const center = new RoomPosition(34, 18, donorName);
    const factory = new RoomPosition(29, 22, donorName);
    const removed = [];
    const site = pos => ({pos, structureType: STRUCTURE_FACTORY, owner: {username: MY_USERNAME},
      remove: () => removed.push(pos)});
    const misplaced = new RoomPosition(30, 23, donorName);
    donor.room.find = type => type === FIND_CONSTRUCTION_SITES ? [site(factory), site(misplaced)] : [];
    donor.memory = {roomPlanner: {active: false, bunkerData: {anchor: center}}};
    donor.level = donor.controller.level = 8;
    const home = new RoomPlanner(donor);
    home.removeMisplacedConstructionSites();
    check.deepEqual(removed, [misplaced]);
    check(!home.getStructureMapForBunkerAt(center, 6).factory);
    for (const level of [7, 8]) {
      const map = home.getStructureMapForBunkerAt(center, level);
      check.equal(map.factory.length, 1);
      check(map.factory[0].isEqualTo(factory));
      check.equal(Object.values(map).flat().filter(p => p.isEqualTo(factory)).length, 1);
      check(home.getBunkerStructurePlacement(STRUCTURE_FACTORY, center, level)[0].isEqualTo(factory));
    }
    const neighbor = new RoomPlanner({name: "E37N48", memory: {}});
    check(!neighbor.getStructureMapForBunkerAt({x: 28, y: 8}, 8).factory);
    check(planner.getStructureMapForBunkerAt(anchor, 8).factory[0].isEqualTo(pos(24, 25)));
    Game.shard.name = "shard2";
    check(!home.getStructureMapForBunkerAt(center, 8).factory);
  `);
});

test("the planned RCL7 buildings fit the RCL8 bunker and finish across multiple construction batches", () => {
  scenario(`
    const six=planner.getStructureMapForBunkerAt(anchor,6);
    check(!six.factory);
    for(const [type,positions] of Object.entries(six)){
      if(type!==STRUCTURE_ROAD) for(const p of positions)built.push({structureType:type,pos:p});
    }
    for(const level of [7,8]){
      const map=planner.getStructureMapForBunkerAt(anchor,level);
      check.equal(map.factory.length,1);
      check(map.factory[0].isEqualTo(pos(24,25)));
      check.equal(Object.values(map).flat().filter(p=>p.isEqualTo(pos(24,25))).length,1);
      check.equal(map.tower.length,CONTROLLER_STRUCTURES.tower[level]);
      check.equal(map.tower.some(p=>p.isEqualTo(pos(20,18))),level===8);
      check(map.tower.some(p=>p.isEqualTo(pos(24,24))));
      check(planner.getObstacles().some(p=>p.isEqualTo(pos(24,25))));
      check(planner.getObstacles().some(p=>p.isEqualTo(pos(20,18))));
    }
    Game.shard.name="shard2";
    check(!planner.getStructureMapForBunkerAt(anchor,7).factory);
    check(planner.getStructureMapForBunkerAt(anchor,8).tower.some(p=>p.isEqualTo(pos(24,25))));
    Game.shard.name="shard3";
    c.level=c.controller.level=7;
    c.constructionSites=Array.from({length:10},()=>({structureType:STRUCTURE_ROAD}));
    aid.init();
    RoomPlanner.settings.maxSitesPerColony=10;
    planner.buildMissingStructures();
    check.equal(sites.length,10);
    check.equal(sites[0].structureType,STRUCTURE_SPAWN);
    check.equal(sites[1].structureType,STRUCTURE_TOWER);
    const first=sites.splice(0);
    built.push(...first);
    c.constructionSites.length=10;
    Game.time++;
    aid.init();
    check(aid.building);
    check.equal(queue.length,0);
    planner.buildMissingStructures();
    planner.buildNeededLinks();
    const additions=first.concat(sites);
    check.deepEqual(additions.map(s=>s.structureType).sort(),
      ["spawn","tower",...Array(10).fill("extension"),"link","container","lab","lab","lab","factory"].sort());
    check(sites.some(s=>s.structureType===STRUCTURE_LINK && s.pos.isEqualTo(pos(40,36))));
    check(planner.structureShouldBeHere(STRUCTURE_FACTORY,pos(24,25)));
    check(!planner.structureShouldBeHere(STRUCTURE_FACTORY,pos(20,18)));
    Object.assign(c,{spawns:Array(2),towers:Array(3),extensions:Array(50),labs:Array(6),links:Array(4)});
    built.push(...sites.filter(s=>s.structureType!==STRUCTURE_FACTORY));
    Game.time++;
    aid.init();
    check(aid.building);
    c.factory=sites.find(s=>s.structureType===STRUCTURE_FACTORY);
    worker.room=c.room;
    aid.workers.push(worker);
    queue.length=0;
    aid.init();
    aid.run();
    check.equal(aid.memory.phase,"complete");
    check.equal(worker.next,c.overlords.work);
    check.equal(queue.length,0);
    c.factory=undefined;
    aid.init();
    check.equal(queue.length,0);
  `);
});

test("RCL7 refills the construction queue when sites finish after the scheduled recheck", () => {
  scenario(`
    Game.time=84913380;
    c.id=0;
    c.level=c.controller.level=7;
    aid.memory.phase="build";
    planner.memory.recheckStructuresAt=84912889;
    planner.barrierPlanner.run=planner.roadPlanner.run=()=>{};
    const plan=planner.getStructureMapForBunkerAt(anchor,7);
    for(const [type,amount] of Object.entries({spawn:2,tower:3,extension:48,container:1,lab:3,link:1,storage:1,terminal:1})){
      for(const p of plan[type].slice(0,amount)) built.push({pos:p,structureType:type});
    }
    c.links.push({pos:pos(40,36)});
    c.constructionSites=Array.from({length:10},()=>({structureType:STRUCTURE_ROAD}));
    RoomPlanner.settings.siteCheckFrequency=50;
    RoomPlanner.settings.maxSitesPerColony=10;
    check(!planner.shouldRecheck(1));
    for(let i=0;i<3;i++){
      aid.init();
      planner.run();
      Game.time++;
    }
    check.deepEqual(sites.map(s=>s.structureType).sort(),
      ["extension","extension","container","lab","lab","lab","factory"].sort());
  `);
});

test("the northwest RCL8 tower receives queen deliveries while the factory stays out of the route", () => {
  scenario(`
    c.level=c.controller.level=8;
    const relocated={structureType:STRUCTURE_TOWER,pos:pos(20,18)};
    const factory={structureType:STRUCTURE_FACTORY,pos:pos(24,25)};
    built.push(relocated,factory);
    check(computeQuadrant(c,quadrantFillOrder.upperLeft).includes(relocated));
    check(!computeQuadrant(c,quadrantFillOrder.lowerLeft).includes(factory));
    Game.shard.name="shard2";
    check(!computeQuadrant(c,quadrantFillOrder.upperLeft).includes(relocated));
  `);
});
