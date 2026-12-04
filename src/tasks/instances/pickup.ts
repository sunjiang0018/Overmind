import { profile } from "../../profiler/decorator";
import { Task } from "../Task";
import { sum } from "es-toolkit";

export type pickupTargetType = Resource;
export const pickupTaskName = "pickup";

@profile
export class TaskPickup extends Task<pickupTargetType> {
  constructor(target: pickupTargetType, options = {} as TaskOptions) {
    super("pickup", target, options);
    this.settings.oneShot = true;
  }

  isValidTask() {
    return sum(Object.values(this.creep.store)) < this.creep.store.getCapacity();
  }

  isValidTarget() {
    return !!this.target && this.target.amount > 0;
  }

  work() {
    if (!this.target) return ERR_INVALID_TARGET;
    return this.creep.pickup(this.target);
  }
}
