import { profile } from "../../profiler/decorator";
import { Task } from "../Task";

export type transferAllTargetType = StructureStorage | StructureTerminal | StructureContainer;

export const transferAllTaskName = "transferAll";

@profile
export class TaskTransferAll extends Task<transferAllTargetType> {
  data: {
    skipEnergy?: boolean;
  };

  constructor(target: transferAllTargetType, skipEnergy = false, options = {} as TaskOptions) {
    super(transferAllTaskName, target, options);
    this.data.skipEnergy = skipEnergy;
    this.settings.blind = false;
  }

  isValidTask() {
    const creep = this.creep;
    return this.data.skipEnergy ? creep.hasMineralsInCarry : creep.store.getUsedCapacity() > 0;
  }

  isValidTarget() {
    const target = this.target;
    return !!target && target.store.getFreeCapacity() > 0;
  }

  work() {
    const target = this.target;
    if (!target) return ERR_INVALID_TARGET;
    const creep = this.creep;
    for (const key in creep.store) {
      const resource = key as ResourceConstant;
      if (this.data.skipEnergy && resource === RESOURCE_ENERGY) continue;
      if (Object.hasOwn(creep.store, resource) && creep.store[resource] > 0)
        return creep.transfer(target, resource);
    }
    return -1;
  }
}
