import { Colony } from "../../Colony";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { MEM } from "../../memory/MemoryKeys";
import { isPausedKeeperGuard } from "../../strategy/remoteMining";
import { isRemoteMiningPaused, isSharedKeeperRoom } from "../../~settings";
import { getOverlord } from "../../zerg/AnyZerg";
import { Zerg } from "../../zerg/Zerg";
import { Overlord } from "../Overlord";

/**
 * This overlord contains the default actions for any creeps which lack an overlord (for example, miners whose
 * miningSite is no longer visible, or guards with no directive)
 */
@profile
export class DefaultOverlord extends Overlord {
  idleZerg: Zerg[];

  constructor(colony: Colony) {
    super(colony, "default", OverlordPriority.default);
    this.idleZerg = [];
  }

  init() {
    // Zergs are collected at end of init phase; by now anything needing to be claimed already has been
    const idleCreeps = this.colony.creeps.filter((creep) => !getOverlord(creep));
    this.idleZerg = idleCreeps.map((creep) => Overmind.zerg[creep.name] || new Zerg(creep));
    for (const zerg of this.idleZerg) {
      zerg.refresh();
    }
  }

  run() {
    // Paused flags stay on the map for resumption, but their escort orders are inactive.
    for (const zerg of this.idleZerg) {
      if (zerg.spawning) continue;
      const ref = zerg.memory[MEM.OVERLORD];
      const flag = Game.flags[ref?.split(">")[0] ?? ""];
      // Temporary outpost defense flags can expire before the escort starts its return.
      if (flag) {
        if (!isPausedKeeperGuard(flag)) continue;
      } else {
        if (!ref?.endsWith(">outpostDefense")) continue;
        if (isSharedKeeperRoom(zerg.pos.roomName) && isRemoteMiningPaused(zerg.pos.roomName)) {
          zerg.memory.colonyRetreatRoom = this.colony.name;
        }
        if (zerg.memory.colonyRetreatRoom !== this.colony.name) continue;
      }
      if (zerg.hits < zerg.hitsMax && zerg.getActiveBodyparts(HEAL)) zerg.heal(zerg);
      const spawn = this.colony.spawns[0];
      if (!spawn) continue;
      if (zerg.pos.isNearTo(spawn)) spawn.recycleCreep(zerg.creep);
      else zerg.goTo(spawn, { range: 1, pathOpts: { avoidSK: true } });
    }
  }
}
