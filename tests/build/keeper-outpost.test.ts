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
    const mining = "E37N46", neighbor = "E38N46", sk = "E36N46", second = "E36N45", paused = "E37N49";
    const oxygen = "E35N46", keanium = "E35N44";
    const pos = (room, x=25, y=25) => new RoomPosition(x, y, room);
    const objects = {};
    Game.getObjectById = id => objects[id];
    const queue = [];
    function home(name, level) {
      const spawn = objects[name] = {id:name, pos:pos(name), structureType:STRUCTURE_SPAWN};
      const room = Game.rooms[name] = {name, controller:{my:true,level}, energyCapacityAvailable:level===8?12900:level===7?5600:2300,
        find: type => type === FIND_STRUCTURES ? [spawn] : []};
      return Overmind.colonies[name] = {
        name, level, room, controller:room.controller, pos:spawn.pos, roomNames:[name], flags:[],
        hatchery: {pos:spawn.pos, getWaitTimeForPriority:()=>0, enqueue: request => queue.push({name,request})},
        miningSites:{}, destinations:[], state:{}, availableLinks:[], storage: spawn, terminal:{}
      };
    }
    const mine = home(mining,7);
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

test("E37N46 alone stages and spawns independent patrols for all active SK outposts", () => {
  scenario(`
    check(!isRemoteMiningPaused(second));
    mine.level = mine.controller.level = 6;
    Overmind.overseer.placeKeeperOutpost();
    check.equal(Object.keys(Game.flags).length,0);
    mine.level = mine.controller.level = 7;
    Overmind.overseer.placeKeeperOutpost();
    check.equal(Object.keys(Game.flags).length,3);
    const [flag, other, mineral] = Object.values(Game.flags);
    check.deepEqual(mineral.memory.setPos,pos(oxygen,42,5));
    check.equal(mineral.memory.C,mining);
    check.equal(flag.pos.roomName,mining);
    check.equal(flag.memory.setPos.roomName,sk);
    check.equal(flag.memory.C,mining);
    check.equal(other.memory.setPos.roomName,second);
    check.equal(other.memory.C,mining);
    check.deepEqual(miningOutpostsByColony([flag,other,mineral]),{[mining]:[oxygen,second,sk]});
    const adjacent={pos:pos("E37N47"),memory:{C:mining}};
    check.deepEqual(miningOutpostsByColony([adjacent,flag]),{[mining]:[sk,"E37N47"]});
    Overmind.registerDirectives(true);
    const directive = Overmind.directives[flag.name];
    const patrol = directive.overlords.sourceReaper;
    check.equal(flag.nextPos.roomName,sk);
    check.equal(patrol.pos.roomName,sk);
    check.equal(patrol.colony,mine);
    check.deepEqual(patrol.spawnGroup.colonyNames,[mining]);
    patrol.init();
    patrol.spawnGroup.init();
    const otherPatrol = Overmind.directives[other.name].overlords.sourceReaper;
    check.equal(otherPatrol.pos.roomName,second);
    check.notEqual(otherPatrol.ref,patrol.ref);
    check.deepEqual(otherPatrol.spawnGroup.colonyNames,[mining]);
    otherPatrol.init();
    otherPatrol.spawnGroup.init();
    const mineralPatrol = Overmind.directives[mineral.name].overlords.sourceReaper;
    mineralPatrol.init();
    mineralPatrol.spawnGroup.init();
    check.deepEqual(queue.map(q=>[q.name,q.request.setup.role]),Array(3).fill([mining,Roles.melee]));
    Overmind.overseer.placeKeeperOutpost();
    check.equal(Object.keys(Game.flags).length,3);
  `);
});

test("a rebuild adopts existing SK crews and stale spawn groups without duplicating patrols", () => {
  scenario(`
    const other = home(neighbor,8);
    const room = Game.rooms[sk] = {name:sk,memory:Memory.rooms[sk]={
      spawnGroup:{colonies:[neighbor],distances:{[neighbor]:12},expiration:Game.time+800}
    },find:type=>type===FIND_MY_CREEPS?[soldier]:[]};
    pos(sk).createFlag("sk",COLOR_PURPLE,COLOR_YELLOW);
    pos(neighbor).createFlag("escort",COLOR_BLUE,COLOR_RED);
    Game.flags.escort.memory.setPos=pos(sk);
    pos(sk).createFlag("npc",COLOR_BLUE,COLOR_BLUE);
    for (const flag of Object.values(Game.flags)) flag.memory.C=neighbor;
    Object.assign(Game.flags.sk.memory,{D:{u:12,w:12,X:Game.time+800},recalcColonyOnTick:Game.time});
    const soldier=Game.creeps.soldier={name:"soldier",room,pos:pos(sk),body:[{type:ATTACK,hits:100}],
      ticksToLive:1200,memory:{C:neighbor,O:"sk>sourceReaper",role:Roles.melee},getActiveBodyparts:()=>1};
    const escort=Game.creeps.escortUnit={name:"escortUnit",pos:pos(neighbor),body:[{type:HEAL,hits:100}],
      memory:{C:neighbor,O:"escort>outpostDefense",role:Roles.healer}};
    const unrelated=Game.creeps.other={name:"other",pos:pos(sk),memory:{C:neighbor,O:"other>guard",role:Roles.melee}};
    check.deepEqual(miningOutpostsByColony(new GameCache().outpostFlags),{[mining]:[sk]});
    Overmind.registerColonies=()=>{};
    mine.spawnMoarOverlords=other.spawnMoarOverlords=()=>{};
    Overmind.build();
    check.equal(Overmind.directives.escort.colony,mine);
    check.equal(Overmind.directives.npc.colony,mine);
    const patrol=Overmind.directives.sk.overlords.sourceReaper;
    check.equal(patrol.colony,mine);
    check.deepEqual(patrol.spawnGroup.colonyNames,[mining]);
    check.deepEqual(patrol.spawnGroup.memory.distances,{[mining]:90});
    check.equal(patrol.spawnGroup.stats.avgDistance,90);
    check.equal(Game.flags.sk.memory.D,undefined);
    check.equal(Game.flags.sk.memory.recalcColonyOnTick,undefined);
    check.equal(soldier.memory.C,mining);
    check.equal(escort.memory.C,mining);
    check.deepEqual(Overmind.cache.creepsByColony[mining],[soldier,escort]);
    check.deepEqual(Overmind.cache.creepsByColony[neighbor],[unrelated]);
    check(canWorkKeeperSite(pos(sk)));
    patrol.init();patrol.spawnGroup.init();
    check.equal(queue.length,0);
  `);
});

test("SK flags wait for E37N46 on shard3 and keep their original colony on other shards", () => {
  scenario(`
    home(neighbor,8);
    delete Overmind.colonies[mining];
    Overmind.overseer.placeKeeperOutpost();
    check.equal(Object.keys(Game.flags).length,0);
    pos(sk).createFlag("sk",COLOR_PURPLE,COLOR_YELLOW);
    const flag=Game.flags.sk;
    flag.memory.C=neighbor;
    check(!prepareMiningFlag(flag));
    Game.shard.name="shard2";
    Overmind.colonies[mining]=mine;
    const soldier=Game.creeps.soldier={memory:{C:neighbor,O:"sk>sourceReaper",role:Roles.melee}};
    prepareMiningCrews();
    check.equal(soldier.memory.C,neighbor);
    check(prepareMiningFlag(flag));
    check.equal(flag.memory.C,neighbor);
    check.deepEqual(miningOutpostsByColony([flag]),{[neighbor]:[sk]});
  `);
});

