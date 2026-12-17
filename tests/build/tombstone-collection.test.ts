import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { test } from "vite-plus/test";
import { loadBundle } from "../helpers/screeps-runtime";
import { createStore } from "../helpers/store";

function scenario(body: string) {
  const { context } = loadBundle(path.resolve("dist/main.js"));
  Object.assign(context, { check: assert, store: createStore });
  vm.runInContext(
    `(() => {
    const home="E37N46", remote="E37N47";
    const pos=(x,room=remote)=>new RoomPosition(x,20,room);
    Object.assign(RoomPosition.prototype,{
      getRangeTo(p){return Math.max(Math.abs(this.x-p.x),Math.abs(this.y-p.y))},
      isNearTo(p){return this.roomName===p.roomName&&this.getRangeTo(p)<=1},
      lookFor(){return []}
    });
    const objects={}, tombs=[];
    Game.getObjectById=id=>objects[id]??null;
    const room=Game.rooms[remote]={name:remote,find:type=>type===FIND_TOMBSTONES?tombs:[]};
    const storage=objects.storage={id:"storage",pos:pos(24,home),store:store({energy:5000},100000)};
    const tomb=(id,x,energy)=>{
      const target=objects[id]={id,pos:pos(x),deathTime:Game.time-1,ticksToDecay:200,store:store({energy},null)};
      tombs.push(target);
      return target;
    };
    const colony={name:home,storage,memory:{},pos:storage.pos,overlords:{}};
    const network=colony.logisticsNetwork=new LogisticsNetwork(colony);
    const creep=Game.creeps.truck={id:"truck",name:"truck",body:[],memory:{role:Roles.transport,C:home,task:null},
      store:store({energy:0},1000),ticksToLive:900,room,pos:pos(10),withdraw:()=>OK,pickup:()=>OK};
    const truck=new Zerg(creep);
    const logistics=colony.overlords.logistics=Object.assign(Object.create(TransportOverlord.prototype),{
      colony,transporters:[truck]
    });
    const choose=()=>logistics.handleSmolTransporter(truck);
    const tick=energy=>{
      Game.time++;
      creep.store.energy=energy;
      truck.refresh();
      network.refresh();
    };
    const first=tomb("first",11,250);
    function collectFirst(){
      network.requestOutput(first,{resourceType:"all"});
      choose();
      check.equal(truck.task.name,"withdraw");
      check.equal(truck.run(),OK);
      check.equal(truck.memory.collectMoreEnergy,true);
      first.store.energy=0;
      tick(250);
    }
    ${body}
  })()`,
    context,
  );
}

test("a tombstone pickup continues to another tombstone and an energy pile before unloading", () => {
  scenario(`
    collectFirst();
    const next=tomb("next",9,350);
    network.requestOutput(next,{resourceType:"all"});
    network.requestOutput(objects.far={id:"far",pos:pos(10,home),store:store({energy:1900},2000)});
    choose();
    check.equal(truck.task.target,next);
    check.equal(truck.run(),OK);
    next.store.energy=0;
    tick(600);
    const drop=objects.drop={id:"drop",pos:pos(11),amount:900,resourceType:RESOURCE_ENERGY};
    network.requestOutput(drop);
    choose();
    check.equal(truck.task.name,"pickup");
    check.equal(truck.task.target,drop);
    check.equal(truck.run(),OK);
    tick(1000);
    network.requestOutput(drop);
    choose();
    check.equal(truck.task.name,"transfer");
    check.equal(truck.task.target,storage);
    check.equal(truck.memory.collectMoreEnergy,undefined);
  `);
});

test("a partial truck takes unbooked mine stock directly, even below the normal dispatch threshold", () => {
  scenario(`
    collectFirst();
    Pathing.distance=()=>8;
    const box=objects.box={id:"box",pos:pos(18),store:store({energy:310},2000)};
    const mine={container:box,homeDistance:60,stock:{stored:310,capacity:2000,dropped:0,
      sourceEnergy:3000,sourceCapacity:3000,regeneration:200,harvestRate:10}};
    network.requestOutput(box,{mine});
    check.equal(network.mineChoice(truck,mine),undefined);
    choose();
    check.equal(truck.task.name,"collectMine");
    check.equal(truck.task.target,box);
    check.equal(truck.task.parent,null);
    truck.task=null;
    logistics.transporters.push({task:{target:box,name:"collectMine",data:{},tick:Game.time},
      pos:pos(17),store:store({},1000),ticksToLive:900});
    choose();
    check.equal(truck.task.target,storage);
  `);
});

test("recovery skips booked, expired, unsafe and paused targets, and collects local small tombstones", () => {
  scenario(`
    collectFirst();
    const booked=tomb("booked",11,500);
    network.requestOutput(booked);
    Overmind.zerg.other={roleName:Roles.transport,name:"other",store:store({},900)};
    Overmind.cache.targets[booked.id]=["other"];
    const expiring=tomb("expiring",25,800);
    expiring.ticksToDecay=2;
    for(const r of ["E37N48","E37N49","E36N46"]){
      network.requestOutput(objects[r]={id:r,pos:pos(10,r),store:store({energy:900},2000)});
    }
    const small=tomb("small",12,50);
    choose();
    check.equal(truck.task.target,small);
    delete objects.small;
    tombs.pop();
    Game.time++;
    check(truck.isIdle);
    choose();
    check.equal(truck.task.target,storage);
    check(!truck.memory.collectMoreEnergy);
  `);
});

test("ordinary withdrawals and failed attempts do not start a recovery trip", () => {
  scenario(`
    creep.withdraw=()=>ERR_NOT_IN_RANGE;
    check.equal(truck.withdraw(first),ERR_NOT_IN_RANGE);
    creep.withdraw=()=>OK;
    check.equal(truck.withdraw(storage),OK);
    check.equal(truck.withdraw(first,"H"),OK);
    check(!truck.memory.collectMoreEnergy);
    collectFirst();
    truck.ticksToLive=12;
    tomb("tooFar",30,500);
    choose();
    check.equal(truck.task.target,storage);
  `);
});
