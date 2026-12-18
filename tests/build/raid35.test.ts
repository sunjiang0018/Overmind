import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";

function scenario(body: string) {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  context.check = assert;
  vm.runInContext(
    `(()=>{
    const name="E37N46",target="E35N43",donor="E38N46",queue=[],shots=[],moves=[];
    const pos=(x,y,r=target)=>new RoomPosition(x,y,r);
    Object.assign(RoomPosition.prototype,{
      getRangeTo(o){const p=o.pos??o;return this.roomName===p.roomName?Math.max(Math.abs(this.x-p.x),Math.abs(this.y-p.y)):Infinity;},
      inRangeTo(o,n){return this.getRangeTo(o)<=n;}, isNearTo(o){return this.inRangeTo(o,1);}, isEqualTo(o){return this.inRangeTo(o,0);}
    });
    const colony=Overmind.colonies[name]={name,ref:name,memory:{},pos:pos(23,23,name),room:{name},
      hatchery:{enqueue:r=>queue.push(r)},state:{},storage:{pos:pos(23,23,name),store:{energy:40000,getFreeCapacity:()=>900000}}};
    const d=Overmind.colonies[donor]={name:donor,hatchery:{enqueue:r=>queue.push(r)},evolutionChamber:{},
      state:{},room:{energyCapacityAvailable:5600},storage:{store:{energy:10000}},assets:{LHO2:510,KHO2:60}};
    const owner={username:"Haashi"};
    const spawn={pos:pos(18,33),structureType:STRUCTURE_SPAWN,owner,hits:5000};
    const tower={pos:pos(18,34),structureType:STRUCTURE_TOWER,owner,hits:3000,store:{energy:1000}};
    const storage={pos:pos(19,33),structureType:STRUCTURE_STORAGE,owner,store:{energy:1e6}};
    const structures=[spawn,storage,tower];
    const room={name:target,controller:{owner},storage,find:t=>t===FIND_HOSTILE_STRUCTURES||t===FIND_STRUCTURES?structures:[]};
    const creep={id:"r",pos:pos(17,32),room,store:{energy:0},hits:3800,hitsMax:3800,memory:{},heal(t){check.equal(t,this);this.healed=true;},
      rangedAttack(t){shots.push(t);},moveTo(p,opts){moves.push([p,opts]);}};
    Raid35Overlord.register(colony);
    const ref=name+">raid35";
    check(!Overmind.overlords[ref]);
    colony.memory.raid35={started:Game.time};
    Game.shard.name="shard2";Raid35Overlord.register(colony);check(!Overmind.overlords[ref]);
    Game.shard.name="shard3";Raid35Overlord.register(colony);
    const raid=Overmind.overlords[ref],m=raid.memory;
    ${body}
  })()`,
    context,
  );
}

test("local LHO2 covers peak tower damage and the combat order never fires on creeps or storage", () => {
  scenario(`
    d.assets.LHO2=509;raid.init();check(!queue.length);
    d.assets.LHO2=510;raid.init();check.equal(queue.length,1);
    const proto=Hatchery.prototype.generateProtoCreep.call({colony:d},queue.pop().setup,raid);
    check.deepEqual(proto.memory.needBoosts,["LHO2","KHO2"]);
    check.equal(proto.body.reduce((n,p)=>n+BODYPART_COST[p],0),5500);
    check(proto.body.filter(p=>p===HEAL).length*HEAL_POWER*BOOSTS.heal.LHO2.heal>=TOWER_POWER_ATTACK);
    check.equal(proto.memory.C,name);
    const ranger={creep};raid.rangers.push(ranger);
    raid.init();raid.run();check.equal(shots.length,0);
    Game.rooms[target]=room;
    raid.init();raid.run();check(creep.healed);check.equal(shots.pop(),tower);
    tower.store.energy=0;raid.init();raid.run();check.equal(shots.pop(),tower);
    structures.pop();raid.init();raid.run();check.equal(shots.pop(),spawn);check.equal(m.towerDownAt,Game.time);
    structures.shift();raid.init();raid.run();check.equal(m.phase,"haul");check.equal(m.firstStock,1e6);check(!shots.length);
    structures.push(tower);raid.init();raid.run();check.equal(shots.pop(),tower);
    room.controller.safeMode=1000;raid.init();raid.run();check.equal(m.phase,"blocked");check(!shots.length);
    delete room.controller.safeMode;room.controller.owner={username:"other"};raid.init();raid.run();
    check.equal(m.phase,"blocked");check(!shots.length);
 `);
});

test("boost lab reservations refill empty labs and each non-move boost can be selected", () => {
  scenario(`
    const lab={id:"lab",pos:pos(35,17,donor),store:{energy:2000}};
    const requests=[];
    EvolutionChamber.prototype.registerBoosterLabRequests.call({labReservations:{lab:{mineralType:"LHO2",amount:510}},
      transportRequests:{requestInput:(l,p,o)=>requests.push(o)}},[lab]);
    check.equal(requests[0].amount,510);
    const choices=[];
    d.evolutionChamber.boostLabFor=b=>{choices.push(b)};
    raid.handleBoosting({room:{name:donor},needsBoosts:true,getNeededBoosts:()=>({LHO2:510,KHO2:60})});
    check.deepEqual(choices,["LHO2","KHO2"]);
 `);
});

