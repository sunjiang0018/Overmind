import { Roles } from "../creepSetups/setups";
import { DirectiveOutpost } from "../directives/colony/outpost";
import { DirectiveSKOutpost } from "../directives/colony/outpostSK";
import { DirectiveGuard } from "../directives/defense/guard";
import { DirectiveOutpostDefense } from "../directives/defense/outpostDefense";
import { DirectiveExtract } from "../directives/resource/extract";
import { DirectiveHarvest } from "../directives/resource/harvest";
import { roomPositionGetMultiRoomRangeTo } from "../game/RoomPosition";
import { MEM } from "../memory/MemoryKeys";
import {
  mineralOutpost,
  isRemoteMiningPaused,
  isManagedKeeperRoom,
  KEEPER_OUTPOST,
} from "../~settings";
import { canWorkKeeperSite, keeperSiteUnlocked } from "./keeperMining";

/** Keep paused flags in GameCache to prevent automatic expansion from claiming the room again. */
export function miningOutpostsByColony(flags: Flag[]): Record<string, string[]> {
  const outposts: Record<string, string[]> = {};
  for (const flag of flags) {
    const room = (flag.memory.setPos ?? flag.pos).roomName;
    if (isRemoteMiningPaused(room)) continue;
    const keeper = isManagedKeeperRoom(room);
    if (keeper && !DirectiveSKOutpost.filter(flag)) continue;
    const home = keeper ? KEEPER_OUTPOST.home : flag.memory[MEM.COLONY];
    if (!home) continue;
    const rooms = (outposts[home] ??= []);
    if (keeper) rooms.unshift(room);
    else rooms.push(room);
  }
  return outposts;
}

function isKeeperDefenseFlag(flag: Flag): boolean {
  return (
    DirectiveSKOutpost.filter(flag) ||
    DirectiveGuard.filter(flag) ||
    DirectiveOutpostDefense.filter(flag)
  );
}

function isMiningFlag(flag: Flag): boolean {
  return DirectiveHarvest.filter(flag) || DirectiveExtract.filter(flag);
}

export function isPausedKeeperCrew(flag: Flag): boolean {
  const room = (flag.memory.setPos ?? flag.pos).roomName;
  return (
    isManagedKeeperRoom(room) &&
    isRemoteMiningPaused(room) &&
    (isKeeperDefenseFlag(flag) || (!!mineralOutpost(room) && DirectiveExtract.filter(flag)))
  );
}

/** Resolve both staged and landed flags before the directive constructor reads cached ownership. */
export function prepareMiningFlag(flag: Flag): boolean {
  const pos = flag.memory.setPos ?? flag.pos;
  const room = pos.roomName;
  if (!isManagedKeeperRoom(room)) {
    if (!isRemoteMiningPaused(room)) return true;
    return !DirectiveOutpost.filter(flag) && !isMiningFlag(flag);
  }
  if (DirectiveOutpost.filter(flag)) return false; // No controller to reserve in an SK room.
  const mining = isMiningFlag(flag);
  if (!mining && !isKeeperDefenseFlag(flag)) return true;

  const { home } = KEEPER_OUTPOST;
  if (!Overmind.colonies[home]) return false;
  if (flag.memory[MEM.COLONY] !== home) {
    flag.memory[MEM.COLONY] = home;
    delete flag.memory[MEM.DISTANCE];
  }
  delete flag.memory.recalcColonyOnTick;
  return mining
    ? keeperSiteUnlocked(pos, DirectiveExtract.filter(flag))
    : !isRemoteMiningPaused(room);
}

/** Adopt existing SK crews before GameCache indexes them, then handle paused mines and redeployment. */
export function prepareMiningCrews(): void {
  const recalled: Creep[] = [];
  const assigned = new Set<string>();
  const { home: keeperHome, shard } = KEEPER_OUTPOST;
  const canAdopt = Game.shard.name === shard && Game.rooms[keeperHome]?.controller?.my;
  for (const creep of Object.values(Game.creeps)) {
    const memory = creep.memory;
    const ref = memory[MEM.OVERLORD];
    const checkOwner = canAdopt && memory[MEM.COLONY] !== keeperHome;
    const flag =
      ref &&
      (checkOwner || memory.role === Roles.drone) &&
      Game.flags[ref.slice(0, ref.lastIndexOf(">"))];
    if (
      checkOwner &&
      flag &&
      isManagedKeeperRoom((flag.memory.setPos ?? flag.pos).roomName) &&
      (isKeeperDefenseFlag(flag) || isMiningFlag(flag))
    ) {
      if (memory.colonyRetreatRoom && memory.colonyRetreatRoom === memory[MEM.COLONY]) {
        memory.colonyRetreatRoom = keeperHome;
        delete memory._go;
      }
      memory[MEM.COLONY] = keeperHome;
    }
    const home = memory[MEM.COLONY];
    if (!home) continue;
    if (memory.role === Roles.drone && flag && isMiningFlag(flag)) {
      const room = (flag.memory.setPos ?? flag.pos).roomName;
      if (!mineralOutpost(room) && isRemoteMiningPaused(room)) {
        // Work at home until the patrol opens a site.
        memory.role = Roles.worker;
        memory[MEM.OVERLORD] = home + ">worker";
        memory.colonyRetreatRoom = home;
        memory.keeperRedeploy = home === keeperHome;
        delete memory.sleepUntil;
      }
    }
    if (memory.role === Roles.drone && ref) assigned.add(ref);
    if (memory.role === Roles.worker && memory.keeperRedeploy && home === keeperHome)
      recalled.push(creep);
    if (memory.role !== Roles.transport && memory.role !== Roles.worker) continue;
    for (let task = memory.task; task; task = task._parent) {
      if (isRemoteMiningPaused(task._target._pos.roomName)) {
        // Explicit final pickups may finish across rebuilds without reactivating the mine.
        if (
          memory.role === Roles.transport &&
          task.name === "withdraw" &&
          task.data?.recoverPausedEnergy &&
          task.data.resourceType === RESOURCE_ENERGY &&
          task._parent?.name === "transfer" &&
          task._parent._target._pos.roomName === home
        )
          continue;
        memory.task = null;
        delete memory._go;
        break;
      }
    }
  }
  if (!recalled.length || Game.shard.name !== shard) return;
  for (const flag of Object.values(Game.flags)) {
    if (!isManagedKeeperRoom(flag.pos.roomName) || !DirectiveHarvest.filter(flag)) continue;
    const ref = flag.name + ">mine";
    if (assigned.has(ref) || !keeperSiteUnlocked(flag.pos) || !canWorkKeeperSite(flag.pos))
      continue;
    const index = recalled.findIndex(
      (creep) =>
        creep.getActiveBodyparts(WORK) > 0 &&
        (creep.ticksToLive ?? CREEP_LIFE_TIME) >
          roomPositionGetMultiRoomRangeTo(creep.pos, flag.pos),
    );
    if (index < 0) continue;
    const [miner] = recalled.splice(index, 1);
    miner.memory.role = Roles.drone;
    miner.memory[MEM.OVERLORD] = ref;
    miner.memory.task = null;
    delete miner.memory._go;
    delete miner.memory.colonyRetreatRoom;
    delete miner.memory.colonyRetreatThreatKey;
    delete miner.memory.keeperRedeploy;
    if (!recalled.length) break;
  }
}
