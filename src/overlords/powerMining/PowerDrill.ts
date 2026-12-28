import { CombatSetups, Roles, Setups } from "../../creepSetups/setups";
import type { DirectivePowerMine } from "../../directives/resource/powerMine";
import { roomPositionInRangeToPos } from "../../game/RoomPosition";
import { CombatIntel } from "../../intel/CombatIntel";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { canSendHighwayCrew } from "../../strategy/highwayMining";
import type { Zerg } from "../../zerg/Zerg";
import { Overlord } from "../Overlord";

/** Keep combat and hauling on the same colony's spawn queue and travel estimate. */
@profile
export class PowerDrillOverlord extends Overlord {
  drills: Zerg[];
  coolant: Zerg[];
  scouts: Zerg[];

  constructor(
    readonly directive: DirectivePowerMine,
    priority = OverlordPriority.powerMine.drill,
  ) {
    super(directive, "powerDrill", priority);
    this.drills = this.zerg(Roles.drill);
    this.coolant = this.zerg(Roles.coolant);
    this.scouts = this.zerg(Roles.scout);
  }

  get hasCrew(): boolean {
    return !!(this.drills.length || this.coolant.length || this.scouts.length);
  }

  init() {
    if (!canSendHighwayCrew(this.colony)) return;
    if (this.directive.needsScout) {
      this.wishlist(1, Setups.scout, { noLifetimeFilter: true });
      return;
    }
    if (!this.directive.mining) return;
    // Cover travel and the next wave's spawn time, without replacing a crew that can finish.
    const { travel, breakIn, memory } = this.directive;
    const remaining = memory.decayAt! - Game.time;
    for (const [team, setup, count] of [
      [this.drills, CombatSetups.drill.default, 1],
      [this.coolant, CombatSetups.coolant.small, 2],
    ] as const) {
      const lead = setup.create(this.colony, true).body.length * CREEP_SPAWN_TIME + travel;
      if (lead >= remaining) continue;
      const expiring = team.filter(
        (unit) => !unit.spawning && (unit.ticksToLive ?? 0) <= Math.min(lead + 100, breakIn + 20),
      ).length;
      this.wishlist(count + expiring, setup, { noLifetimeFilter: true });
    }
  }

  private recycle(unit: Zerg) {
    if (unit.spawning) return;
    const spawn = this.colony.spawns[0];
    if (!spawn) return;
    if (unit.pos.isNearTo(spawn)) spawn.recycleCreep(unit.creep);
    else unit.goTo(spawn, { range: 1 });
  }

  run() {
    const { powerBank: bank, mining, needsScout } = this.directive;
    for (const scout of this.scouts) {
      if (scout.spawning) continue;
      if (
        needsScout ||
        (mining && !this.drills.some((drill) => drill.room.name === this.pos.roomName))
      ) {
        scout.goTo(this.pos, { range: 4 });
      } else this.recycle(scout);
    }
    if (!mining) {
      for (const drill of this.drills) this.recycle(drill);
      for (const healer of this.coolant) this.recycle(healer);
      return;
    }

    // Only one drill takes reflected damage. Replacements wait off the bank until needed.
    const active =
      this.drills.find(
        (drill) =>
          !drill.spawning && drill.pos.isNearTo(this.pos) && drill.getActiveBodyparts(ATTACK),
      ) ?? this.drills.find((drill) => !drill.spawning);
    for (const drill of this.drills) {
      if (drill.spawning || drill.pos.isNearTo(this.pos)) continue;
      drill.goTo(this.pos, { range: drill === active ? 1 : 3, noPush: true });
    }

    let healing = 0;
    for (const healer of this.coolant) {
      if (healer.spawning) continue;
      if (!active || !roomPositionInRangeToPos(active.pos, this.pos, 3)) {
        if (healer.hits < healer.hitsMax) healer.heal(healer);
        healer.goTo(this.pos, { range: 3, noPush: true });
        continue;
      }
      if (healer.pos.isNearTo(active)) {
        if (healer.heal(active) === OK) healing += CombatIntel.getHealAmount(healer);
      } else {
        if (
          roomPositionInRangeToPos(healer.pos, active.pos, 3) &&
          healer.rangedHeal(active) === OK
        ) {
          healing += CombatIntel.getRangedHealAmount(healer);
        }
        healer.goTo(active, { range: 1, noPush: true });
      }
    }
    if (!active || !bank || !active.pos.isNearTo(bank)) return;
    const damage = CombatIntel.getAttackDamage(active);
    const reflected = damage * POWER_BANK_HIT_BACK;
    if (!damage || active.hits <= reflected || !healing) return;
    if (healing < reflected && active.hits < active.hitsMax) return;
    if (bank.hits <= damage && !this.directive.canFinish(active.ticksToLive ?? 0)) return;
    active.attack(bank);
  }
}
