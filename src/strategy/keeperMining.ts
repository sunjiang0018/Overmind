import type { Colony } from "../Colony";
import {
  getRoomCreeps,
  getRoomDangerousPlayerHostiles,
  getRoomFleeDefaults,
  getRoomInvaders,
  getRoomOutpostHostiles,
} from "../game/Room";
import { MEM } from "../memory/MemoryKeys";
import { isPositionOnEdge } from "../game/RoomPosition";
import { getRoomKeeperLairs, getRoomMineral } from "../game/RoomStructures";
import { Pathing } from "../movement/Pathing";
import type { Zerg } from "../zerg/Zerg";
import {
  isRemoteMiningPaused,
  isManagedKeeperRoom,
  KEEPER_OUTPOST,
  KEEPER_ROOMS,
  KEANIUM_OUTPOST,
  OXYGEN_OUTPOST,
} from "../~settings";

/** Restrict mining flags only. Roads, containers and passing haulers use the normal safety check. */
export function keeperSiteUnlocked(pos: ProtoPos, mineral = false): boolean {
  if (isRemoteMiningPaused(pos.roomName)) return false;
  const plan = isManagedKeeperRoom(pos.roomName) && KEEPER_ROOMS[pos.roomName];
  if (!plan) return true;
  if ("mineral" in plan) {
    return mineral && pos.x === plan.mineral.x && pos.y === plan.mineral.y;
  }
  if (mineral) return false;
  const index = plan.sourceOrder.findIndex(({ x, y }) => pos.x === x && pos.y === y);
  return index >= 0 && index < (Memory.rooms[pos.roomName]?.keeperSourcesUnlocked ?? 1);
}

function crewReturning(room: string): boolean {
  return Object.values(Game.creeps).some((creep) => {
    const flag = Game.flags[creep.memory[MEM.OVERLORD]?.split(">")[0] ?? ""];
    return (
      flag &&
      (flag.memory.setPos ?? flag.pos).roomName === room &&
      creep.pos.roomName !== creep.memory[MEM.COLONY]
    );
  });
}

/** Each O depletion opens at most one K slot. A reload must never slide its deadline. */
export function advanceMineralRotation(): void {
  if (Game.shard.name !== KEEPER_OUTPOST.shard) return;
  const oxygenRoom = Memory.rooms[OXYGEN_OUTPOST.room];
  if (oxygenRoom?.oxygen) {
    oxygenRoom.mineralBatch ??= oxygenRoom.oxygen;
    delete oxygenRoom.oxygen;
  }
  const oxygen = oxygenRoom?.mineralBatch;
  if (oxygen?.completedAt === undefined || !oxygen.regeneratesAt) return;

  const { room, firstRegeneration, switchReserve } = KEANIUM_OUTPOST;
  const memory = (Memory.rooms[room] ??= {});
  const previous = memory.mineralBatch;
  if (previous?.stopAt && previous.completedAt === undefined) {
    // A failed deployment may never have created an extractor directive. Otherwise
    // only the on-site overlord can confirm that the final pickup reached home.
    if (Game.time < previous.stopAt || previous.observedAt !== undefined) return;
    previous.completedAt = Game.time;
  }
  if (Game.time >= oxygen.regeneratesAt) {
    if (!crewReturning(room)) delete oxygenRoom.mineralBatch;
    return;
  }
  const stopAt = oxygen.regeneratesAt - switchReserve;
  // A fresh patrol and miner cannot both spawn and reach K in the last 1000 ticks.
  if (stopAt - Game.time < 1000 || (previous?.completedAt ?? -1) >= oxygen.completedAt) return;
  const visible = Game.rooms[room] && getRoomMineral(Game.rooms[room]);
  const readyAt = previous?.remaining ? 0 : (previous?.regeneratesAt ?? firstRegeneration);
  if (
    visible
      ? visible.mineralType !== KEANIUM_OUTPOST.resource || !visible.mineralAmount
      : Game.time < readyAt
  )
    return;
  if (crewReturning(OXYGEN_OUTPOST.room)) return;
  memory.mineralBatch = {
    remaining: visible?.mineralAmount ?? 0,
    awaitingPickup: 0,
    inTransit: 0,
    delivered: 0,
    stopAt,
  };
}

/** Advance one step per rebuild, only after each earlier mine has a working miner and output. */
export function advanceKeeperMining(colony: Colony): void {
  if (Game.shard.name !== KEEPER_OUTPOST.shard || colony.name !== KEEPER_OUTPOST.home) return;
  for (const roomName of colony.roomNames) {
    const plan = KEEPER_ROOMS[roomName];
    if (
      !plan ||
      !("sourceOrder" in plan) ||
      isRemoteMiningPaused(roomName) ||
      !Game.rooms[roomName]
    )
      continue;
    const memory = (Memory.rooms[roomName] ??= {});
    const count = (memory.keeperSourcesUnlocked ??= 1);
    const next = plan.sourceOrder[count];
    if (!next || (colony.storage?.store.energy ?? 0) < plan.storageThreshold) continue;
    const sites = Object.values(colony.miningSites).filter(
      (site) => site.pos.roomName === roomName,
    );
    const ready = plan.sourceOrder.slice(0, count).every(({ x, y }) => {
      const site = sites.find((s) => s.pos.x === x && s.pos.y === y);
      if (!site || !canWorkKeeperSite(site.pos)) return false;
      const mine = site.overlords.mine;
      return (
        mine.container &&
        mine.miners.some(
          (miner) =>
            !miner.spawning && miner.pos.isNearTo(site.pos) && miner.getActiveBodyparts(WORK) > 0,
        )
      );
    });
    if (ready && canWorkKeeperSite(new RoomPosition(next.x, next.y, roomName))) {
      memory.keeperSourcesUnlocked = count + 1;
    }
  }
}

