import type { Colony } from "../Colony";
import { Cartographer, ROOMTYPE_ALLEY, ROOMTYPE_CROSSROAD } from "../utilities/Cartographer";

export const highwayMineRCL = 7;

export function powerBankScanSettings() {
  const settings = Memory.settings.powerCollection;
  return settings.enabled && Game.cpu.bucket > (settings.minBucket ?? 4000) ? settings : undefined;
}

export function depositScanSettings() {
  const settings = Memory.settings.depositCollection;
  return settings.enabled && Game.cpu.bucket > (settings.minBucket ?? 8000) ? settings : undefined;
}

export function canSendHighwayCrew(colony: Colony): boolean {
  const { state, level, spawns, hatchery, storage, terminal } = colony;
  return (
    level >= highwayMineRCL &&
    !!hatchery &&
    spawns.length > 0 &&
    !!(storage || terminal) &&
    !colony.defcon &&
    !state.bootstrapping &&
    !state.isRebuilding &&
    !state.isEvacuating &&
    !state.isIncubating &&
    !state.isBeingNuked
  );
}

export function isHighway(name: string): boolean {
  const type = Cartographer.roomType(name);
  return type === ROOMTYPE_ALLEY || type === ROOMTYPE_CROSSROAD;
}

const highways = new Map<string, string[]>();

/** Use the configured route limit as an upper bound on the observer's search radius. */
export function nextHighwayObservation(home: string, maxRange: number): string | undefined {
  const range = Math.min(OBSERVER_RANGE, Math.floor(maxRange));
  if (!(range > 0)) return;
  const rooms = highways.getOrInsertComputed(home + ":" + range, () => {
    const targets: string[] = [];
    for (let dx = -range; dx <= range; dx++) {
      for (let dy = -range; dy <= range; dy++) {
        if (!dx && !dy) continue;
        const room = Cartographer.findRelativeRoomName(home, dx, dy);
        if (isHighway(room)) targets.push(room);
      }
    }
    return targets;
  });
  if (rooms.length) return rooms[Game.time % rooms.length];
}

export function requestHighwayVision(colony: Colony, roomName: string): boolean {
  const { commandCenter, observer, name } = colony;
  if (
    !commandCenter ||
    !observer?.my ||
    !observer.isActive() ||
    Game.map.getRoomLinearDistance(name, roomName) > OBSERVER_RANGE
  )
    return false;
  commandCenter.requestRoomObservation(roomName);
  return true;
}
