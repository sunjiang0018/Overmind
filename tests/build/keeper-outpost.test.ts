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
    const mining = "E37N46", defense = "E38N46", sk = "E36N46", second = "E36N45", paused = "E37N49";
    const pos = (room, x=25, y=25) => new RoomPosition(x, y, room);
    const objects = {};
    Game.getObjectById = id => objects[id];
    const queue = [];
    function home(name, level) {
      const spawn = objects[name] = {id:name, pos:pos(name), structureType:STRUCTURE_SPAWN};
      const room = Game.rooms[name] = {name, controller:{my:true,level}, energyCapacityAvailable:level===7?5600:2300,
        find: type => type === FIND_STRUCTURES ? [spawn] : []};
      return Overmind.colonies[name] = {
        name, level, room, controller:room.controller, pos:spawn.pos, roomNames:[name], flags:[],
        hatchery: {pos:spawn.pos, getWaitTimeForPriority:()=>0, enqueue: request => queue.push({name,request})},
        miningSites:{}, destinations:[], state:{}, availableLinks:[], storage: spawn, terminal:{}
      };
    }
    const mine = home(mining,6), guard = home(defense,7);
    Pathing.distance = () => 55;
    Pathing.findPathToRoom = () => ({path:Array(90), incomplete:false});
    Pathing.findShortestPath = start => ({path:[pos(start.roomName,start.x+1,start.y)]});
    Object.assign(RoomPosition.prototype, {
      getRangeTo(o) { const p=o.pos??o; return p.roomName!==this.roomName ? Infinity :
        Math.max(Math.abs(this.x-p.x),Math.abs(this.y-p.y)); },
      inRangeTo(o,n) { return this.getRangeTo(o)<=n; },
      isEqualTo(o) { return this.inRangeTo(o,0); },
      isNearTo(o) { return this.inRangeTo(o,1); },
      findInRange(items,n) {return (Array.isArray(items)?items:[]).filter(o=>this.inRangeTo(o,n));},
      findClosestByRange(items) {return items[0];},
      lookFor(type) {return Object.values(objects).filter(o=>this.isEqualTo(o)&&o.look===type);},
      createFlag(name,color,secondaryColor) {
        Game.flags[name]={name,color,secondaryColor,pos:this,room:Game.rooms[this.roomName],
          get memory(){return Memory.flags[name]??={};}, setPosition(p){this.nextPos=p;return OK;}};
        return name;
      }
    });
    PHASE="run";
    ${body}
  })()`,
    context,
  );
}

test("the two staged SK flags get independent E38N46 patrols and E37N46 freight", () => {
  scenario(`
    Memory.rooms[second]={remoteMiningPaused:false};
    guard.level = 6;
    Overmind.overseer.placeKeeperOutpost();
    check.equal(Object.keys(Game.flags).length,0);
    guard.level = 7;
    Overmind.overseer.placeKeeperOutpost();
    const [flag, other] = Object.values(Game.flags);
    check.equal(flag.pos.roomName,defense);
    check.equal(flag.memory.setPos.roomName,sk);
    check.equal(flag.memory.C,defense);
    check.equal(other.memory.setPos.roomName,second);
    check.equal(other.memory.C,defense);
    check.deepEqual(miningOutpostsByColony([flag,other]),{[mining]:[second,sk]});
    const adjacent={pos:pos("E37N47"),memory:{C:mining}};
    check.deepEqual(miningOutpostsByColony([adjacent,flag]),{[mining]:[sk,"E37N47"]});
    Memory.rooms[sk]={spawnGroup:{colonies:[mining],distances:{[mining]:12},expiration:Game.time+800}};
    mine.level=mine.controller.level=8;
    Overmind.registerDirectives(true);
    const directive = Overmind.directives[flag.name];
    const patrol = directive.overlords.sourceReaper;
    check.equal(flag.nextPos.roomName,sk);
    check.equal(patrol.pos.roomName,sk);
    check.equal(patrol.colony,guard);
    check.deepEqual(patrol.spawnGroup.colonyNames,[defense]);
    patrol.init();
    patrol.spawnGroup.init();
    const otherPatrol = Overmind.directives[other.name].overlords.sourceReaper;
    check.equal(otherPatrol.pos.roomName,second);
    check.notEqual(otherPatrol.ref,patrol.ref);
    check.deepEqual(otherPatrol.spawnGroup.colonyNames,[defense]);
    otherPatrol.init();
    otherPatrol.spawnGroup.init();
    check.deepEqual(queue.map(q=>[q.name,q.request.setup.role]),[[defense,Roles.melee],[defense,Roles.melee]]);
    Overmind.overseer.placeKeeperOutpost();
    check.equal(Object.keys(Game.flags).length,2);
    pos(sk).createFlag("defend",COLOR_BLUE,COLOR_RED);
    Game.flags.defend.memory.C=mining;
    Overmind.registerDirectives();
    check.equal(Overmind.directives.defend.colony,guard);
  `);
});

test("E36N45 opens the near source first, then each farther mine after storage and staffing recover", () => {
  scenario(`
    mine.roomNames.push(second);
    mine.storage.store = {energy:30000};
    const patrol={memory:{C:defense,O:"sk>sourceReaper"},getActiveBodyparts:()=>20};
    const hostiles=[];
    const room=Game.rooms[second]={name:second, memory:Memory.rooms[second]={remoteMiningPaused:false},
      find:type=>type===FIND_MY_CREEPS?[patrol]:type===FIND_HOSTILE_CREEPS?hostiles:
        type===FIND_SOURCES?mine.sources:[]};
    pos(sk).createFlag("sk",COLOR_PURPLE,COLOR_YELLOW);
    pos(second).createFlag("sk2",COLOR_PURPLE,COLOR_YELLOW);
    mine.sources=[[3,35],[5,11],[40,7]].map(([x,y],i)=>objects[i]={id:String(i),pos:pos(second,x,y),room,look:LOOK_SOURCES});
    mine.extractors=[{pos:pos(second,45,39)}];
    const rebuild=()=>{
      Game.time++;
      Overmind.overseer.placeHarvestingDirectives(mine);
      Overmind.registerDirectives(true);
      return Object.values(mine.miningSites).map(s=>s.pos.x);
    };
    check.deepEqual(rebuild(),[]); // the other room's reaper is passing through
    patrol.memory.O="sk2>sourceReaper";
    check.deepEqual(rebuild(),[40]);
    const site=Object.values(mine.miningSites)[0];
    check.equal(site.colony,mine);
    check(!prepareMiningFlag({pos:pos(second,5,11),memory:{},color:COLOR_YELLOW,secondaryColor:COLOR_YELLOW}));
    check(!prepareMiningFlag({pos:pos(defense),memory:{setPos:pos(second,3,35)},color:COLOR_YELLOW,secondaryColor:COLOR_YELLOW}));
    check.deepEqual(rebuild(),[40]);
    const staff = site => {
      site.overlords.mine.miners=[{pos:site.pos,getActiveBodyparts:()=>10}];
      site.overlords.mine.container={pos:site.pos};
    };
    staff(site);
    mine.storage.store.energy=19999;
    check.deepEqual(rebuild(),[40]);
    mine.storage.store.energy=20000;
    hostiles.push({owner:{username:"Source Keeper"},pos:pos(second,5,11),body:[{type:ATTACK,hits:100}]});
    check.deepEqual(rebuild(),[40]);
    hostiles.pop();
    check.deepEqual(rebuild(),[40,5]);
    check.deepEqual(rebuild(),[40,5]);
    staff(Object.values(mine.miningSites)[1]);
    mine.storage.store.energy=10000;
    check.deepEqual(rebuild(),[40,5]);
    check(keeperSiteUnlocked(pos(second,5,11)));
    mine.storage.store.energy=22000;
    check.deepEqual(rebuild(),[40,5,3]);
    mine.storage.store.energy=0;
    Memory.rooms[second]=JSON.parse(JSON.stringify(Memory.rooms[second]));
    check.deepEqual(rebuild(),[40,5,3]);
    check(keeperSiteUnlocked(pos(second,3,35)));
    check(!Object.values(Overmind.directives).some(d=>d.directiveName==="extract"));
    delete Game.rooms[second];
    check(!canWorkKeeperSite(site.pos));
    Game.shard.name="shard2";
    check(keeperSiteUnlocked(pos(second,45,39)));
  `);
});

test("the E38N46 patrol clears a live keeper before camping the next lair", () => {
  scenario(`
    const keeper = {owner:{username:"Source Keeper"},pos:pos(sk,36,37)};
    const hostiles = [keeper];
    const room = Game.rooms[sk]={name:sk,find:type=>type===FIND_HOSTILE_CREEPS?hostiles:
      type===FIND_STRUCTURES?[objects.next,objects.active]:[]};
    objects.next={id:"next",room,structureType:STRUCTURE_KEEPER_LAIR,pos:pos(sk,32,5),ticksToSpawn:20};
    objects.active={id:"active",room,structureType:STRUCTURE_KEEPER_LAIR,pos:pos(sk,38,43)};
    pos(sk).createFlag("sk",COLOR_PURPLE,COLOR_YELLOW);
    Overmind.registerDirectives(true);
    const patrol = Overmind.directives.sk.overlords.sourceReaper;
    const targets = [];
    const reaper = {room,pos:pos(sk,25,25),hits:5000,hitsMax:5000,healSelfIfPossible(){},
      goTo(target,opts){targets.push(target);check.equal(opts.pathOpts.avoidSK,false);}};
    patrol.handleReaper(reaper);
    check.equal(targets.pop(),keeper);
    Game.time++;
    hostiles.pop();
    objects.active.ticksToSpawn=299;
    patrol.refresh();
    patrol.handleReaper(reaper);
    check.equal(targets.pop(),objects.next);
  `);
});

test("cleared sites create three energy mines and a mineral extractor with local hauling and retreat on lost cover", () => {
  scenario(`
    const patrol={memory:{C:defense,O:"sk>sourceReaper"}, getActiveBodyparts:()=>20};
    const hostiles=[{owner:{username:"Source Keeper"},pos:pos(sk,33,8),body:[{type:ATTACK,hits:100}]}];
    const escorts=[];
    const room=Game.rooms[sk]={name:sk,memory:{},find:type=>type===FIND_MY_CREEPS?escorts:
      type===FIND_HOSTILE_CREEPS?hostiles:type===FIND_STRUCTURES?[objects.lair,objects.extractor]:
      type===FIND_SOURCES?mine.sources:[]};
    mine.roomNames.push(sk);
    mine.sources=[[33,7],[3,13],[36,38]].map(([x,y],i)=>objects[i]={id:String(i),pos:pos(sk,x,y),room,look:LOOK_SOURCES});
    objects.lair={id:"lair",pos:pos(sk,32,5),room,structureType:STRUCTURE_KEEPER_LAIR,look:LOOK_STRUCTURES};
    objects.extractor={id:"extractor",pos:pos(sk,14,45),room,structureType:STRUCTURE_EXTRACTOR,look:LOOK_STRUCTURES};
    objects.mineral={id:"U",pos:objects.extractor.pos,mineralAmount:70000,look:LOOK_MINERALS};
    mine.extractors=[objects.extractor];
    pos(sk).createFlag("sk",COLOR_PURPLE,COLOR_YELLOW);
    Overmind.overseer.placeHarvestingDirectives(mine);
    check.equal(Object.keys(Game.flags).length,1);
    escorts.push(patrol);
    Game.time++;
    Overmind.overseer.placeHarvestingDirectives(mine);
    check.equal(Object.keys(Game.flags).length,4);
    for(const f of Object.values(Game.flags)) f.memory.C=defense;
    Overmind.registerDirectives(true);
    hostiles.pop();
    objects.lair.ticksToSpawn=299;
    Game.time++;
    Overmind.overseer.placeHarvestingDirectives(mine);
    Overmind.registerDirectives(true);
    const sites=Object.values(mine.miningSites);
    check.equal(sites.length,3);
    for (const site of sites) {
      const m = site.overlords.mine;
      check.equal(m.colony,mine);
      check.equal(m.mode,"SK");
      check(!m.memory.dismantleNeeded);
      m.init();
    }
    const extract=Object.values(Overmind.directives).find(d=>d.directiveName==="extract").overlords.extract;
    check.equal(extract.colony,mine);
    check.equal(extract.mineral,objects.mineral);
    extract.container={store:{getCapacity:()=>2000,getUsedCapacity:()=>0}};
    extract.init();
    check.equal(queue.length,4);
    check(queue.every(q=>q.request.priority>OverlordPriority.ownedRoom.work &&
        q.request.priority<OverlordPriority.ownedRoom.transport));
    check(queue.every(q=>q.name===mining && q.request.setup.role===Roles.drone));
    const site=sites.find(s=>s.pos.x===33).overlords.mine;
    const returned=Game.creeps.returned={pos:pos(mining),ticksToLive:300,getActiveBodyparts:()=>6,
      memory:{C:mining,O:mining+">worker",role:Roles.worker,colonyRetreatRoom:mining,keeperRedeploy:true}};
    recallPausedMiners();
    check.equal(returned.memory.role,Roles.drone);
    check(sites.some(s=>returned.memory.O===s.overlords.mine.ref));
    check.equal(returned.memory.colonyRetreatRoom,undefined);
    check.equal(returned.memory.keeperRedeploy,undefined);
    mine.prioritizesEnergyIncome=true;
    mine.isRoomActive=()=>true;
    site.init();
    const priority=queue.pop().request.priority;
    check(priority>OverlordPriority.ownedRoom.recoveryTransport);
    check(priority<OverlordPriority.ownedRoom.recoveryOutpostMine);
    mine.prioritizesEnergyIncome=false;
    Overmind.overseer.handleNewOutposts(mine);
    const builder=Object.assign(Object.create(WorkerOverlord.prototype),{
      colony:mine,priorityDefenseSites:()=>[],
      constructionSites:[{id:"road",structureType:STRUCTURE_ROAD,pos:pos(mining)},
        {id:"container",structureType:STRUCTURE_CONTAINER,pos:pos(sk,15,45)}],
    });
    const worker={pos:pos(mining)};
    check(builder.buildActions(worker));
    check.equal(worker.task.targetPos.roomName,sk);
    const outputs=[];
    mine.logisticsNetwork={requestOutput:target=>outputs.push(target)};
    site.container={store:{getUsedCapacity:()=>1400,energy:1400,getCapacity:()=>2000},pos:site.harvestPos};
    site.init();
    check.equal(outputs[0],site.container);
    objects.lair.ticksToSpawn=5;
    Game.time++;
    check(!canWorkKeeperSite(site.pos));
    check(canWorkKeeperSite(extract.pos));
    escorts.pop();
    Game.time++;
    queue.length=0;
    site.init();
    extract.init();
    check.equal(queue.length,0);
    check.equal(outputs.length,1);
    const retreats=[];
    const drone={safelyInRoom:()=>false,goToRoom:r=>retreats.push(r)};
    site.miners=[drone];
    extract.drones=[drone];
    site.run();
    extract.run();
    check.deepEqual(retreats,[mining,mining]);
    const logistics = Object.assign(Object.create(TransportOverlord.prototype), {colony:mine});
    const truck = {pos:pos(sk),memory:{task:{_target:{_pos:site.pos}}},
      set task(t){ this.memory.task=t; }};
    logistics.checkRemoteTrip(truck);
    check.equal(truck.memory.task.targetPos.roomName,mining);
    check.equal(truck.memory.task.name,"goToRoom");
  `);
});

test("E37N48 and E37N49 recall miners independently and leave E37N47 active", () => {
  scenario(`
    const other="E37N47", recalled="E37N48";
    for(const name of [paused,recalled,other]) {
      pos(name).createFlag("outpost:"+name,COLOR_PURPLE,COLOR_PURPLE);
      pos(name).createFlag("mine:"+name,COLOR_YELLOW,COLOR_YELLOW);
      for(const kind of ["outpost","mine"]) Game.flags[kind+":"+name].memory.C=mining;
      Game.creeps[name]={memory:{C:mining,O:"mine:"+name+">mine",role:Roles.drone}};
    }
    const task = (room, parent=null) => ({_target:{_pos:pos(room)},_parent:parent});
    Game.creeps.truck={memory:{C:mining,role:Roles.transport,task:task(mining,task(paused))}};
    Game.creeps.outbound={memory:{C:mining,role:Roles.transport,task:task(recalled,task(mining))}};
    Game.creeps.returning={memory:{C:mining,role:Roles.transport,task:task(mining)}};
    const finalPickup={...task(recalled,{...task(mining),name:"transfer"}),name:"withdraw",
      data:{resourceType:RESOURCE_ENERGY,recoverPausedEnergy:true}};
    Game.creeps.recovery={memory:{C:mining,role:Roles.transport,task:finalPickup}};
    recallPausedMiners();
    const flags = new GameCache().outpostFlags;
    check.deepEqual(miningOutpostsByColony(flags),{[mining]:[other]});
    check.equal(flags.length,3);
    Overmind.registerDirectives();
    check.equal(Object.keys(Overmind.directives).length,2);
    check(Overmind.directives["mine:"+other]);
    check(!Overmind.directives["mine:"+paused]);
    check(!Overmind.directives["mine:"+recalled]);
    check.equal(Game.creeps[paused].memory.colonyRetreatRoom,mining);
    check.equal(Game.creeps[recalled].memory.colonyRetreatRoom,mining);
    check.equal(Game.creeps[recalled].memory.keeperRedeploy,true);
    check.equal(Game.creeps[other].memory.role,Roles.drone);
    check.equal(Game.creeps.truck.memory.task,null);
    check.equal(Game.creeps.outbound.memory.task,null);
    check(Game.creeps.returning.memory.task);
    check.equal(Game.creeps.recovery.memory.task,finalPickup);
    Memory.rooms[paused]={remoteMiningPaused:false};
    check.deepEqual(miningOutpostsByColony(flags),{[mining]:[paused,other]});
    Overmind.registerDirectives();
    check.equal(Object.keys(Overmind.directives).length,4);
    check(!Overmind.directives["mine:"+recalled]);
    Memory.rooms[recalled]={remoteMiningPaused:false};
    Overmind.registerDirectives();
    check.equal(Object.keys(Overmind.directives).length,6);
    Game.shard.name="shard2";
    delete Memory.rooms[paused].remoteMiningPaused;
    delete Memory.rooms[recalled].remoteMiningPaused;
    check(!isRemoteMiningPaused(paused));
    check(!isRemoteMiningPaused(recalled));
    check(canWorkKeeperSite(pos(sk)));
    Overmind.overseer.placeKeeperOutpost();
    check.equal(Object.keys(Game.flags).length,6);
  `);
});

test("E36N45 keeps its flags but recalls crews and stops SK work without affecting E36N46", () => {
  scenario(`
    Overmind.overseer.placeKeeperOutpost();
    check.deepEqual(Object.values(Game.flags).map(f=>f.memory.setPos.roomName),[sk]);
    pos(second).createFlag("sk2",COLOR_PURPLE,COLOR_YELLOW);
    pos(second,40,7).createFlag("mine2",COLOR_YELLOW,COLOR_YELLOW);
    pos(defense).createFlag("escort",COLOR_BLUE,COLOR_RED);
    Game.flags.escort.memory.setPos=pos(second);
    const miner=Game.creeps.worker={memory:{C:mining,O:"mine2>mine",role:Roles.drone}};
    const truck=Game.creeps.truck={memory:{C:mining,role:Roles.transport,task:{_target:{_pos:pos(second)}}}};
    const m=Memory.rooms[second]={keeperSourcesUnlocked:3};
    check(isRemoteMiningPaused(second));
    check(!isRemoteMiningPaused(sk));
    check(!keeperSiteUnlocked(Game.flags.mine2.pos));
    check(!canWorkKeeperSite(Game.flags.mine2.pos));
    recallPausedMiners();
    check.equal(miner.memory.role,Roles.worker);
    check.equal(miner.memory.colonyRetreatRoom,mining);
    check.equal(truck.memory.task,null);
    check.deepEqual(miningOutpostsByColony(new GameCache().outpostFlags),{[mining]:[sk]});
    for(const name of ["sk2","mine2","escort"])check(!prepareMiningFlag(Game.flags[name]));
    let recalled=false;
    guard.spawns=[objects[defense]];
    DefaultOverlord.prototype.run.call({colony:guard,idleZerg:[{memory:{O:"sk2>sourceReaper"},pos:pos(second),
      goTo(s){recalled=s===guard.spawns[0]}}]});
    check(recalled);
    const orphan={memory:{O:"expired>outpostDefense"},pos:pos(second),goTo(){this.goingHome=true}};
    const idle={memory:{O:"other>outpostDefense"},pos:pos(sk),goTo(){throw Error("unrelated escort")}};
    const retreat=()=>DefaultOverlord.prototype.run.call({colony:guard,idleZerg:[orphan,idle]});
    retreat();check(orphan.goingHome);
    orphan.pos=pos(sk);orphan.goingHome=false;
    retreat();check(orphan.goingHome);
    m.remoteMiningPaused=false;
    check(keeperSiteUnlocked(Game.flags.mine2.pos));
    for(const name of ["sk2","mine2","escort"])check(prepareMiningFlag(Game.flags[name]));
    check.equal(m.keeperSourcesUnlocked,3);
  `);
});
