import type { Colony } from "../Colony";
import {
  getRoomCreeps,
  getRoomDangerousPlayerHostiles,
  getRoomFleeDefaults,
  getRoomInvaders,
} from "../game/Room";
import { MEM } from "../memory/MemoryKeys";
import type { Zerg } from "../zerg/Zerg";
import {
  isRemoteMiningPaused,
  isSharedKeeperRoom,
  KEEPER_OUTPOST,
  KEEPER_ROOMS,
} from "../~settings";

/** Restrict mining flags only. Roads, containers and passing haulers use the normal safety check. */
export function keeperSiteUnlocked(pos: ProtoPos): boolean {
  if (isRemoteMiningPaused(pos.roomName)) return false;
  const plan = isSharedKeeperRoom(pos.roomName) && KEEPER_ROOMS[pos.roomName];
  if (!plan) return true;
  const index = plan.sourceOrder.findIndex(({ x, y }) => pos.x === x && pos.y === y);
  return index >= 0 && index < (Memory.rooms[pos.roomName]?.keeperSourcesUnlocked ?? 1);
}

/** Advance one step per rebuild, only after each earlier mine has a working miner and output. */
export function advanceKeeperMining(colony: Colony): void {
  if (Game.shard.name !== KEEPER_OUTPOST.shard || colony.name !== KEEPER_OUTPOST.mining) return;
  for (const roomName of colony.roomNames) {
    const plan = KEEPER_ROOMS[roomName];
    if (!plan || isRemoteMiningPaused(roomName) || !Game.rooms[roomName]) continue;
    const memory = (Memory.rooms[roomName] ??= {});
    const count = (memory.keeperSourcesUnlocked ??= 1);
    const next = plan.sourceOrder[count];
    if (!next || (colony.storage?.store.energy ?? 0) < plan.storageThreshold) continue;
    const sites = Object.values(colony.miningSites).filter(
      (site) => site.pos.roomName === roomName,
    );
    const ready = plan.sourceOrder.slice(0, count).every(({ x, y }) => {
      const site = sites.find((s) => s.pos.x === x && s.pos.y === y);
      if (!site || !canWorkKeeperSite(site.pos)) return false;
      const mine = site.overlords.mine;
      return (
        mine.container &&
        mine.miners.some(
          (miner) =>
            !miner.spawning && miner.pos.isNearTo(site.pos) && miner.getActiveBodyparts(WORK) > 0,
        )
      );
    });
    if (ready && canWorkKeeperSite(new RoomPosition(next.x, next.y, roomName))) {
      memory.keeperSourcesUnlocked = count + 1;
    }
  }
}

/** Open each site independently as the patrol clears it, including after a loss of vision. */
export function canWorkKeeperSite(pos: RoomPosition): boolean {
  if (!isSharedKeeperRoom(pos.roomName)) return true;
  if (isRemoteMiningPaused(pos.roomName)) return false;
  const room = Game.rooms[pos.roomName];
  return (
    !!room &&
    getRoomCreeps(room).some((creep) => {
      const ref = creep.memory[MEM.OVERLORD];
      if (creep.memory[MEM.COLONY] !== KEEPER_OUTPOST.defense || !ref?.endsWith(">sourceReaper"))
        return false;
      // A patrol crossing the first outpost on its way to the second cannot cover both.
      const flag = Game.flags[ref.slice(0, -">sourceReaper".length)];
      return (
        flag &&
        (flag.memory.setPos ?? flag.pos).roomName === pos.roomName &&
        creep.getActiveBodyparts(ATTACK) > 0
      );
    }) &&
    !getRoomInvaders(room).length &&
    !getRoomDangerousPlayerHostiles(room).length &&
    !getRoomFleeDefaults(room).some((threat) => pos.inRangeTo(threat, 5))
  );
}

export function retreatFromKeeperSite(pos: RoomPosition, drones: Zerg[], home: string): boolean {
  if (canWorkKeeperSite(pos)) return false;
  for (const drone of drones) {
    if (!drone.spawning && !drone.safelyInRoom(home)) drone.goToRoom(home);
  }
  return true;
}
