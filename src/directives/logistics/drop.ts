import { getPositionDrops, storeWithDrops } from "../../game/drops";
import { log } from "../../console/log";
import { profile } from "../../profiler/decorator";
import { Directive } from "../Directive";
import { sum } from "es-toolkit";

interface DirectiveDropMemory extends FlagMemory {
  amount: number;
}

/**
 * Dropping directive - at early levels transporters should pick up from drops and put them all in a giant pile
 * near the storage position and upgrading position
 */
@profile
export class DirectiveDrop extends Directive {
  static directiveName = "haul";
  static color = COLOR_GREEN;
  static secondaryColor = COLOR_GREEN;

  private _store: ResourceAmounts | undefined;

  memory: DirectiveDropMemory;

  constructor(flag: Flag, pileAmount = 2000) {
    super(flag);
    this.memory.amount = pileAmount;
  }

  spawnMoarOverlords(): void {
    // No overlords associated with this directive
  }

  get targetedBy(): string[] {
    return Overmind.cache.targets[this.ref];
  }

  get store(): ResourceAmounts {
    return (this._store ??= storeWithDrops(getPositionDrops(this.pos)));
  }

  refresh(): void {
    super.refresh();
    this._store = undefined;
  }

  private registerEnergyRequests(): void {
    const threshold = 0.75;
    if ((this.store.energy || 0) < threshold * this.memory.amount) {
      this.colony.logisticsNetwork.requestInput(this);
    }
  }

  init(): void {
    this.registerEnergyRequests();
    this.alert(`Drop directive active - ${sum(Object.values(this.store))}`);
  }

  run(): void {
    const storagePos = this.colony.roomPlanner.storagePos;
    const upgradePos = this.colony.upgradeSite.batteryPos;
    if (storagePos && this.pos.isEqualTo(storagePos)) {
      if (this.colony.hatchery && this.colony.hatchery.batteries.length > 0) {
        this.remove();
      }
    } else if (upgradePos && this.pos.isEqualTo(upgradePos)) {
      if (this.colony.upgradeSite.battery) {
        this.remove();
      }
    } else {
      log.error("Drop directive placed on invalid location; removing!");
      this.remove();
    }
  }
}
