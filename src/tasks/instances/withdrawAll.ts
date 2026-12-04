import { getStoreContents } from "../../game/Structures";
/* Withdraw a resource from a target */

import { profile } from "../../profiler/decorator";
import { Task } from "../Task";
import { withdrawTargetType } from "./withdraw";
import { sum } from "es-toolkit";

export type withdrawAllTargetType = AnyStoreStructure;

export const withdrawAllTaskName = "withdrawAll";

@profile
export class TaskWithdrawAll extends Task<withdrawTargetType> {
  constructor(target: withdrawAllTargetType, options = {} as TaskOptions) {
    super(withdrawAllTaskName, target, options);
    this.settings.blind = true;
  }

  isValidTask() {
    return sum(Object.values(this.creep.store)) < this.creep.store.getCapacity();
  }

  isValidTarget() {
    return !!this.target && sum(Object.values(this.target.store)) > 0;
  }

  work() {
    if (!this.target) return ERR_INVALID_TARGET;
    let resourceTransferType;
    for (const [resourceType, amountInStore] of getStoreContents(this.target.store)) {
      if (amountInStore > 0) {
        resourceTransferType = resourceType;
        // Prioritize non-energy
        if (resourceType != RESOURCE_ENERGY) {
          break;
        }
      }
    }
    if (resourceTransferType) {
      return this.creep.withdraw(this.target, <ResourceConstant>resourceTransferType);
    }
    return -1;
  }
}
