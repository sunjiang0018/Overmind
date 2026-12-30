import { powerBoostWait } from "../../strategy/powerMining";
import type { Zerg } from "../../zerg/Zerg";
import { Overlord } from "../Overlord";

/** Power teams use fixed compounds and must confirm them on the body before departure. */
export abstract class PowerMiningOverlord extends Overlord {
  private readonly usedBoostLabs = new Set<string>();

  preInit() {
    this.usedBoostLabs.clear();
    super.preInit();
  }

  /** Pin exact compounds before Overlord.preInit reserves the labs, including while spawning. */
  protected prepareCrewBoost(crew: Zerg[], mineral: ResourceConstant): boolean {
    for (const unit of crew) {
      if (unit.pos.roomName !== this.colony.name || unit.store.power) continue;
      unit.memory.needBoosts ??= [mineral];
      if (!unit.memory.needBoosts.length || !unit.getNeededBoosts()[mineral]) continue;
      if (
        !this.colony.evolutionChamber ||
        (!unit.spawning && (unit.ticksToLive ?? 0) <= CREEP_LIFE_TIME - powerBoostWait)
      )
        return false;
    }
    return true;
  }

  protected waitingForBoost(unit: Zerg): boolean {
    if (!unit.memory.needBoosts?.length) {
      if (unit.memory.task?.name === "getBoosted") unit.task = null;
      return false;
    }
    if (!unit.hasValidTask) this.handleBoosting(unit);
    // Several units can reach the same lab together. Leave a rejected intent free for the next unit.
    const lab = unit.memory.task?._target.ref;
    if (lab && !this.usedBoostLabs.has(lab) && unit.run() === OK) this.usedBoostLabs.add(lab);
    return true;
  }

  protected cancelBoost(unit: Zerg) {
    if (unit.memory.needBoosts?.length) delete unit.memory.needBoosts;
    if (unit.memory.task?.name === "getBoosted") unit.task = null;
  }
}
