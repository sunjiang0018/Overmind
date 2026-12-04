import { isPositionVisible, roomPositionLookForStructure } from "../../game/RoomPosition";
import { getRoomRuins } from "../../game/Room";
import { getStoreContents } from "../../game/Structures";
import { Tasks } from "../../tasks/Tasks";
import type { Zerg } from "../../zerg/Zerg";
import { HaulingOverlord } from "../../overlords/situational/hauler";
import { profile } from "../../profiler/decorator";
import { Directive } from "../Directive";
import { groupBy, sum, sumBy } from "es-toolkit";

interface DirectiveHaulMemory extends FlagMemory {
  /** Minimum size of the shared colony transport pool while these ruins have cargo. */
  roomRuinHaulers?: number;
  totalResources?: number;
  hasDrops?: boolean;
  // store: { [resource: string]: number };
  path?: {
    plain: number;
    swamp: number;
    road: number;
  };
}

/**
 * Hauling directive: spawns hauler creeps to move large amounts of resources from a location (e.g. draining a storage)
 */
@profile
export class DirectiveHaul extends Directive {
  static directiveName = "haul";
  static color = COLOR_YELLOW;
  static secondaryColor = COLOR_BLUE;

  private _store: ResourceAmounts | undefined;
  private _drops: { [resourceType: string]: Resource[] };
  private _finishAtTime: number;

  memory: DirectiveHaulMemory;

  constructor(flag: Flag) {
    super(flag);
  }

  spawnMoarOverlords() {
    this.overlords.haul = new HaulingOverlord(this);
  }

  get targetedBy(): string[] {
    return Overmind.cache.targets[this.ref];
  }

  assignRuinTrip(truck: Zerg): boolean {
    const destination = [this.colony.storage, this.colony.terminal].find(
      (structure) => structure && structure.store.getFreeCapacity() > 0,
    );
    if (!destination || this.overlords.haul.isSuspended || !this.totalResources) return false;
    const room = Game.rooms[this.pos.roomName];
    if (!room) {
      truck.memory.ruinHaul = this.name;
      truck.task = Tasks.goToRoom(this.pos.roomName);
      return true;
    }

    const ruins = getRoomRuins(room);
    let target = ruins.find((ruin) => ruin.store.energy > 0);
    let resource: ResourceConstant = RESOURCE_ENERGY;
    for (const ruin of ruins) {
      const mineral = getStoreContents(ruin.store).find(
        ([type, amount]) => type !== RESOURCE_ENERGY && amount > 0,
      );
      if (mineral) {
        target = ruin;
        resource = mineral[0];
        break;
      }
    }
    if (!target) return false;
    if (
      resource === RESOURCE_ENERGY &&
      this.colony.overlords.logistics.transporters.some(
        (unit) => unit.memory.ruinHaul === this.name && unit.hasMineralsInCarry,
      )
    )
      return false;
    truck.memory.ruinHaul = this.name;
    truck.task = Tasks.transferAll(destination).fork(Tasks.withdraw(target, resource));
    return true;
  }

  get drops(): { [resourceType: string]: Resource[] } {
    if (!isPositionVisible(this.pos)) {
      return {};
    }
    if (!this._drops) {
      const drops = (this.pos.lookFor(LOOK_RESOURCES) || []) as Resource[];
      this._drops = groupBy(drops, (drop) => drop.resourceType);
    }
    return this._drops;
  }

  get hasDrops(): boolean {
    return Object.keys(this.drops ?? {}).length > 0;
  }

  get storeStructure():
    | StructureStorage
    | StructureTerminal
    | StructureNuker
    | StructureContainer
    | Ruin
    | undefined {
    // TODO remove me console.log(`Looking for store struct in ${this.pos.roomName}
    // with ${this.pos.lookForStructure(STRUCTURE_CONTAINER)}`);
    if (isPositionVisible(this.pos)) {
      return (
        <StructureStorage>roomPositionLookForStructure(this.pos, STRUCTURE_STORAGE) ||
        <StructureTerminal>roomPositionLookForStructure(this.pos, STRUCTURE_TERMINAL) ||
        <StructureNuker>roomPositionLookForStructure(this.pos, STRUCTURE_NUKER) ||
        <StructureContainer>roomPositionLookForStructure(this.pos, STRUCTURE_CONTAINER) ||
        <Ruin>this.pos.lookFor(LOOK_RUINS).filter((ruin) => sum(Object.values(ruin.store)) > 0)[0]
      );
    }
    return undefined;
  }

  get store(): ResourceAmounts {
    if (!this._store) {
      // Merge the "storage" of drops with the store of structure
      let store: ResourceAmounts = {};
      if (this.storeStructure) {
        store = this.storeStructure.store;
      } else {
        store = { energy: 0 };
      }
      // Merge with drops
      for (const resourceType of Object.keys(this.drops ?? {}) as ResourceConstant[]) {
        const totalResourceAmount = sumBy(this.drops[resourceType], (drop) => drop.amount);
        if (store[resourceType]) {
          store[resourceType]! += totalResourceAmount;
        } else {
          store[resourceType] = totalResourceAmount;
        }
      }
      this._store = store;
    }
    // log.alert(`Haul directive ${this.print} has store of ${JSON.stringify(this._store)}`);
    return this._store;
  }

  /**
   * Total amount of resources remaining to be transported; cached into memory in case room loses visibility
   */
  get totalResources(): number {
    if (this.memory.roomRuinHaulers) {
      const room = Game.rooms[this.pos.roomName];
      if (room) {
        this.memory.totalResources = getRoomRuins(room).reduce(
          (total, ruin) => total + sum(Object.values(ruin.store)),
          0,
        );
      }
      return this.memory.totalResources ?? 1000;
    }
    if (isPositionVisible(this.pos) && this.store) {
      this.memory.totalResources = sum(Object.values(this.store)); // update total amount remaining
    } else {
      if (this.memory.totalResources == undefined) {
        return 1000; // pick some non-zero number so that haulers will spawn
      }
    }
    return this.memory.totalResources;
  }

  refresh(): void {
    super.refresh();
    this._store = undefined;
  }

  init(): void {
    this.alert(`Haul directive active - ${this.totalResources}`);
  }

  run(): void {
    if (isPositionVisible(this.pos) && sum(Object.values(this.store)) == 0) {
      // If everything is picked up, crudely give enough time to bring it back
      this._finishAtTime = this._finishAtTime || Game.time + 300;
    }
    if (
      Game.time >= this._finishAtTime ||
      (this.totalResources == 0 && (this.overlords.haul as HaulingOverlord).haulers.length == 0)
    ) {
      // this.remove();
    }
  }
}
