import { CombatSetups, Roles, Setups } from "../../creepSetups/setups";
import type { DirectivePowerMine } from "../../directives/resource/powerMine";
import { roomPositionInRangeToPos } from "../../game/RoomPosition";
import { CombatIntel } from "../../intel/CombatIntel";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { canSendHighwayCrew } from "../../strategy/highwayMining";
import { powerBoostWait, type PowerMineBoosts } from "../../strategy/powerMining";
import type { Zerg } from "../../zerg/Zerg";
import { Overlord } from "../Overlord";

/** Keep combat and hauling on the same colony's spawn queue and travel estimate. */
@profile
export class PowerDrillOverlord extends Overlord {
  drills: Zerg[];
  coolant: Zerg[];
  scouts: Zerg[];
  private readonly usedBoostLabs = new Set<string>();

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

  private get attackingDrill(): Zerg | undefined {
    return this.drills.find(
      (drill) =>
        !drill.spawning && drill.pos.isNearTo(this.pos) && drill.getActiveBodyparts(ATTACK),
    );
  }

  get activeDamage(): number | undefined {
    const drill = this.attackingDrill;
    return drill && CombatIntel.getAttackDamage(drill);
  }

  /** Pin exact compounds before Overlord.preInit reserves the labs, including while spawning. */
  prepareBoosts(boosts: PowerMineBoosts): boolean {
    for (const [crew, mineral] of [
      [this.drills, boosts.attack],
      [this.coolant, boosts.heal],
    ] as const) {
      for (const unit of crew) {
        if (unit.pos.roomName !== this.colony.name) continue;
        unit.memory.needBoosts ??= [mineral];
        if (!unit.memory.needBoosts.length || !unit.getNeededBoosts()[mineral]) continue;
        if (
          !this.colony.evolutionChamber ||
          (!unit.spawning && (unit.ticksToLive ?? 0) <= CREEP_LIFE_TIME - powerBoostWait)
        ) {
          return false;
        }
      }
    }
    return true;
  }

  private waitingForBoost(unit: Zerg): boolean {
    if (!unit.memory.needBoosts?.length) {
      if (unit.memory.task?.name === "getBoosted") unit.task = null;
      return false;
    }
    if (!unit.hasValidTask) this.handleBoosting(unit);
    // Two healers can reach the same lab together. Leave a rejected intent free for the next unit.
    const lab = unit.memory.task?._target.ref;
    if (lab && !this.usedBoostLabs.has(lab) && unit.run() === OK) this.usedBoostLabs.add(lab);
    return true;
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
      const lead =
        setup.create(this.colony, true).body.length * CREEP_SPAWN_TIME +
        travel +
        (memory.boosts ? powerBoostWait : 0);
      if (lead >= remaining) continue;
      const expiring = team.filter(
        (unit) => !unit.spawning && (unit.ticksToLive ?? 0) <= Math.min(lead + 100, breakIn + 20),
      ).length;
      this.wishlist(count + expiring, setup, { noLifetimeFilter: true });
    }
  }

  private recycle(unit: Zerg) {
    if (unit.memory.needBoosts?.length) delete unit.memory.needBoosts;
    if (unit.memory.task?.name === "getBoosted") unit.task = null;
    if (unit.spawning) return;
    const spawn = this.colony.spawns[0];
    if (!spawn) return;
    if (unit.pos.isNearTo(spawn)) spawn.recycleCreep(unit.creep);
    else unit.goTo(spawn, { range: 1 });
  }

  run() {
    this.usedBoostLabs.clear();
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
      this.attackingDrill ??
      this.drills.find((drill) => !drill.spawning && !drill.memory.needBoosts?.length);
    for (const drill of this.drills) {
      if (drill.spawning || this.waitingForBoost(drill) || drill.pos.isNearTo(this.pos)) continue;
      drill.goTo(this.pos, { range: drill === active ? 1 : 3, noPush: true });
    }

    let healing = 0;
    for (const healer of this.coolant) {
      if (healer.spawning || this.waitingForBoost(healer)) continue;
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
    if (healing < reflected && (this.directive.memory.boosts || active.hits < active.hitsMax))
      return;
    if (bank.hits <= damage && !this.directive.canFinish(active.ticksToLive ?? 0)) return;
    active.attack(bank);
  }
}
