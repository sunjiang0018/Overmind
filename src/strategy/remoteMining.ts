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
  isSharedKeeperRoom,
  KEEPER_OUTPOST,
} from "../~settings";
import { canWorkKeeperSite, keeperSiteUnlocked } from "./keeperMining";

/** Keep paused flags in GameCache to prevent automatic expansion from claiming the room again. */
export function miningOutpostsByColony(flags: Flag[]): Record<string, string[]> {
  const outposts: Record<string, string[]> = {};
  for (const flag of flags) {
    const room = (flag.memory.setPos ?? flag.pos).roomName;
    if (isRemoteMiningPaused(room)) continue;
    const shared = isSharedKeeperRoom(room);
    if (shared && !DirectiveSKOutpost.filter(flag)) continue;
    const home = shared ? KEEPER_OUTPOST.mining : flag.memory[MEM.COLONY];
    if (!home) continue;
    const rooms = (outposts[home] ??= []);
    if (shared) rooms.unshift(room);
    else rooms.push(room);
  }
  return outposts;
}

export function isPausedKeeperCrew(flag: Flag): boolean {
  const room = (flag.memory.setPos ?? flag.pos).roomName;
  return (
    isSharedKeeperRoom(room) &&
    isRemoteMiningPaused(room) &&
    ((mineralOutpost(room) && DirectiveExtract.filter(flag)) ||
      DirectiveSKOutpost.filter(flag) ||
      DirectiveGuard.filter(flag) ||
      DirectiveOutpostDefense.filter(flag))
  );
}

/** Resolve both staged and landed flags before the directive constructor reads cached ownership. */
export function prepareMiningFlag(flag: Flag): boolean {
  const room = (flag.memory.setPos ?? flag.pos).roomName;
  if (isPausedKeeperCrew(flag)) return false;
  if (
    isRemoteMiningPaused(room) &&
    (DirectiveOutpost.filter(flag) ||
      DirectiveHarvest.filter(flag) ||
      DirectiveExtract.filter(flag))
  )
    return false;
  if (isSharedKeeperRoom(room)) {
    if (DirectiveOutpost.filter(flag)) return false; // No controller to reserve in an SK room.
    if (
      DirectiveSKOutpost.filter(flag) ||
      DirectiveOutpostDefense.filter(flag) ||
      DirectiveGuard.filter(flag)
    ) {
      if (!Overmind.colonies[KEEPER_OUTPOST.defense]) return false;
      flag.memory[MEM.COLONY] = KEEPER_OUTPOST.defense;
    } else if (DirectiveHarvest.filter(flag) || DirectiveExtract.filter(flag)) {
      if (
        !Overmind.colonies[KEEPER_OUTPOST.mining] ||
        !keeperSiteUnlocked(flag.memory.setPos ?? flag.pos, DirectiveExtract.filter(flag))
      )
        return false;
      flag.memory[MEM.COLONY] = KEEPER_OUTPOST.mining;
    }
  }
  return true;
}

export function recallPausedMiners(): void {
  const recalled: Creep[] = [];
  const assigned = new Set<string>();
  for (const creep of Object.values(Game.creeps)) {
    const memory = creep.memory;
    const home = memory[MEM.COLONY];
    if (!home) continue;
    if (memory.role === Roles.drone) {
      const flag = Game.flags[memory[MEM.OVERLORD]?.split(">")[0] ?? ""];
      const room = flag && (flag.memory.setPos ?? flag.pos).roomName;
      if (
        flag &&
        !mineralOutpost(room) &&
        (DirectiveHarvest.filter(flag) || DirectiveExtract.filter(flag)) &&
        isRemoteMiningPaused(room)
      ) {
        // Work at home until the patrol opens a site.
        memory.role = Roles.worker;
        memory[MEM.OVERLORD] = home + ">worker";
        memory.colonyRetreatRoom = home;
        memory.keeperRedeploy = home === KEEPER_OUTPOST.mining;
        delete memory.sleepUntil;
      }
    }
    const ref = memory[MEM.OVERLORD];
    if (memory.role === Roles.drone && ref) assigned.add(ref);
    if (memory.role === Roles.worker && memory.keeperRedeploy && home === KEEPER_OUTPOST.mining)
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
  if (!recalled.length || Game.shard.name !== KEEPER_OUTPOST.shard) return;
  for (const flag of Object.values(Game.flags)) {
    if (!isSharedKeeperRoom(flag.pos.roomName) || !DirectiveHarvest.filter(flag)) continue;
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