test("the first carrier stages outside the room and missing vision never clears a live tower", () => {
  scenario(`
    const truck={...creep,memory:{},room:{name:"E35N44"},pos:pos(12,22,"E35N44")};
    raid.rangers.push({creep});
    m.phase="march";
    raid.init();
    const order=queue.pop();
    check.equal(order.setup.role,"raid35Hauler");
    const body=order.setup.create({room:{energyCapacityAvailable:5600}}).body;
    check.equal(body.length,50);check.equal(body.filter(p=>p===CARRY).length,25);
    raid.haulers.push({creep:truck});
    Game.rooms[target]=room;
    raid.init();raid.run();check.equal(m.phase,"tower");check.equal(m.inTransit,0);
    check.equal(moves.pop()[0].y,45);
    delete Game.rooms[target];raid.init();raid.run();check.equal(m.phase,"tower");
    check.equal(moves.pop()[0].y,45);
    Game.rooms[target]=room;structures.splice(0,3,storage);
    raid.init();raid.run();check.equal(m.phase,"haul");check.equal(moves.pop()[0].y,49);
    delete Game.rooms[target];raid.init();raid.run();check.equal(m.phase,"haul");
    check.equal(m.remaining,1e6);check.equal(moves.pop()[0].y,49);
  `);
});

test("full and partial cargo return to E37N46 and only confirmed unloading is credited", () => {
  scenario(`
    const deposits=[],withdrawals=[];
    const truck={...creep,memory:{},store:{energy:0,getFreeCapacity(){return 1250-this.energy}},
      pos:pos(18,32), withdraw(o,r){withdrawals.push(o);check.equal(r,RESOURCE_ENERGY);return OK;},
      transfer(o,r){deposits.push(o);check.equal(r,RESOURCE_ENERGY);return OK;}};
    const truckZ={creep:truck}; raid.haulers.push(truckZ);
    Game.rooms[target]=room;
    const extension={owner,structureType:STRUCTURE_EXTENSION,pos:pos(17,33),store:{energy:50}};
    structures.splice(0,3,storage,extension);
    raid.init();raid.run();
    check.equal(withdrawals.pop(),extension);
    extension.store.energy=0;truck.store.energy=50;raid.init();raid.run();
    check.equal(withdrawals.pop(),storage);
    truck.store.energy=1250;storage.store.energy=0;raid.init();raid.run();
    check.equal(m.phase,"return");check.equal(m.inTransit,1250);check.equal(moves.pop()[0].y,0);
    delete Game.rooms[target];truck.room={name:"E36N45"};truck.pos=pos(12,16,"E36N45");
    raid.init();raid.run();check.equal(moves.pop()[0].y,0);
    truck.room=colony.room;truck.pos=pos(23,22,name);
    raid.init();raid.run();check.equal(deposits.pop(),colony.storage);check(!m.delivered);
    raid.init();raid.run();check(!m.delivered);
    truck.store.energy=450;raid.init();raid.run();check.equal(m.delivered,800);check(!m.trips);
    truck.pos.findClosestByRange=()=>undefined;truck.store.energy=0;raid.init();raid.run();
    check.equal(m.delivered,1250);check.equal(m.trips,1);check.equal(m.inTransit,0);
    raid.haulers.length=0;raid.init();raid.run();check.equal(m.phase,"complete");
    check.equal(m.completedAt,Game.time);
 `);
});

test("energy recovery includes drops, ruins and tombstones and excludes minerals and unrelated stores", () => {
  scenario(`
    const drop={resourceType:RESOURCE_ENERGY,amount:380};
    const tomb={ticksToDecay:20,store:{energy:100}};
    const ruin={ticksToDecay:80,store:{energy:700}};
    const other={...storage,owner:{username:"other"}};
    const s={find:t=>t===FIND_STRUCTURES?[storage,other]:t===FIND_DROPPED_RESOURCES?[drop,{resourceType:"Z",amount:42}]:
      t===FIND_TOMBSTONES?[tomb]:t===FIND_RUINS?[ruin]:[]};
    check.deepEqual(energySources(s,"Haashi"),[tomb,ruin,drop,storage]);
    const ext={structureType:STRUCTURE_EXTENSION,pos:pos(12,34)};
    check.equal(closestPickup(pos(19,33),[ext,{...ext,pos:pos(20,34)},storage]),1);
 `);
});

test("both directions constrain paths to the intended exits without trusting a Keeper patrol", () => {
  scenario(`
    const keeperRoom={name:"E36N45",find:t=>t===FIND_STRUCTURES?[{structureType:STRUCTURE_KEEPER_LAIR,pos:pos(9,12,"E36N45")}]:
      t===FIND_SOURCES?[{pos:pos(5,11,"E36N45")}]:[]};
    const unit={...creep,room:keeperRoom,pos:pos(12,18,keeperRoom.name)};
    for(const returning of [false,true]){
      travel(unit,returning);
      const [dest,opts]=moves.pop();
      check.equal(opts.maxRooms,1);
      check.deepEqual([dest.x,dest.y],returning?[22,0]:[0,20]);
      const matrix=new PathFinder.CostMatrix();opts.costCallback(keeperRoom.name,matrix);
      check.equal(matrix.get(5,16),255);check.equal(matrix.get(13,12),255);
      check.equal(matrix.get(14,12),0);check.equal(matrix.get(1,0),255);
      check.equal(matrix.get(dest.x,dest.y),2);
    }
    unit.room={name:"E36N43"};travel(unit);check(!moves.length);
 `);
});