// A patrol crossing one outpost en route to another only covers its own room.
function isLocalPatrol(creep: Creep, roomName: string): boolean {
  const ref = creep.memory[MEM.OVERLORD];
  if (creep.memory[MEM.COLONY] !== KEEPER_OUTPOST.home || !ref?.endsWith(">sourceReaper"))
    return false;
  const flag = Game.flags[ref.slice(0, -">sourceReaper".length)];
  return (
    !!flag &&
    (flag.memory.setPos ?? flag.pos).roomName === roomName &&
    creep.getActiveBodyparts(ATTACK) > 0
  );
}

/** Open each site independently as the patrol clears it, including after a loss of vision. */
export function canWorkKeeperSite(pos: RoomPosition, screenedMelee?: Creep): boolean {
  if (!isManagedKeeperRoom(pos.roomName)) return true;
  if (isRemoteMiningPaused(pos.roomName)) return false;
  if (
    screenedMelee &&
    (pos.roomName !== KEANIUM_OUTPOST.room || screenedMelee.getActiveBodyparts(RANGED_ATTACK))
  )
    return false;
  const room = Game.rooms[pos.roomName];
  return (
    !!room &&
    getRoomCreeps(room).some(
      (creep) => isLocalPatrol(creep, room.name) && (!screenedMelee || pos.inRangeTo(creep, 5)),
    ) &&
    !getRoomInvaders(room).length &&
    !getRoomDangerousPlayerHostiles(room).some((enemy) => enemy !== screenedMelee) &&
    !getRoomFleeDefaults(room).some(
      (threat) => threat !== screenedMelee && pos.inRangeTo(threat, 5),
    )
  );
}

/** Flee the lair before it spawns, then wait outside the danger radius inside this room. */
function dodgeKeeper(miner: Zerg, room: Room, radius: number): boolean {
  const threats = getRoomFleeDefaults(room);
  if (!threats.some((threat) => miner.pos.inRangeTo(threat, radius))) return false;
  delete miner.memory._go;
  if (!miner.fatigue) {
    // Do not block the very tiles the miner must cross to escape.
    const step = Pathing.findFleePath(miner.pos, threats, {
      fleeRange: 6,
      blockExits: true,
      blockCreeps: true,
      avoidSK: false,
    }).path[0];
    if (step && !isPositionOnEdge(step)) miner.move(miner.pos.getDirectionTo(step));
  }
  return true;
}

/** Only a temporary Keeper hazard under patrol cover allows local shelter. */
export function shelterFromKeeper(site: RoomPosition, miner: Zerg): boolean {
  const room = Game.rooms[site.roomName];
  if (
    !room ||
    !isManagedKeeperRoom(site.roomName) ||
    isRemoteMiningPaused(site.roomName) ||
    miner.pos.roomName !== site.roomName ||
    miner.hits < miner.hitsMax / 2 ||
    getRoomInvaders(room).length ||
    getRoomDangerousPlayerHostiles(room).length ||
    !getRoomCreeps(room).some((unit) => isLocalPatrol(unit, room.name)) ||
    !getRoomFleeDefaults(room).some((threat) => site.inRangeTo(threat, 5))
  )
    return false;
  delete miner.memory.avoidDanger;
  dodgeKeeper(miner, room, 5);
  return true;
}

/** Called only for open sites. A light wound does not prevent working under patrol cover. */
export function avoidMiningDanger(site: RoomPosition, miner: Zerg): boolean {
  if (
    !isManagedKeeperRoom(site.roomName) ||
    miner.pos.roomName !== site.roomName ||
    miner.hits < miner.hitsMax / 2
  )
    return miner.avoidDanger({ timer: 10, dropEnergy: true });

  const room = Game.rooms[site.roomName];
  // Open sites may require passing another lair. Match the pathfinder's Keeper exclusion radius.
  if (dodgeKeeper(miner, room, 3)) return true;
  if (miner.hits === miner.hitsMax) {
    delete miner.memory.avoidDanger;
    return false;
  }

  const patrol = getRoomCreeps(room).find(
    (unit) => isLocalPatrol(unit, room.name) && unit.getActiveBodyparts(HEAL) > 0,
  );
  if (!patrol) return miner.avoidDanger({ timer: 10, dropEnergy: true });
  delete miner.memory.avoidDanger;
  // The miner meets a healthy guard already camping its own lair. Never chase a moving patrol.
  if (
    patrol.hits === patrol.hitsMax &&
    miner.pos.inRangeTo(patrol, 7) &&
    !getRoomOutpostHostiles(room).length &&
    (!miner.pos.inRangeTo(patrol, 3) || !miner.pos.isNearTo(site)) &&
    getRoomKeeperLairs(room).some(
      (lair) =>
        (lair.ticksToSpawn ?? 0) > 20 && lair.pos.isNearTo(patrol) && site.inRangeTo(lair, 5),
    )
  ) {
    if (!miner.pos.isNearTo(patrol))
      miner.goTo(patrol, {
        range: 1,
        pathOpts: { maxRooms: 1, blockExits: true, blockCreeps: true, avoidSK: true },
      });
    return true;
  }
  return false;
}

export function retreatFromKeeperSite(pos: RoomPosition, drones: Zerg[], home: string): boolean {
  if (canWorkKeeperSite(pos)) return false;
  for (const drone of drones) {
    if (!drone.spawning && !drone.safelyInRoom(home) && !shelterFromKeeper(pos, drone))
      drone.goToRoom(home);
  }
  return true;
}