test("E36N45 opens the near source first, then each farther mine after storage and staffing recover", () => {
  scenario(`
    mine.roomNames.push(second);
    mine.storage.store = {energy:30000};
    const patrol={memory:{C:mining,O:"sk>sourceReaper"},getActiveBodyparts:()=>20};
    const hostiles=[];
    const room=Game.rooms[second]={name:second, memory:Memory.rooms[second]={},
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
    check(!prepareMiningFlag({pos:pos(neighbor),memory:{setPos:pos(second,3,35)},color:COLOR_YELLOW,secondaryColor:COLOR_YELLOW}));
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

test("the E37N46 patrol clears a live keeper before camping the next lair", () => {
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
    const patrol={memory:{C:mining,O:"sk>sourceReaper"}, getActiveBodyparts:()=>20};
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
    for(const f of Object.values(Game.flags)) f.memory.C=neighbor;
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
    prepareMiningCrews();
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
    const drone={pos:site.pos,safelyInRoom:()=>false,goToRoom:r=>retreats.push(r)};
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
    prepareMiningCrews();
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

test("E36N45 resumes its unlocked mines after a manual pause without affecting E36N46", () => {
  scenario(`
    const m=Memory.rooms[second]={keeperSourcesUnlocked:3,remoteMiningPaused:true};
    Overmind.overseer.placeKeeperOutpost();
    check.deepEqual(Object.values(Game.flags).map(f=>f.memory.setPos.roomName),[sk,oxygen]);
    pos(second).createFlag("sk2",COLOR_PURPLE,COLOR_YELLOW);
    pos(second,40,7).createFlag("mine2",COLOR_YELLOW,COLOR_YELLOW);
    pos(neighbor).createFlag("escort",COLOR_BLUE,COLOR_RED);
    Game.flags.escort.memory.setPos=pos(second);
    const soldier=Game.creeps.soldier={memory:{C:neighbor,O:"sk2>sourceReaper",role:Roles.melee,
      colonyRetreatRoom:neighbor,_go:{path:"old"}},pos:pos(second)};
    const miner=Game.creeps.worker={memory:{C:mining,O:"mine2>mine",role:Roles.drone}};
    const truck=Game.creeps.truck={memory:{C:mining,role:Roles.transport,task:{_target:{_pos:pos(second)}}}};
    check(isRemoteMiningPaused(second));
    check(!isRemoteMiningPaused(sk));
    check(!keeperSiteUnlocked(Game.flags.mine2.pos));
    check(!canWorkKeeperSite(Game.flags.mine2.pos));
    prepareMiningCrews();
    check.equal(miner.memory.role,Roles.worker);
    check.equal(miner.memory.colonyRetreatRoom,mining);
    check.equal(truck.memory.task,null);
    check.deepEqual(miningOutpostsByColony(new GameCache().outpostFlags),{[mining]:[oxygen,sk]});
    for(const name of ["sk2","mine2","escort"])check(!prepareMiningFlag(Game.flags[name]));
    check.equal(soldier.memory.C,mining);
    check.equal(soldier.memory.colonyRetreatRoom,mining);
    check.equal(soldier.memory._go,undefined);
    let recalled=false;
    mine.spawns=[objects[mining]];
    soldier.goTo=s=>{recalled=s===mine.spawns[0]};
    DefaultOverlord.prototype.run.call({colony:mine,idleZerg:[soldier]});
    check(recalled);
    const orphan={memory:{O:"expired>outpostDefense"},pos:pos(second),goTo(){this.goingHome=true}};
    const idle={memory:{O:"other>outpostDefense"},pos:pos(sk),goTo(){throw Error("unrelated escort")}};
    const retreat=()=>DefaultOverlord.prototype.run.call({colony:mine,idleZerg:[orphan,idle]});
    retreat();check(orphan.goingHome);
    orphan.pos=pos(sk);orphan.goingHome=false;
    retreat();check(orphan.goingHome);
    delete m.remoteMiningPaused;
    check(!isRemoteMiningPaused(second));
    check.deepEqual(miningOutpostsByColony(new GameCache().outpostFlags),{[mining]:[second,oxygen,sk]});
    check(keeperSiteUnlocked(Game.flags.mine2.pos));
    check(keeperSiteUnlocked(pos(second,3,35)));
    for(const name of ["sk2","mine2","escort"])check(prepareMiningFlag(Game.flags[name]));
    check.equal(m.keeperSourcesUnlocked,3);
  `);
});

test("E35N46 accepts only the oxygen extractor and watches its lair while E36N45 ignores the mineral", () => {
  scenario(`
    const energy=pos(oxygen,38,44), mineral=pos(oxygen,42,5);
    const flag=(pos,secondaryColor)=>({pos,color:COLOR_YELLOW,secondaryColor,memory:{}});
    check(!prepareMiningFlag(flag(energy,COLOR_YELLOW)));
    check(!prepareMiningFlag(flag(mineral,COLOR_YELLOW)));
    check(!prepareMiningFlag(flag(energy,COLOR_CYAN)));
    check(prepareMiningFlag(flag(mineral,COLOR_CYAN)));
    check(!prepareMiningFlag(flag(pos(second,45,39),COLOR_CYAN)));
    check(!prepareMiningFlag(flag(pos(second,40,7),COLOR_CYAN)));
    const patrol={memory:{C:mining,O:"skO>sourceReaper"},getActiveBodyparts:()=>20};
    const enemy={owner:{username:"Source Keeper"},pos:energy,body:[{type:ATTACK,hits:100}]};
    const room=Game.rooms[oxygen]={name:oxygen,memory:Memory.rooms[oxygen]={},
      find:type=>type===FIND_MY_CREEPS?[patrol]:type===FIND_HOSTILE_CREEPS?[enemy]:
        type===FIND_STRUCTURES?[objects.far,objects.near,objects.extractor,objects.box]:[]};
    objects.near={id:"near",pos:pos(oxygen,46,8),structureType:STRUCTURE_KEEPER_LAIR,ticksToSpawn:150,room};
    objects.far={id:"far",pos:pos(oxygen,40,39),structureType:STRUCTURE_KEEPER_LAIR,room};
    objects.extractor={id:"extractor",pos:mineral,structureType:STRUCTURE_EXTRACTOR,room,look:LOOK_STRUCTURES};
    objects.oxygen={id:"oxygen",pos:mineral,mineralType:"O",mineralAmount:15000,room,look:LOOK_MINERALS};
    objects.box={id:"box",pos:pos(oxygen,41,6),structureType:STRUCTURE_CONTAINER,room,store:{O:0}};
    mine.roomNames.push(oxygen);
    mine.extractors=[objects.extractor];
    mine.sources=[{pos:energy}];
    mineral.createFlag("skO",COLOR_PURPLE,COLOR_YELLOW);
    Overmind.overseer.placeHarvestingDirectives(mine);
    Overmind.registerDirectives(true);
    check.equal(Overmind.directives.skO.overlords.sourceReaper.targetLair,objects.near);
    check.equal(Object.keys(mine.miningSites).length,0);
    const order=Object.values(Overmind.directives).find(d=>d.directiveName==="extract").overlords.extract;
    check.equal(order.colony,mine);
    order.init();
    check.deepEqual(queue.map(q=>[q.name,q.request.setup.role]),[[mining,Roles.drone],[mining,Roles.transport]]);
    queue.length=0;
    objects.oxygen.mineralType="K";
    order.init();
    check.equal(queue.length,0);
    Game.shard.name="shard2";
    check(keeperSiteUnlocked(energy));
  `);
});

test("oxygen cleanup waits for a visible empty site, the last partial load and confirmed home delivery", () => {
  scenario(`
    const p=pos(oxygen,42,5), box={pos:pos(oxygen,41,6),store:{O:0}};
    const patrol={memory:{C:mining,O:"skO>sourceReaper"},getActiveBodyparts:()=>20};
    const drops=[{pos:box.pos,resourceType:"O",amount:5},{pos:box.pos,resourceType:"energy",amount:800}];
    const tombs=[{pos:box.pos,store:{O:10}}];
    const room=Game.rooms[oxygen]={name:oxygen,memory:Memory.rooms[oxygen]={},
      find:t=>t===FIND_MY_CREEPS?[patrol]:t===FIND_DROPPED_RESOURCES?drops:t===FIND_TOMBSTONES?tombs:[]};
    p.createFlag("skO",COLOR_PURPLE,COLOR_YELLOW);
    p.createFlag("ox",COLOR_YELLOW,COLOR_CYAN);
    const requests=[],moves=[],transfers=[];
    const truck={memory:{O:"ox>mineral"},pos:pos(oxygen,40,7),store:{O:0,getFreeCapacity:()=>1600},
      pickup:t=>transfers.push(t),withdraw:(t,res)=>transfers.push([t,res]),
      transfer(t,res){transfers.push([t,res]);return OK},goTo:t=>moves.push(t)};
    const miner={...truck,memory:{O:"ox>mineral"},pos:box.pos,store:{O:7}};
    const order=Object.assign(Object.create(RotatingMineralOverlord.prototype),{
      colony:mine,pos:p,room,container:box,extractor:{},mineral:{mineralType:"O",mineralAmount:0,ticksToRegeneration:50000},
      drones:[miner],carriers:[truck],wishlist:(n,s)=>requests.push(s.role),
    });
    mine.terminal={pos:pos(mining),store:{getFreeCapacity:()=>1000}};
    mine.storage.store={getFreeCapacity:()=>10000};
    order.init();order.run();
    const batch=room.memory.mineralBatch;
    check.deepEqual(requests,[Roles.transport]);
    check.equal(batch.awaitingPickup,15);
    check.equal(batch.inTransit,7);
    check.deepEqual(transfers,[[box,"O"],drops[0]]);
    order.drones=[];miner.store.O=0;box.store.O=7;drops.shift();truck.store.O=5;
    Game.time++;order.init();order.run();check.deepEqual(transfers.pop(),[tombs[0],"O"]);
    tombs.pop();truck.store.O=15;Game.time++;order.init();order.run();check.deepEqual(transfers.pop(),[box,"O"]);
    box.store.O=0;truck.store.O=22;
    Game.time++;order.init();order.run();check.equal(moves.pop(),mine.terminal);
    check(!isRemoteMiningPaused(oxygen));
    truck.pos=pos(mining,24,25);
    Game.time++;order.init();order.run();check.equal(batch.delivered,0);
    Game.time++;order.init();order.run();check.equal(batch.delivered,0);
    truck.store.O=12;mine.terminal.store.getFreeCapacity=()=>0;
    Game.time++;order.init();order.run();check.equal(batch.delivered,10);
    check.deepEqual(transfers.pop(),[mine.storage,"O"]);
    truck.store.O=0;delete Game.rooms[oxygen];order.room=undefined;
    Game.time++;order.init();check.equal(batch.delivered,22);check(!isRemoteMiningPaused(oxygen));
    order.room=Game.rooms[oxygen]=room;
    Game.time++;order.init();check(isRemoteMiningPaused(oxygen));check(Overmind.shouldBuild);
    check(!prepareMiningFlag(Game.flags.skO));check(!prepareMiningFlag(Game.flags.ox));
    check(!isRemoteMiningPaused(second));
    check.deepEqual(miningOutpostsByColony(new GameCache().outpostFlags),{});
    mine.spawns=[objects[mining]];
    const soldier={memory:{O:"skO>sourceReaper"},pos:p,goTo:t=>moves.push(t)};
    DefaultOverlord.prototype.run.call({colony:mine,idleZerg:[soldier]});
    check.equal(moves.pop(),mine.spawns[0]);
    DefaultOverlord.prototype.run.call({colony:mine,idleZerg:[miner]});
    check.equal(moves.pop(),mine.spawns[0]);
    advanceMineralRotation();check(isRemoteMiningPaused(oxygen));
    Game.time=batch.regeneratesAt;
    mine.room.storage={store:{O:3000}};mine.room.terminal={store:{O:2000}};
    advanceMineralRotation();check(isRemoteMiningPaused(keanium));
    check(!isRemoteMiningPaused(oxygen));check(prepareMiningFlag(Game.flags.skO));check(prepareMiningFlag(Game.flags.ox));
  `);
});

test("the oxygen team mines only under cover and turns short-lived or loaded carriers around", () => {
  scenario(`
    const p=pos(oxygen,42,5), box={pos:pos(oxygen,41,6),store:{O:500,getFreeCapacity:()=>1500}};
    const patrols=[{memory:{C:mining,O:"skO>sourceReaper"},getActiveBodyparts:()=>20}];
    const room=Game.rooms[oxygen]={name:oxygen,memory:Memory.rooms[oxygen]={},
      find:t=>t===FIND_MY_CREEPS?patrols:[]};
    p.createFlag("skO",COLOR_PURPLE,COLOR_YELLOW);
    const moves=[], actions=[],requests=[];
    mine.terminal={pos:pos(mining),store:{getFreeCapacity:()=>1000}};
    mine.spawns=[objects[mining]];
    const truck={memory:{},pos:pos(oxygen,40,7),store:{O:800,getFreeCapacity(){return 1600-this.O}},
      withdraw:t=>actions.push(t),goTo:t=>moves.push(t),safelyInRoom:()=>false,goToRoom:r=>moves.push(r)};
    const miner={...truck,memory:{},pos:box.pos,store:{O:0},getActiveBodyparts:()=>32,harvest:t=>actions.push(t)};
    const order=Object.assign(Object.create(RotatingMineralOverlord.prototype),{
      colony:mine,pos:p,room,container:box,extractor:{cooldown:0},mineral:{mineralType:"O",mineralAmount:15000},
      drones:[miner],carriers:[truck],wishlist:(n,s)=>requests.push(s.role),
    });
    order.init();order.run();
    check.deepEqual(actions,[order.mineral,box]);actions.length=0;
    miner.ticksToLive=1;
    Game.time++;order.init();order.run();check.deepEqual(actions,[box]);actions.length=0;
    miner.ticksToLive=1000;
    box.store.getFreeCapacity=()=>30;
    Game.time++;order.init();order.run();check.deepEqual(actions,[box]);actions.length=0;
    box.store.getFreeCapacity=()=>1500;
    order.extractor.cooldown=2;truck.store.O=1600;
    Game.time++;order.init();order.run();check.equal(moves.pop(),mine.terminal);check(!actions.length);
    truck.store.O=800;truck.ticksToLive=115;
    Game.time++;order.init();order.run();check.equal(moves.pop(),mine.terminal);
    patrols.length=0;requests.length=0;
    Game.time++;order.init();order.run();check(!requests.length);
    check.deepEqual(moves,[mining,mine.terminal]);check(!actions.length);
    miner.store.O=32;
    miner.transfer=(target,resource)=>actions.push([target,resource]);
    moves.length=0;
    Game.time++;order.init();order.run();
    check.deepEqual(actions,[[box,"O"]]);check.deepEqual(moves,[mining,mine.terminal]);
    check.equal(room.memory.mineralBatch.remaining,15000);
  `);
});

test("K waits for regeneration and the O patrol, then gets its own mineral-only slot and lair", () => {
  scenario(`
    const ready = 85027998;
    Game.time = ready-1;
    const o = {remaining:0, inTransit:0, awaitingPickup:0, delivered:15000,
      completedAt:ready-5000, regeneratesAt:ready+43000};
    Memory.rooms[oxygen] = {oxygen:o};
    check(isRemoteMiningPaused(keanium));
    advanceMineralRotation();
    check.equal(Memory.rooms[oxygen].mineralBatch,o);
    check(!Memory.rooms[oxygen].oxygen);
    check(isRemoteMiningPaused(keanium)); check(isRemoteMiningPaused(oxygen));
    pos(oxygen,42,5).createFlag("skO",COLOR_PURPLE,COLOR_YELLOW);
    const returning=Game.creeps.guard={name:"guard",pos:pos(neighbor),
      memory:{O:"skO>sourceReaper",C:neighbor,role:Roles.melee}};
    Overmind.registerColonies=()=>{};
    mine.spawnMoarOverlords=()=>{};
    Game.time++;Overmind.build();
    check.equal(returning.memory.C,mining);
    check(isRemoteMiningPaused(keanium));
    returning.pos=pos(mining);
    Game.time++;advanceMineralRotation();
    const k=Memory.rooms[keanium].mineralBatch;
    check.equal(k.stopAt, o.regeneratesAt-5000);
    Game.time+=20;advanceMineralRotation();check.equal(Memory.rooms[keanium].mineralBatch,k);
    check(isRemoteMiningPaused(oxygen));check(!isRemoteMiningPaused(keanium));
    const p=pos(keanium,17,34);
    Overmind.overseer.placeKeeperOutpost();
    const marker=Object.values(Game.flags).find(f=>f.memory.setPos?.roomName===keanium);
    check.deepEqual(marker.memory.setPos,p); check.equal(marker.memory.C,mining);
    check(keeperSiteUnlocked(p,true)); check(!keeperSiteUnlocked(p));
    check(!keeperSiteUnlocked(pos(keanium,10,14)));check(!keeperSiteUnlocked(pos(keanium,10,14),true));
    check(!keeperSiteUnlocked(pos(second,45,39),true));
    check(keeperSiteUnlocked(pos(second,40,7)));
    const patrol={memory:{C:mining,O:marker.name+">sourceReaper"},getActiveBodyparts:()=>20};
    const room=Game.rooms[keanium]={name:keanium,memory:Memory.rooms[keanium],
      find:t=>t===FIND_MY_CREEPS?[patrol]:t===FIND_STRUCTURES?[objects.far,objects.near,objects.extractor,objects.box]:[]};
    objects.near={id:"near",pos:pos(keanium,18,32),structureType:STRUCTURE_KEEPER_LAIR,ticksToSpawn:150,room};
    objects.far={id:"far",pos:pos(keanium,43,12),structureType:STRUCTURE_KEEPER_LAIR,ticksToSpawn:20,room};
    objects.extractor={id:"extractor",pos:p,structureType:STRUCTURE_EXTRACTOR,room,look:LOOK_STRUCTURES};
    objects.k={id:"k",pos:p,mineralType:"K",mineralAmount:70000,room,look:LOOK_MINERALS};
    objects.box={id:"box",pos:pos(keanium,16,34),structureType:STRUCTURE_CONTAINER,room,store:{K:0}};
    mine.roomNames.push(keanium);mine.extractors=[objects.extractor];mine.sources=[{pos:pos(keanium,10,14)}];
    marker.pos=p;marker.room=room;delete marker.memory.setPos;
    Pathing.findPathToRoom=()=>({path:Array(222),incomplete:false});
    Overmind.overseer.placeHarvestingDirectives(mine);
    Overmind.registerDirectives(true);
    const reaper=Overmind.directives[marker.name].overlords.sourceReaper;
    check.deepEqual(reaper.spawnGroup.colonyNames,[mining]);check.equal(reaper.targetLair,objects.near);
    const order=Object.values(Overmind.directives).find(d=>d.directiveName==="extract").overlords.extract;
    check.equal(order.colony,mine);
    order.init();
    check.equal(k.remaining,70000);
    check.deepEqual(queue.map(q=>q.request.setup.role),[Roles.drone,Roles.transport]);
    check.equal(Object.keys(mine.miningSites).length,0);
  `);
});

test("K stops exactly 5000 ticks early and delivers the last partial miner load before recalling", () => {
  scenario(`
    Game.time=85100000;
    const o=Memory.rooms[oxygen]={mineralBatch:{completedAt:Game.time-100,regeneratesAt:Game.time+49000}};
    advanceMineralRotation();
    Game.time=o.mineralBatch.regeneratesAt-5001;
    const p=pos(keanium,17,34), box={pos:pos(keanium,16,34),store:{K:0,getFreeCapacity:()=>2000}};
    const patrol={memory:{C:mining,O:"skK>sourceReaper"},pos:p,getActiveBodyparts:()=>20};
    const room=Game.rooms[keanium]={name:keanium,memory:Memory.rooms[keanium],find:t=>t===FIND_MY_CREEPS?[patrol]:[]};
    p.createFlag("skK",COLOR_PURPLE,COLOR_YELLOW);
    p.createFlag("extractK",COLOR_YELLOW,COLOR_CYAN);
    const k=room.memory.mineralBatch, actions=[],requests=[];
    mine.terminal={pos:pos(mining),store:{getFreeCapacity:()=>1000}};
    mine.spawns=[objects[mining]];
    const truck={memory:{},pos:pos(keanium,15,34),store:{K:40,getFreeCapacity:()=>1560},
      withdraw:(t,r)=>actions.push(["withdraw",r]),transfer:(t,r)=>{actions.push([t,r]);return OK},
      goTo:t=>actions.push(t),goToRoom:r=>actions.push(r),safelyInRoom:()=>false};
    const miner={...truck,memory:{},pos:box.pos,store:{K:0},getActiveBodyparts:()=>32,harvest:t=>actions.push("harvest")};
    const order=Object.assign(Object.create(RotatingMineralOverlord.prototype),{
      colony:mine,pos:p,room,container:box,extractor:{cooldown:0},mineral:{mineralType:"K",mineralAmount:9000},
      drones:[miner],carriers:[truck],wishlist:(n,s)=>requests.push(s.role)
    });
    const tick=()=>{requests.length=actions.length=0;order.init();order.run()};
    tick();check.deepEqual(actions,["harvest"]);
    Game.time++;order.mineral.mineralAmount-=32;miner.store.K=32;
    tick();check.deepEqual(actions,[[box,"K"]]);check(!requests.length);
    Game.time++;miner.store.K=0;box.store.K=32;
    tick();check.deepEqual(requests,[Roles.transport]);check.deepEqual(actions,[mine.spawns[0],["withdraw","K"]]);
    Game.time++;box.store.K=0;truck.store.K=72;order.drones=[];
    tick();check.deepEqual(actions,[mine.terminal]);check(!requests.length);
    check(!isRemoteMiningPaused(keanium));check(isRemoteMiningPaused(oxygen));
    Game.time++;truck.pos=pos(mining);tick();check.equal(k.delivered,0);
    check.deepEqual(actions,[[mine.terminal,"K"]]);
    Game.time++;truck.store.K=0;order.init();
    check.equal(k.delivered,72);check.equal(k.remaining,8968);check.equal(k.completedAt,Game.time);
    check(isRemoteMiningPaused(keanium));check(!prepareMiningFlag(Game.flags.skK));
    check(!prepareMiningFlag(Game.flags.extractK));check(isRemoteMiningPaused(oxygen));
    Game.time=o.mineralBatch.regeneratesAt;
    Game.creeps.guard=patrol;advanceMineralRotation();check(isRemoteMiningPaused(oxygen));
    patrol.pos=pos(mining);advanceMineralRotation();check(!isRemoteMiningPaused(oxygen));
    check(isRemoteMiningPaused(keanium));
    Game.time+=4000;
    o.mineralBatch={completedAt:Game.time,regeneratesAt:Game.time+49500};
    advanceMineralRotation();
    check(!isRemoteMiningPaused(keanium));check.equal(room.memory.mineralBatch.stopAt,Game.time+44500);
  `);
});

test("a depleted K deposit waits out its own cooldown and a missed slot cannot block O", () => {
  scenario(`
    Game.time=85100000;
    const o=Memory.rooms[oxygen]={mineralBatch:{completedAt:Game.time-10,regeneratesAt:Game.time+48000}};
    const k=Memory.rooms[keanium]={mineralBatch:{completedAt:Game.time-5000,regeneratesAt:Game.time+12000}};
    advanceMineralRotation();check(isRemoteMiningPaused(keanium));
    Game.time+=12000;advanceMineralRotation();check(!isRemoteMiningPaused(keanium));
    Game.time=k.mineralBatch.stopAt;advanceMineralRotation();
    check(isRemoteMiningPaused(keanium));check(isRemoteMiningPaused(oxygen));
    Game.time=o.mineralBatch.regeneratesAt;advanceMineralRotation();
    check(!isRemoteMiningPaused(oxygen));check(isRemoteMiningPaused(keanium));
    o.mineralBatch={completedAt:Game.time,regeneratesAt:Game.time+49000};
    k.mineralBatch={completedAt:Game.time+100,regeneratesAt:Game.time+200};
    Game.time+=201;advanceMineralRotation();check(isRemoteMiningPaused(keanium));
    Game.shard.name="shard2";check(!isRemoteMiningPaused(keanium));
    check(!isRemoteMiningPaused(oxygen));check(!mineralOutpost(keanium));
  `);
});

test("K uses only the patrolled corridor between E37N46 and the mineral in both directions", () => {
  scenario(`
    PathFinder.search=(from,to,opts)=>{
      if(from.roomName===keanium || to.pos.roomName===keanium){
        if(Game.shard.name==="shard3"){
          check.equal(opts.roomCallback("E36N44"),false);
          check.equal(opts.roomCallback("E37N45"),false);
        }
      }
      return {path:[],incomplete:false};
    };
    const route=(a,b)=>Pathing.findPath(pos(a),pos(b)).route.map(s=>s.room);
    check.deepEqual(route(mining,keanium),[sk,second,"E35N45",keanium]);
    check.deepEqual(route(keanium,mining),["E35N45",second,sk,mining]);
    check.deepEqual(route(second,keanium),["E35N45",keanium]);
    check.deepEqual(route(mining,"E35N45"),[sk,second,"E35N45"]);
    check.deepEqual(route("E35N45",mining),[second,sk,mining]);
    check(!Pathing.findPath(pos(mining),pos(oxygen)).route);
    Game.shard.name="shard2";
    check(!Pathing.findPath(pos(mining),pos(keanium)).route);
  `);
});

test("only lagging K freight reserves a full KH set, using stock and a bounded lab wait", () => {
  scenario(`
    Game.time=85100000;
    const k={remaining:70000,awaitingPickup:0,delivered:0,stopAt:Game.time+44000};
    Memory.rooms[keanium]={mineralBatch:k};
    const sends=[],moves=[],boosts=[];
    mine.storage.store={KH:0};
    mine.terminal={store:{KH:402,getFreeCapacity:()=>20000}};
    const donorRoom=home(neighbor,8).room;
    const donor=donorRoom.terminal={room:donorRoom,store:{KH:500},cooldown:0,
      send:(r,n,to)=>{sends.push([r,n,to]);return OK}};
    mine.evolutionChamber={boostLabFor:()=>undefined,requestBoosts:b=>boosts.push(b)};
    const truck={room:mine.room,pos:pos(mining),memory:{},spawning:true,store:{K:0,getFreeCapacity:()=>1600},
      bodypartCounts:{carry:32},get needsBoosts(){return !!this.memory.needBoosts?.length},
      getNeededBoosts:()=>({KH:960}),run:()=>moves.push("boost"),goTo:t=>moves.push(t)};
    const box={pos:pos(keanium,16,34)};
    const order=Object.assign(Object.create(RotatingMineralOverlord.prototype),{
      colony:mine,pos:pos(keanium,17,34),carriers:[truck],drones:[],container:box,pickups:[],_zerg:{transport:[truck]}
    });
    order.preInit();check(!sends.length);check(!truck.memory.needBoosts);
    k.stopAt=Game.time+23000;order.preInit();check(!sends.length);check(!truck.memory.needBoosts);
    donor.store.KH=3000;order.preInit();order.preInit();
    check.deepEqual(sends,[["KH",558,mining]]);
    check(!truck.memory.needBoosts);check(!boosts.length);
    Game.time++;mine.terminal.store.KH=960;order.preInit();
    check.deepEqual(truck.memory.needBoosts,["KH"]);check.deepEqual(boosts,[{KH:960}]);
    truck.spawning=false;truck.ticksToLive=1500;
    order.haul(truck,true);check.deepEqual(moves,["boost"]);
    truck.ticksToLive=1465;order.haul(truck,true);
    check(!truck.memory.needBoosts.length);check.deepEqual(moves,["boost",box]);
    order.preInit();check(!truck.memory.needBoosts.length);
    truck.spawning=true;truck.memory={};k.remaining=1300;k.stopAt=Game.time+900;
    order.preInit();check(!truck.memory.needBoosts);
    k.remaining=70000;k.stopAt=Game.time;order.preInit();check(!truck.memory.needBoosts);
    k.remaining=16000;k.stopAt=Game.time+7000;k.delivered=8000;k.haulStartedAt=Game.time-4200;
    order.preInit();check.deepEqual(truck.memory.needBoosts,["KH"]);
    truck.memory={};
    order.pos=pos(oxygen,42,5);order.preInit();check(!truck.memory.needBoosts);
  `);
});

test("temporary defense ignores keepers but waits for other hostiles to clear before recalling only its squad", () => {
  scenario(`
    const hostile=(name,part)=>({name,owner:{username:name},body:[{type:part,hits:100}],
      getActiveBodyparts:type=>+(part===type)});
    const keeper=hostile("Source Keeper",ATTACK);
    const enemies=[keeper,hostile("enemy",RANGED_ATTACK),hostile("Invader",HEAL)];
    const room=Game.rooms[keanium]={name:keanium,find:type=>type===FIND_HOSTILE_CREEPS?enemies:[]};
    const squad=[{memory:{O:"escort>outpostDefense",_go:{path:"obsolete"}},pos:pos(keanium)}];
    const directive=Object.assign(Object.create(DirectiveOutpostDefense.prototype),{
      room,colony:mine,memory:{},overlords:{},remove(){this.removed=true;return OK}
    });
    const order=directive.overlords.outpostDefense=Object.assign(Object.create(OutpostDefenseOverlord.prototype),{
      room,directive,colony:mine,getAllCombatZerg:()=>squad
    });
    const power=order.getEnemyPotentials();
    check.equal(power.ranged,1);check.equal(power.heal,1);check.equal(power.attack,0);
    check.equal(getRoomHostiles(room).length,3);
    directive.run();
    enemies.splice(1);
    Game.time+=100;
    directive.run();
    check(!directive.removed);
    check.equal(order.getEnemyPotentials().attack,0);
    Game.time++;
    directive.run();
    check(directive.removed);
    check.equal(squad[0].memory.colonyRetreatRoom,mining);
    check.equal(squad[0].memory._go,undefined);
    const returned=[];
    mine.spawns=[objects[mining]];
    squad[0].goTo=t=>returned.push(t);
    DefaultOverlord.prototype.run.call({colony:mine,idleZerg:squad});
    check.deepEqual(returned,mine.spawns);
    mine.spawns[0].recycleCreep=()=>returned.push("recycled");
    squad[0].pos=pos(mining,25,24);
    DefaultOverlord.prototype.run.call({colony:mine,idleZerg:squad});
    check.equal(returned[1],"recycled");
  `);
});

test("mineral container placement skips foreign sites, retries invalid targets and stops at the site limit", () => {
  scenario(`
    const p=pos(keanium,17,34),preferred=pos(keanium,16,33),alternate=pos(keanium,16,34);
    const sites=[{my:false,structureType:STRUCTURE_CONTAINER,pos:preferred}];
    const room=Game.rooms[keanium]={name:keanium,find:type=>type===FIND_CONSTRUCTION_SITES?sites:[]};
    Game.map.getRoomTerrain=()=>({get:(x,y)=>x===16&&(y===33||y===34)?0:TERRAIN_MASK_WALL});
    Pathing.findShortestPath=()=>({path:[preferred]});
    const attempts=[];
    let result=OK;
    RoomPosition.prototype.createConstructionSite=function(type){
      check.equal(type,STRUCTURE_CONTAINER);
      attempts.push([this.x,this.y]);
      return this.isEqualTo(preferred)?result:OK;
    };
    const order=Object.assign(Object.create(RotatingMineralOverlord.prototype),{
      colony:mine,pos:p,room,mineral:{mineralAmount:70000},ref:"extractK>mineral"
    });
    order.buildOutputIfNeeded();
    check.deepEqual(attempts,[[16,34]]);
    Game.time++;
    sites.push({my:true,structureType:STRUCTURE_CONTAINER,pos:alternate});
    order.buildOutputIfNeeded();
    check.equal(attempts.length,1);
    Game.time++;
    sites.length=attempts.length=0;
    result=ERR_INVALID_TARGET;
    order.buildOutputIfNeeded();
    check.deepEqual(attempts,[[16,33],[16,34]]);
    Game.time++;
    attempts.length=0;
    result=ERR_FULL;
    order.buildOutputIfNeeded();
    check.deepEqual(attempts,[[16,33]]);
    Game.time++;
    attempts.length=0;
    sites.push(...[preferred,alternate].map(pos=>({pos,my:false,structureType:STRUCTURE_ROAD})));
    order.buildOutputIfNeeded();
    check.equal(attempts.length,0);
  `);
});

test("the K team starts without a container, hands off ore and builds and repairs between harvests", () => {
  scenario(`
    Game.time=85100000;
    Memory.rooms[oxygen]={mineralBatch:{completedAt:Game.time-10,regeneratesAt:Game.time+48000}};
    advanceMineralRotation();
    const p=pos(keanium,17,34),site={pos:pos(keanium,16,34),structureType:STRUCTURE_CONTAINER,progress:0,progressTotal:5000};
    const patrols=[{memory:{C:mining,O:"skK>sourceReaper"},getActiveBodyparts:()=>20}];
    const room=Game.rooms[keanium]={name:keanium,memory:Memory.rooms[keanium],
      find:t=>t===FIND_MY_CREEPS?patrols:t===FIND_MY_CONSTRUCTION_SITES?[site]:[]};
    p.createFlag("skK",COLOR_PURPLE,COLOR_YELLOW);
    const actions=[],requests=[],priorities=[];
    const stock=capacity=>({K:0,energy:0,getFreeCapacity(){return capacity-this.K-this.energy}});
    const truck={memory:{},pos:pos(mining,24,25),store:stock(1600),goTo:t=>actions.push(["go",t]),
      withdraw:(t,r,n)=>actions.push(["load",r,n]),transfer:(t,r)=>actions.push(["supply",r]),
      safelyInRoom:()=>false,goToRoom:n=>actions.push(["retreat",n])};
    const miner={...truck,pos:pos(mining),store:stock(100),getActiveBodyparts:()=>32,
      drop:r=>actions.push(["drop",r]),harvest:t=>actions.push(["harvest",t]),build:t=>actions.push(["build",t]),repair:t=>actions.push(["repair",t]),
      transfer:(t,r)=>actions.push(["give",t,r]),pickup:t=>actions.push(["pickup",t])};
    mine.storage.store={energy:45000};mine.spawns=[mine.storage];
    const order=Object.assign(Object.create(RotatingMineralOverlord.prototype),{
      colony:mine,pos:p,room,extractor:{cooldown:0},mineral:{pos:p,mineralType:"K",mineralAmount:70000},
      drones:[],carriers:[],wishlist:(n,s,options)=>{requests.push(s.role);priorities.push(options.priority)}
    });
    const tick=()=>{Game.time++;priorities.length=requests.length=actions.length=0;order.init();order.run()};
    tick();check.deepEqual(requests,[Roles.drone,Roles.transport]);
    check.deepEqual(priorities,[OverlordPriority.remoteSKRoom.firstMineral,OverlordPriority.remoteSKRoom.firstMineral]);
    check(priorities[1]<OverlordPriority.ownedRoom.transport);
    check(priorities[1]>OverlordPriority.ownedRoom.recoveryOutpostMine);
    order.drones=[miner];order.carriers=[truck];tick();
    check(priorities[1]>OverlordPriority.ownedRoom.transport);
    check.equal(actions[0][0],"go");check.deepEqual(actions[1],["load","energy",800]);
    miner.pos=site.pos;truck.pos=pos(keanium,15,34);truck.store.energy=800;
    tick();check.equal(actions[0][0],"harvest");
    miner.store.K=96;order.carriers=[];
    tick();check.deepEqual(actions,[["drop","K"]]);
    order.carriers=[truck];miner.store.K=32;order.extractor.cooldown=5;
    tick();check.deepEqual(actions[0],["give",truck,"K"]);check.deepEqual(actions[1],["supply","energy"]);
    miner.store.K=0;miner.store.energy=68;
    tick();check.equal(actions[0][0],"build");
    const box=order.container={pos:site.pos,hits:200000,hitsMax:250000,store:stock(2000)};
    truck.store.energy=0;miner.store.energy=32;
    order.carriers=[];
    tick();check.deepEqual(actions[0],["repair",box]);
    check(priorities[1]>OverlordPriority.ownedRoom.transport);
    order.carriers=[truck];
    miner.store.energy=0;order.extractor.cooldown=0;
    tick();check.equal(actions[0][0],"harvest");
    miner.store.K=32;
    tick();check.deepEqual(actions[0],["give",box,"K"]);
    miner.store.K=0;patrols.length=0;order.container=undefined;
    tick();check.equal(requests.length,0);check.deepEqual(actions,[["retreat",mining],["retreat",mining]]);
  `);
});

test("the outbound K crew stages outside danger and resumes without recalling empty units across the corridor", () => {
  scenario(`
    Game.time=85100000;
    Memory.rooms[oxygen]={mineralBatch:{completedAt:Game.time-10,regeneratesAt:Game.time+48000}};
    advanceMineralRotation();
    const p=pos(keanium,17,34),stage="E35N45",moves=[],requests=[];
    const patrols=[],site={pos:pos(keanium,16,34),structureType:STRUCTURE_CONTAINER,progress:386,progressTotal:5000};
    const room=Game.rooms[keanium]={name:keanium,memory:Memory.rooms[keanium],
      find:t=>t===FIND_MY_CREEPS?patrols:t===FIND_MY_CONSTRUCTION_SITES?[site]:[]};
    p.createFlag("skK",COLOR_PURPLE,COLOR_YELLOW);
    const unit=(name,roomName)=>({memory:{},pos:pos(roomName),store:{K:0,energy:0,getFreeCapacity:()=>100},
      safelyInRoom(r){return this.pos.roomName===r && this.pos.x>0},
      goToRoom:r=>moves.push([name,r]),goTo:o=>moves.push([name,(o.pos??o).roomName]),
      withdraw:()=>moves.push([name,"energy"])});
    const miner=unit("miner",sk),truck=unit("truck",mining);
    mine.storage.store={energy:45000};mine.spawns=[mine.storage];
    const order=Object.assign(Object.create(RotatingMineralOverlord.prototype),{
      colony:mine,pos:p,room,extractor:{cooldown:0},mineral:{pos:p,mineralType:"K",mineralAmount:70000},
      drones:[miner],carriers:[truck],wishlist:(n,s)=>requests.push(s.role)
    });
    const tick=()=>{Game.time++;moves.length=requests.length=0;order.init();order.run()};
    tick();check.deepEqual(moves,[["miner",stage],["truck","energy"]]);check(!requests.length);
    order.room=undefined;
    tick();check.deepEqual(moves,[["miner",stage],["truck","energy"]]);
    truck.store.energy=50;
    tick();check.deepEqual(moves,[["miner",stage],["truck",stage]]);
    miner.pos=pos(stage);truck.pos=pos(stage,0,24);
    tick();check.deepEqual(moves,[["truck",stage]]);
    truck.pos=pos(stage);
    tick();check(!moves.length);
    order.room=room;
    patrols.push({memory:{C:mining,O:"skK>sourceReaper"},getActiveBodyparts:()=>20});
    tick();check.deepEqual(moves,[["miner",keanium],["truck",keanium]]);
    patrols.length=0;truck.store.K=20;mine.terminal={pos:pos(mining),store:{getFreeCapacity:()=>2000}};
    tick();check.deepEqual(moves,[["truck",mining]]);
    truck.store.K=0;truck.ticksToLive=100;
    tick();check.deepEqual(moves,[["truck",mining]]);
    truck.ticksToLive=1200;
    Game.rooms[stage]={name:stage,find:t=>t===FIND_HOSTILE_CREEPS?[{
      owner:{username:"enemy"},body:[{type:ATTACK,hits:100}],getActiveBodyparts:t=>+(t===ATTACK)
    }]:[]};
    tick();check.deepEqual(moves,[["miner",mining],["truck",mining]]);
    delete Game.rooms[stage];
    Game.time=room.memory.mineralBatch.stopAt;
    tick();check.deepEqual(moves,[["miner",mining],["truck",mining]]);
  `);
});

test("a local K patrol lets the crew work beside a contested container outside melee range", () => {
  scenario(`
    Game.time=85100000;
    Memory.rooms[oxygen]={mineralBatch:{completedAt:Game.time-10,regeneratesAt:Game.time+48000}};
    advanceMineralRotation();
    const p=pos(keanium,17,34),box={pos:pos(keanium,16,33),hits:240000,hitsMax:250000,
      store:{K:0,energy:800,getFreeCapacity:()=>1200}};
    const patrol={pos:pos(keanium,19,31),memory:{C:mining,O:"skK>sourceReaper"},getActiveBodyparts:()=>20};
    const hostile={pos:pos(keanium,17,32),owner:{username:"enemy"},body:[{type:ATTACK,hits:100}],
      getActiveBodyparts(t){return +(this.body[0].type===t)}};
    const enemies=[hostile],moves=[];
    const room=Game.rooms[keanium]={name:keanium,memory:Memory.rooms[keanium],
      find:t=>t===FIND_MY_CREEPS?[patrol]:t===FIND_HOSTILE_CREEPS?enemies:[]};
    p.createFlag("skK",COLOR_PURPLE,COLOR_YELLOW);
    Game.map.getRoomTerrain=()=>({get:(x,y)=>x===15||x===16&&y<=34?0:TERRAIN_MASK_WALL});
    const unit=()=>({memory:{},pos:pos("E35N45"),store:{energy:0,K:0,getFreeCapacity:()=>100},
      goTo(o,opts){moves.push((o.pos??o));check.equal(opts.range,0);
        check(opts.pathOpts.obstacles.some(tile=>tile.isEqualTo(box.pos)))},
      safelyInRoom(r){return this.pos.roomName===r},goToRoom:r=>moves.push(r),
      harvest:()=>moves.push("harvest"),transfer:(o,r)=>moves.push(r),repair:()=>moves.push("repair"),
      getActiveBodyparts:()=>32,withdraw:(o,r)=>moves.push("take "+r)});
    mine.spawns=[mine.storage];
    const miner=unit(),truck=unit();
    const order=Object.assign(Object.create(RotatingMineralOverlord.prototype),{
      colony:mine,pos:p,room,container:box,extractor:{cooldown:0},mineral:{pos:p,mineralType:"K",mineralAmount:70000},
      drones:[miner],carriers:[truck],wishlist:()=>{}
    });
    const tick=()=>{Game.time++;moves.length=0;order.init();order.run()};
    tick();check(!canWorkKeeperSite(p));check.equal(moves.length,2);
    check.deepEqual(moves[0],pos(keanium,16,34));
    check(moves[1].isNearTo(box)&&!moves[1].isNearTo(hostile)&&!moves[1].isEqualTo(moves[0]));
    [miner.pos,truck.pos]=moves;
    tick();check.deepEqual(moves,["harvest"]);
    order.extractor.cooldown=5;miner.store.K=32;
    tick();check.deepEqual(moves,["K"]);
    miner.store.K=0;box.store.K=32;
    tick();check.deepEqual(moves,["take energy","take K"]);
    miner.store.energy=100;box.store.K=0;
    tick();check.deepEqual(moves,["repair"]);
    hostile.body[0].type=RANGED_ATTACK;
    tick();check.deepEqual(moves,[mining,mining]);
    hostile.body[0].type=ATTACK;hostile.pos=pos(keanium,17,33);
    tick();check.deepEqual(moves,[mining,mining]);
    hostile.pos=pos(keanium,17,32);patrol.pos=pos(keanium,1,1);
    tick();check.deepEqual(moves,[mining,mining]);
    patrol.pos=pos(keanium,19,31);enemies.push({...hostile,owner:{username:"Source Keeper"}});
    tick();check.deepEqual(moves,[mining,mining]);
  `);
});

test("a covered miner dodges a spawning lair locally and resumes mining with a wound", () => {
  scenario(`
    const p=pos(sk,33,7), spot=pos(sk,32,8), actions=[];
    const hostiles=[], crew=[];
    const room=Game.rooms[sk]={name:sk,memory:{},find:t=>t===FIND_MY_CREEPS?crew:
      t===FIND_HOSTILE_CREEPS?hostiles:t===FIND_STRUCTURES?[lair]:[]};
    const lair=objects.lair={id:"lair",structureType:STRUCTURE_KEEPER_LAIR,pos:pos(sk,32,5),ticksToSpawn:8,room};
    pos(sk).createFlag("patrol",COLOR_PURPLE,COLOR_YELLOW);
    p.createFlag("mine",COLOR_YELLOW,COLOR_YELLOW);
    const patrol={pos:pos(sk,32,6),memory:{C:mining,O:"patrol>sourceReaper"},hits:5000,hitsMax:5000,
      getActiveBodyparts:()=>5};
    const miner={pos:spot,room,hits:2000,hitsMax:2000,store:{energy:0},
      memory:{C:mining,O:"mine>mine",role:Roles.drone,_go:{path:"old"}},
      safelyInRoom:()=>false,goToRoom:n=>actions.push(n),move:d=>actions.push(d),
      goTo:(o,opts)=>actions.push([o,opts.range]),avoidDanger(){actions.push("generic");return true},
      harvest(){actions.push("harvest");return OK},getActiveBodyparts:()=>5};
    crew.push(patrol,miner);
    const site=Object.assign(Object.create(MiningOverlord.prototype),{pos:p,room,mode:"SK",memory:{},colony:mine,
      miners:[miner],harvestPos:spot,source:{pos:p,energy:3000},container:{hits:1,hitsMax:1},
      addRemoveContainer(){},suicideOldMiners(){}});
    const tick=()=>{Game.time++;actions.length=0;site.run();return actions};
    spot.getDirectionTo=()=>BOTTOM;
    Pathing.findFleePath=(start,targets,opts)=>{
      check.equal(start,spot);check(targets.includes(lair));check(opts.blockExits);check(opts.blockCreeps);
      return {path:[pos(sk,32,9)]}
    };
    check.deepEqual(tick(),[BOTTOM]);
    check(!miner.memory._go);
    miner.pos=pos(sk,32,12);
    check.deepEqual(tick(),[]);
    lair.ticksToSpawn=undefined;
    hostiles.push({owner:{username:"Source Keeper"},pos:lair.pos,body:[{type:ATTACK,hits:100}]});
    check.deepEqual(tick(),[]);
    hostiles.length=0;lair.ticksToSpawn=299;
    patrol.hits=2400;
    miner.hits=1750;miner.memory.avoidDanger={timer:7,fallback:mining};
    check.deepEqual(tick(),[[spot,0]]);
    miner.pos=spot;
    check.deepEqual(tick(),["harvest"]);
    check(!miner.memory.avoidDanger);
    patrol.hits=5000;patrol.pos=pos(sk,32,4);
    check.deepEqual(tick(),[[patrol,1]]);
    miner.hits=2000;
    check.deepEqual(tick(),["harvest"]);
    miner.hits=940;
    check.deepEqual(tick(),["generic"]);
    lair.ticksToSpawn=8;
    check.deepEqual(tick(),[mining]);
    lair.ticksToSpawn=220;
    miner.hits=1750;
    patrol.getActiveBodyparts=part=>part===HEAL?0:5;
    check.deepEqual(tick(),["generic"]);
    patrol.getActiveBodyparts=()=>5;
    hostiles.push({owner:{username:"Invader"},pos:pos(sk,40,40),body:[{type:ATTACK,hits:100}]});
    check.deepEqual(tick(),[mining]);
    hostiles[0].owner.username="enemy";
    check.deepEqual(tick(),[mining]);
    hostiles.length=0;
    crew.shift();
    check.deepEqual(tick(),[mining]);
  `);
});

test("local healing uses spare patrol actions without changing combat, self-healing or the next lair", () => {
  scenario(`
    const enemies=[],crew=[],actions=[];
    const room=Game.rooms[sk]={name:sk,find:t=>t===FIND_MY_CREEPS?crew:t===FIND_HOSTILE_CREEPS?enemies:[]};
    const lair={pos:pos(sk,10,10),ticksToSpawn:75};
    pos(sk,12,10).createFlag("mine",COLOR_YELLOW,COLOR_YELLOW);
    pos(second,5,11).createFlag("other",COLOR_YELLOW,COLOR_YELLOW);
    const unit=(ref,x)=>({memory:{C:mining,O:ref,role:Roles.drone},pos:pos(sk,x,11),hits:1600,hitsMax:2000});
    const worker=unit("mine>mine",11);
    crew.push(unit("other>mine",11),{...unit("mine>mineral",11),memory:{C:mining,O:"mine>mineral",role:Roles.transport}},worker);
    const reaper={room,pos:pos(sk,10,11),hits:5000,hitsMax:5000,
      getActiveBodyparts:()=>5,canExecute:()=>true,goTo:t=>actions.push(t),
      healSelfIfPossible(){if(this.hits<this.hitsMax)actions.push("self")},
      heal:t=>actions.push(["heal",t]),rangedHeal:t=>actions.push(["ranged",t]),
      move(){},attack:t=>actions.push(["attack",t])};
    reaper.pos.getDirectionTo=()=>RIGHT;
    const patrol=Object.assign(Object.create(SourceReaperOverlord.prototype),{pos:lair.pos,room,colony:mine,targetLair:lair});
    const tick=()=>{Game.time++;actions.length=0;patrol.handleReaper(reaper);return actions};
    check.deepEqual(tick(),[lair,["heal",worker]]);
    worker.pos=pos(sk,13,11);
    check.deepEqual(tick(),[lair,["ranged",worker]]);
    reaper.hits=4800;
    check.deepEqual(tick(),[lair,"self"]);
    reaper.hits=5000;
    const enemy={owner:{username:"Source Keeper"},pos:pos(sk,11,11),body:[{type:ATTACK,hits:100}]};
    enemies.push(enemy);
    check.deepEqual(tick(),[["attack",enemy]]);
    enemy.pos=pos(sk,13,10);
    check.deepEqual(tick(),[enemy]);
    enemies.pop();
    lair.ticksToSpawn=3;
    check.deepEqual(tick(),[lair]);
    lair.ticksToSpawn=40;
    worker.pos=pos(sk,14,11);
    check.deepEqual(tick(),[lair]);
    worker.pos=pos(sk,11,11);
    reaper.canExecute=()=>false;
    check.deepEqual(tick(),[lair]);
    reaper.canExecute=()=>true;
    Game.shard.name="shard2";
    check.deepEqual(tick(),[lair]);
  `);
});
