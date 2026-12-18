import { Colony } from "../../Colony";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { MEM } from "../../memory/MemoryKeys";
import { isPausedKeeperGuard } from "../../strategy/remoteMining";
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
      const flag = Game.flags[zerg.memory[MEM.OVERLORD]?.split(">")[0] ?? ""];
      if (!flag || !isPausedKeeperGuard(flag) || zerg.spawning) continue;
      if (zerg.hits < zerg.hitsMax && zerg.getActiveBodyparts(HEAL)) zerg.heal(zerg);
      const spawn = this.colony.spawns[0];
      if (!spawn) continue;
      if (zerg.pos.isNearTo(spawn)) spawn.recycleCreep(zerg.creep);
      else zerg.goTo(spawn, { range: 1, pathOpts: { avoidSK: true } });
    }
  }
}
