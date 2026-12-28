import type { Colony } from "../../Colony";
import { createTickCache } from "../../game/cache";
import { getRoomHostiles } from "../../game/Room";
import { getRoomMineral, getRoomSources } from "../../game/RoomStructures";

// A second operator cannot see a power applied earlier this tick until the next snapshot.
const pending = createTickCache<RoomObject, Set<PowerConstant>>(() => new Set());

export function reserveTarget(target: RoomObject, power: PowerConstant) {
  pending(target).add(power);
}

export function operatorTarget(
  colony: Colony,
  name: string,
  power: PowerConstant,
): RoomObject | undefined {
  const { room, storage, terminal } = colony;
  const needsPower = (target: RoomObject) =>
    !pending(target).has(power) &&
    !target.effects?.some((effect) => effect.effect === power && effect.ticksRemaining > 0);

  switch (power) {
    case PWR_OPERATE_FACTORY:
      return colony.factoryProduction?.operationTarget(name);
    case PWR_OPERATE_TOWER:
      if (colony.state.isBeingNuked || getRoomHostiles(room).length > 2) {
        return colony.towers.find((tower) => tower.my && tower.isActive() && needsPower(tower));
      }
      break;
    case PWR_REGEN_SOURCE:
      return getRoomSources(room).find(needsPower);
    case PWR_REGEN_MINERAL: {
      const mineral = getRoomMineral(room);
      if (mineral?.mineralAmount && needsPower(mineral)) return mineral;
      break;
    }
    case PWR_OPERATE_EXTENSION:
      if (room.energyAvailable < room.energyCapacityAvailable * 0.5) {
        const source = storage?.store.energy ? storage : terminal;
        if (source?.store.energy && needsPower(source)) return source;
      }
      break;
    case PWR_OPERATE_STORAGE:
      if (
        storage &&
        storage.store.getUsedCapacity() >= STORAGE_CAPACITY * 0.9 &&
        needsPower(storage)
      ) {
        return storage;
      }
      break;
    case PWR_OPERATE_SPAWN:
      if (colony.spawns.length && colony.spawns.every((spawn) => spawn.spawning)) {
        return colony.spawns.find(needsPower);
      }
      break;
    case PWR_OPERATE_LAB:
      return colony.evolutionChamber?.activeProductLabs.find(needsPower);
    case PWR_OPERATE_TERMINAL:
      if (terminal && needsPower(terminal)) return terminal;
      break;
  }
}
