import {
  getRoomCreeps,
  getRoomDangerousPlayerHostiles,
  getRoomFleeDefaults,
  getRoomInvaders,
} from "../game/Room";
import { MEM } from "../memory/MemoryKeys";
import type { Zerg } from "../zerg/Zerg";
import { isSharedKeeperRoom, KEEPER_OUTPOST } from "../~settings";

/** Open each site independently as the patrol clears it, including after a loss of vision. */
export function canWorkKeeperSite(pos: RoomPosition): boolean {
  if (!isSharedKeeperRoom(pos.roomName)) return true;
  const room = Game.rooms[pos.roomName];
  return (
    !!room &&
    getRoomCreeps(room).some(
      (creep) =>
        creep.memory[MEM.COLONY] === KEEPER_OUTPOST.defense &&
        creep.memory[MEM.OVERLORD]?.endsWith(">sourceReaper") &&
        creep.getActiveBodyparts(ATTACK) > 0,
    ) &&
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
