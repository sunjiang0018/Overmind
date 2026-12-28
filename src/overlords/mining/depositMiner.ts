import { Roles, Setups } from "../../creepSetups/setups";
import type { DirectiveDepositMine } from "../../directives/resource/depositMine";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import type { Zerg } from "../../zerg/Zerg";
import { Overlord } from "../Overlord";

@profile
export class DepositMiningOverlord extends Overlord {
  miners: Zerg[];
  scouts: Zerg[];

  constructor(readonly directive: DirectiveDepositMine) {
    super(directive, "depositMining", OverlordPriority.depositMine);
    this.miners = this.zerg(Roles.depositMiner);
    this.scouts = this.zerg(Roles.scout);
  }

  init() {
    const { needsMiner, needsScout, memory } = this.directive;
    for (const miner of this.miners) {
      const before = miner.memory.depositTransfer;
      if (before === undefined || !memory.resource) continue;
      // A transfer may be partially accepted or rejected during intent resolution.
      const delivered = before - (miner.store[memory.resource] || 0);
      if (delivered > 0) {
        const pending = (this.colony.memory.factoryDeposits ??= {});
        pending[memory.resource] = (pending[memory.resource] || 0) + delivered;
      }
      delete miner.memory.depositTransfer;
    }
    if (needsScout) this.wishlist(1, Setups.scout, { noLifetimeFilter: true });
    if (needsMiner) this.wishlist(1, Setups.depositMiner, { noLifetimeFilter: true });
  }

  private unload(miner: Zerg, resource: DepositConstant, load: number) {
    const buffer = [this.colony.storage, this.colony.terminal].find((s) =>
      s?.store.getFreeCapacity(),
    );
    if (!buffer) {
      if (miner.room.name !== this.colony.name) miner.goTo(this.colony.pos, { range: 3 });
      return;
    }
    if (!miner.pos.isNearTo(buffer)) {
      miner.goTo(buffer, { range: 1 });
      return;
    }
    const amount = Math.min(load, buffer.store.getFreeCapacity());
    if (miner.transfer(buffer, resource, amount) === OK) miner.memory.depositTransfer = load;
  }

  private recycle(unit: Zerg) {
    const spawn = this.colony.spawns[0];
    if (!spawn) return;
    if (unit.pos.isNearTo(spawn)) spawn.recycleCreep(unit.creep);
    else unit.goTo(spawn, { range: 1 });
  }

  run() {
    for (const scout of this.scouts) {
      if (scout.spawning) continue;
      if (this.directive.needsScout) scout.goTo(this.pos, { range: 4 });
      else this.recycle(scout);
    }
    const { deposit, memory } = this.directive;
    const { travel, resource } = memory;
    for (const miner of this.miners) {
      if (miner.spawning) continue;
      if (!resource || travel == null) continue;
      const load = miner.store[resource] || 0;
      const life = miner.ticksToLive ?? 0;
      const harvest = miner.getActiveBodyparts(WORK) * HARVEST_DEPOSIT_POWER;
      const retire =
        memory.closing ||
        !harvest ||
        miner.store.getCapacity() < harvest ||
        life <= travel + 50 ||
        (miner.room.name === this.colony.name && life <= 2 * travel + 100);
      if (
        retire ||
        miner.store.getFreeCapacity() < harvest ||
        load >= this.directive.remainingStock
      )
        miner.memory.depositReturning = true;

      if (miner.memory.depositReturning) {
        if (load) {
          this.unload(miner, resource, load);
          continue;
        }
        if (retire) {
          this.recycle(miner);
          continue;
        }
        delete miner.memory.depositReturning;
      }

      if (!miner.pos.isNearTo(this.pos)) {
        miner.goTo(this.pos, { range: 1 });
      } else if (deposit && !deposit.cooldown) {
        miner.harvest(deposit);
      }
    }
  }
}
