import { minBy } from "es-toolkit/compat";
import { MEM, RMEM } from "./memory/MemoryKeys";
import { getRoomPositionPrint } from "./game/RoomPosition";
import {
  getRoomBarriers,
  getRoomInvaderCore,
  getRoomPowerBanks,
  getRoomSources,
} from "./game/RoomStructures";
import {
  getRoomClaimingPlayerHostiles,
  getRoomDangerousHostiles,
  getRoomDangerousPlayerHostiles,
  getRoomDrops,
  getRoomFlags,
  getRoomInvaders,
  getRoomPrint,
  getRoomTombstones,
} from "./game/Room";
import { Colony, ColonyStage, getAllColonies, OutpostDisableReason } from "./Colony";
import { isDirective } from "./declarations/typeGuards";
import { log } from "./console/log";
import { bodyCost } from "./creepSetups/CreepSetup";
import { Roles } from "./creepSetups/setups";
import { DirectiveColonize } from "./directives/colony/colonize";
import { DirectiveOutpost } from "./directives/colony/outpost";
import { DirectiveSKOutpost } from "./directives/colony/outpostSK";
import { DirectivePoisonRoom } from "./directives/colony/poisonRoom";
import { DirectiveGuard } from "./directives/defense/guard";
import { DirectiveInvasionDefense } from "./directives/defense/invasionDefense";
import { DirectiveOutpostDefense } from "./directives/defense/outpostDefense";
import { Directive } from "./directives/Directive";
import { Notifier } from "./directives/Notifier";
import { DirectiveDepositMine } from "./directives/resource/depositMine";
import { DirectiveExtract } from "./directives/resource/extract";
import { DirectiveHarvest } from "./directives/resource/harvest";
import { DirectivePowerMine } from "./directives/resource/powerMine";
import { DirectiveBootstrap } from "./directives/situational/bootstrap";
import { DirectiveNukeResponse } from "./directives/situational/nukeResponse";
import { DirectiveTerminalEvacuateState } from "./directives/terminalState/terminalState_evacuate";
import { RoomIntel } from "./intel/RoomIntel";
import { LogisticsNetwork } from "./logistics/LogisticsNetwork";
import { Autonomy, getAutonomyLevel, Mem } from "./memory/Memory";
import { Pathing } from "./movement/Pathing";
import { Overlord } from "./overlords/Overlord";
import { profile } from "./profiler/decorator";
import { CombatPlanner } from "./strategy/CombatPlanner";
import {
  canSendHighwayCrew,
  depositScanSettings,
  isHighway,
  powerBankScanSettings,
} from "./strategy/highwayMining";
import { colonySafeModeReason } from "./strategy/colonyDefense";
import {
  advanceKeeperMining,
  canWorkKeeperSite,
  keeperSiteUnlocked,
} from "./strategy/keeperMining";
import { isRoomExpansionBlocked } from "./strategy/roomExpansionPolicy";
import { Cartographer, ROOMTYPE_CONTROLLER, ROOMTYPE_SOURCEKEEPER } from "./utilities/Cartographer";
import { isRoomTick } from "./utilities/scheduler";
import {
  canClaimAnotherRoom,
  getAllRooms,
  hasJustSpawned,
  onPublicServer,
} from "./utilities/utils";
import {
  mineralOutpost,
  isRemoteMiningPaused,
  isManagedKeeperRoom,
  KEEPER_OUTPOST,
  KEEPER_ROOMS,
  MUON,
  MY_USERNAME,
  USE_TRY_CATCH,
} from "./~settings";
import { compact, remove, sumBy } from "es-toolkit";

// export const DIRECTIVE_CHECK_FREQUENCY = 2;

interface OverseerMemory {}

const getDefaultOverseerMemory: () => OverseerMemory = () => ({});

/**
 * The Overseer object acts as a scheduler, running directives and overlords for all colonies each tick. It is also
 * in charge of starting new "processes" (directives) to respond to various situations.
 */
@profile
export class Overseer implements IOverseer {
  private directives: Directive[];
  private directivesByType: { [directiveName: string]: Directive[] };
  private directivesByRoom: { [roomName: string]: Directive[] };
  private directivesByColony: { [colonyName: string]: Directive[] };

  private overlords: Overlord[];
  private overlordsByColony: Map<string, Overlord[]>;

  private _directiveCached: boolean;
  private _overlordsCached: boolean;

  combatPlanner: CombatPlanner;
  notifier: Notifier;

  static settings = {
    outpostCheckFrequency: onPublicServer() ? 250 : 100,
    outpostDefenseFrequency: 5,
    nukeCheckFrequency: 25,
    poisonCheckFrequency: 100,
  };

  constructor() {
    Mem.wrap(Memory, "overseer", getDefaultOverseerMemory);
    this.directives = [];
    this.overlords = [];
    this.overlordsByColony = new Map();
    this._overlordsCached = false;
    this.notifier = new Notifier();
    this.combatPlanner = new CombatPlanner();
  }

  refresh() {
    Mem.wrap(Memory, "overseer", getDefaultOverseerMemory);
    this.notifier.clear();
  }

  private runOverlord(overlord: Overlord, phase: "init" | "run"): void {
    if (overlord.isSuspended) return;
    const profiling = overlord.profilingActive;
    const start = profiling ? Game.cpu.getUsed() : 0;
    if (phase === "init") overlord.preInit();
    if (USE_TRY_CATCH) {
      try {
        overlord[phase]();
      } catch (e: any) {
        e.name =
          `Caught unhandled exception at ${overlord.ref}.${phase}(): \n` + e.name + "\n" + e.stack;
        Overmind.exceptions.push(e);
      }
    } else {
      overlord[phase]();
    }
    if (profiling) overlord.memory[MEM.STATS]!.cpu += Game.cpu.getUsed() - start;
  }

  registerDirective(directive: Directive): void {
    this.directives.push(directive);
    this._directiveCached = false;
  }

  removeDirective(directive: Directive): void {
    remove(this.directives, (dir) => dir.name == directive.name);
    for (const name in directive.overlords) {
      this.removeOverlord(directive.overlords[name]);
    }
    this._directiveCached = false;
  }

  private ensureDirectivesCached(): void {
    if (!this._directiveCached) {
      this.directivesByType = Object.create(null);
      this.directivesByRoom = Object.create(null);
      this.directivesByColony = Object.create(null);
      for (const directive of this.directives) {
        (this.directivesByType[directive.directiveName] ??= []).push(directive);
        (this.directivesByRoom[directive.pos.roomName] ??= []).push(directive);
        (this.directivesByColony[directive.colony.name || "none"] ??= []).push(directive);
      }
      this._directiveCached = true;
    }
  }

  getDirectivesOfType(directiveName: string): Directive[] {
    this.ensureDirectivesCached();
    return this.directivesByType[directiveName] || [];
  }

  getDirectivesInRoom(roomName: string): Directive[] {
    this.ensureDirectivesCached();
    return this.directivesByRoom[roomName] || [];
  }

  getDirectivesForColony(colony: Colony): Directive[] {
    this.ensureDirectivesCached();
    return this.directivesByColony[colony.name] || [];
  }

  registerOverlord(overlord: Overlord): void {
    this.overlords.push(overlord);
    this._overlordsCached = false;
  }

  private removeOverlord(overlord: Overlord): void {
    remove(this.overlords, (o) => o.ref == overlord.ref);
    this._overlordsCached = false;
  }

  private ensureOverlordsCached(): void {
    if (!this._overlordsCached) {
      this.overlords.sort((o1, o2) => o1.priority - o2.priority);
      // Map.groupBy preserves the priority order within each colony.
      this.overlordsByColony = Map.groupBy(this.overlords, (overlord) => overlord.colony.name);
      this._overlordsCached = true;
    }
  }

  getOverlordsForColony(colony: Colony): Overlord[] {
    return this.overlordsByColony.get(colony.name) || [];
  }

  // Initialization ==================================================================================================

  private registerLogisticsRequests(colony: Colony): void {
    // Register logistics requests for all dropped resources and tombstones
    for (const room of colony.rooms) {
      if (mineralOutpost(room.name)) continue; // Dedicated carrier also collects loose minerals.
      // Pick up all nontrivial dropped resources
      const drops = getRoomDrops(room);
      for (const resourceType in drops) {
        for (const drop of drops[resourceType]) {
          if (
            drop.resourceType === RESOURCE_ENERGY &&
            drop.amount <= LogisticsNetwork.settings.droppedEnergyThreshold
          )
            continue;
          // A designated early-game stockpile is an intentional drop. Other input requests
          // (e.g. a tower refilling) must not suppress collection throughout the colony.
          if (
            colony.logisticsNetwork.requests.some(
              (request) =>
                request.mine?.drop === drop ||
                (request.amount > 0 &&
                  request.resourceType === drop.resourceType &&
                  isDirective(request.target) &&
                  drop.pos.isEqualTo(request.target.pos)),
            )
          )
            continue;
          colony.logisticsNetwork.requestOutput(drop, { resourceType: drop.resourceType });
        }
      }
    }
    this.registerTombstoneRequests(colony, colony.tombstones);

    // A haul order and its route can extend beyond the colony's outposts.
    const haulRooms = new Set<Room>();
    for (const creep of colony.getCreepsByRole(Roles.transport)) haulRooms.add(creep.room);
    for (const order of this.getDirectivesOfType("haul")) {
      if (order.colony === colony && order.room && !order.overlords.haul.isSuspended)
        haulRooms.add(order.room);
    }
    for (const room of haulRooms) {
      if (!Overmind.colonyMap[room.name]) {
        this.registerTombstoneRequests(colony, getRoomTombstones(room), true);
      }
    }
  }

  private registerTombstoneRequests(
    colony: Colony,
    tombstones: Tombstone[],
    transportOnly = false,
  ) {
    for (const tombstone of tombstones) {
      if (mineralOutpost(tombstone.pos.roomName)) continue;
      const stored = tombstone.store.getUsedCapacity();
      if (!stored || (colony.bunker && tombstone.pos.isEqualTo(colony.bunker.anchor))) continue;
      // The hatchery's role prefix survives cleanup of the deceased creep's memory.
      const creep = tombstone.creep;
      const lostCargo = creep.my && creep.name.startsWith(`${Roles.transport}_`);
      if (
        lostCargo ||
        (!transportOnly &&
          (stored > LogisticsNetwork.settings.droppedEnergyThreshold ||
            stored > tombstone.store.energy))
      ) {
        colony.logisticsNetwork.requestOutput(tombstone, {
          resourceType: "all",
          multiplier: lostCargo ? 2 : 1,
        });
      }
    }
  }

  init(): void {
    // Supported colonies react before workers and spawning, including before their first spawn.
    for (const colony of getAllColonies()) {
      if (colony.memory.colonyDefense?.enabled) this.handleSafeMode(colony);
    }
    this.ensureDirectivesCached();
    this.ensureOverlordsCached();

    // Initialize directives
    for (const directive of this.directives) {
      directive.init();
    }

    for (const overlord of this.overlords) this.runOverlord(overlord, "init");

    // Register cleanup requests to logistics network
    for (const colony of getAllColonies()) {
      this.registerLogisticsRequests(colony);
    }
  }

  // Run phase methods ===============================================================================================

  private placeKeeperOutpost(): void {
    const { shard, home } = KEEPER_OUTPOST;
    if (Game.shard.name !== shard || !(Overmind.colonies[home]?.level >= 7)) return;
    for (const room of Object.keys(KEEPER_ROOMS)) {
      if (isRemoteMiningPaused(room) || DirectiveSKOutpost.isPresent(room)) continue;
      const site = mineralOutpost(room);
      const pos = site
        ? new RoomPosition(site.mineral.x, site.mineral.y, room)
        : Pathing.findPathablePosition(room);
      DirectiveSKOutpost.createIfNotPresent(pos, "room", {
        memory: { [MEM.COLONY]: home },
      });
    }
  }

  private placeHarvestingDirectives(colony: Colony) {
    advanceKeeperMining(colony);
    for (const source of colony.sources) {
      if (keeperSiteUnlocked(source.pos) && canWorkKeeperSite(source.pos))
        DirectiveHarvest.createIfNotPresent(source.pos, "pos");
    }
    if (colony.controller.level >= 6 && colony.terminal) {
      for (const extractor of colony.extractors) {
        if (keeperSiteUnlocked(extractor.pos, true) && canWorkKeeperSite(extractor.pos))
          DirectiveExtract.createIfNotPresent(extractor.pos, "pos");
      }
    }
  }

  private handleBootstrapping(colony: Colony) {
    // Bootstrap directive: in the event of catastrophic room crash, enter emergency spawn mode.
    // Doesn't apply to incubating colonies.
    if (!colony.state.isIncubating) {
      const noQueen = colony.getCreepsByRole(Roles.queen).length == 0;
      if (noQueen && colony.hatchery && !colony.spawnGroup) {
        const setup = colony.hatchery.overlord.queenSetup;
        const energyToMakeQueen = bodyCost(setup.generateBody(colony.room.energyCapacityAvailable));
        if (colony.room.energyAvailable < energyToMakeQueen || hasJustSpawned()) {
          const result = DirectiveBootstrap.createIfNotPresent(colony.hatchery.pos, "pos");
          if (typeof result == "string" || result == OK) {
            // successfully made flag
            colony.hatchery.settings.suppressSpawning = true;
          }
        }
      }
    }
  }

  private handleOutpostDefense(colony: Colony) {
    // TODO: plug in threatLevel infra
    // Guard directive: defend your outposts and all rooms of colonies that you are incubating
    for (const room of colony.outposts) {
      if (!isRoomTick(room.name, Overseer.settings.outpostDefenseFrequency)) continue;
      if (!colony.isRoomActive(room.name)) {
        continue;
      }
      // Handle player defense
      if (
        getRoomDangerousPlayerHostiles(room).length > 0 ||
        getRoomClaimingPlayerHostiles(room).length > 0
      ) {
        DirectiveOutpostDefense.createIfNotPresent(Pathing.findPathablePosition(room.name), "room");
      }
      // Handle NPC invasion directives
      else if (Cartographer.roomType(room.name) != ROOMTYPE_SOURCEKEEPER) {
        // SK rooms can fend for themselves
        if (getRoomInvaders(room).length > 0 || getRoomInvaderCore(room)?.level == 0) {
          const defenseDirectives = [
            ...DirectiveGuard.find(getRoomFlags(room)),
            ...DirectiveOutpostDefense.find(getRoomFlags(room)),
          ];
          if (defenseDirectives.length == 0) {
            const placePos = (getRoomInvaders(room)[0] || getRoomInvaderCore(room)).pos;
            DirectiveGuard.create(placePos);
          }
        }
      }
    }
  }

  // private handleStrongholds(colony: Colony) {
  // 	if (Game.time % 57 == 0) {
  // 		for (const room of colony.outposts) {
  // 			if (room.invaderCore) {
  // 				log.alert(`Found core in ${room.name} with ${room.invaderCore} level ${room.invaderCore.level}`);
  // 				if (room.invaderCore.level == 0) {
  // 					DirectiveModularDismantle.createIfNotPresent(room.invaderCore.pos, 'pos');
  // 				}
  // 				// else if (room.invaderCore.level <= 4 && room.invaderCore.ticksToDeploy) {
  // 				// 	res = DirectiveStronghold.createIfNotPresent(room.invaderCore.pos, 'room');
  // 				// 	if (!!res) {
  // 				// 		log.notify(`Creating inactiveStronghold clearing ranged attacker in room ${room.name}`);
  // 				// 	}
  // 				// }
  // 			}
  // 		}
  // 	}
  // }

  private handleColonyInvasions(colony: Colony, checkPersistent = false) {
    // See if invasion is big enough to warrant creep defenses
    if (
      (!colony.room.isSafe && colony.room.threatLevel > 0.25) ||
      (colony.memory.colonyDefense?.enabled &&
        getRoomClaimingPlayerHostiles(colony.room).length > 0)
    ) {
      if (checkPersistent) {
        // Place defensive directive after hostiles have been present for a long enough time
        const safetyData = RoomIntel.getSafetyData(colony.room.name);
        const invasionIsPersistent = safetyData.unsafeFor > 20;
        if (invasionIsPersistent) {
          DirectiveInvasionDefense.createIfNotPresent(colony.controller.pos, "room");
        }
      } else {
        DirectiveInvasionDefense.createIfNotPresent(colony.controller.pos, "room");
      }
    }
  }

  private handleNukeResponse(colony: Colony) {
    // Place nuke response directive if there is a nuke present in colony room
    if (colony.room && colony.level >= DirectiveNukeResponse.requiredRCL) {
      for (const nuke of colony.room.find(FIND_NUKES)) {
        DirectiveNukeResponse.createIfNotPresent(nuke.pos, "pos");
      }
    }
  }

  /** One observer sighting can reveal either kind of highway resource for only a single tick. */
  private handleHighwayMining(colonies: Colony[]) {
    const power = powerBankScanSettings();
    const deposits = depositScanSettings();
    if (!power && !deposits) return;
    let drilling: Set<string> | undefined;
    let collecting: Set<string> | undefined;
    for (const room of getAllRooms()) {
      if (!isHighway(room.name)) continue;
      if (power) {
        for (const bank of getRoomPowerBanks(room)) {
          if (
            bank.power < power.minPower ||
            DirectivePowerMine.isPresent(bank.pos) ||
            getRoomDangerousHostiles(room).length
          )
            continue;
          drilling ??= new Set(
            this.getDirectivesOfType(DirectivePowerMine.directiveName).map((d) => d.colony.name),
          );
          this.dispatchHighwayMine(colonies, drilling, bank, power.maxRange, DirectivePowerMine);
        }
      }
      if (deposits) {
        for (const deposit of room.find(FIND_DEPOSITS)) {
          if (
            deposit.lastCooldown > deposits.maxCooldown ||
            DirectiveDepositMine.isPresent(deposit.pos) ||
            getRoomDangerousHostiles(room).length
          )
            continue;
          collecting ??= new Set(
            this.getDirectivesOfType(DirectiveDepositMine.directiveName).map((d) => d.colony.name),
          );
          this.dispatchHighwayMine(
            colonies,
            collecting,
            deposit,
            deposits.maxRange,
            DirectiveDepositMine,
          );
        }
      }
    }
  }

  private dispatchHighwayMine<
    T extends StructurePowerBank | Deposit,
    Plan extends { tier: number },
  >(
    colonies: Colony[],
    busy: Set<string>,
    site: T,
    maxRange: number,
    directive: {
      canCollect?(colony: Colony, site: T): boolean;
      plan(colony: Colony, site: T, travel: number): Plan | undefined;
      start(colony: Colony, site: T, travel: number, plan: Plan): boolean;
    },
  ) {
    let best: { home: Colony; travel: number; plan: Plan } | undefined;
    for (const colony of colonies) {
      if (
        busy.has(colony.name) ||
        !canSendHighwayCrew(colony) ||
        (directive.canCollect && !directive.canCollect(colony, site)) ||
        Game.map.getRoomLinearDistance(colony.name, site.pos.roomName) > maxRange
      )
        continue;
      const route = Game.map.findRoute(colony.name, site.pos.roomName);
      if (route === ERR_NO_PATH || route.length > maxRange) continue;
      const travel = Pathing.distance(colony.pos, site.pos);
      if (travel == null || (best?.plan.tier === 0 && best.travel <= travel)) continue;
      const plan = directive.plan(colony, site, travel);
      if (!plan) continue;
      // Prefer an unboosted crew, then the lowest feasible tier, then the shortest route.
      if (
        !best ||
        plan.tier < best.plan.tier ||
        (plan.tier === best.plan.tier && travel < best.travel)
      ) {
        best = { home: colony, travel, plan };
      }
    }
    // Reserve the colony as soon as createFlag succeeds. The flag becomes visible next tick.
    if (best && directive.start(best.home, site, best.travel, best.plan)) busy.add(best.home.name);
  }

  private computePossibleOutposts(colony: Colony, depth = 3): string[] {
    return Cartographer.findRoomsInRange(colony.room.name, depth).filter((roomName) => {
      if (Cartographer.roomType(roomName) != ROOMTYPE_CONTROLLER) {
        return false;
      }
      const alreadyAnOutpost = Overmind.cache.outpostFlags.some(
        (flag) => (flag.memory.setPos || flag.pos).roomName == roomName,
      );
      const alreadyAColony = !!Overmind.colonies[roomName];
      if (alreadyAColony || alreadyAnOutpost) {
        return false;
      }
      const alreadyOwned = RoomIntel.roomOwnedBy(roomName);
      const alreadyReserved = RoomIntel.roomReservedBy(roomName);
      const isBlocked = isRoomExpansionBlocked(roomName);
      if (isBlocked) {
        // Game.notify("Room " + roomName + " is blocked, not expanding there.");
      }
      const disregardReservations = !onPublicServer() || MY_USERNAME == MUON;
      if (alreadyOwned || (alreadyReserved && !disregardReservations) || isBlocked) {
        return false;
      }
      const neighboringRooms = Object.values(Game.map.describeExits(roomName) ?? {}) as string[];
      const isReachableFromColony = neighboringRooms.some((r) => colony.roomNames.includes(r));
      return isReachableFromColony && RoomIntel.isRoomAccessible(roomName);
    });
  }

  private handleNewOutposts(colony: Colony) {
    // Give the SK mines time to open before automatically adding more outposts.
    for (const roomName of colony.roomNames) {
      if (!isManagedKeeperRoom(roomName) || mineralOutpost(roomName)) continue;
      const room = Game.rooms[roomName];
      if (!room) return;
      const staffed = Object.values(colony.miningSites).filter(
        (site) => site.pos.roomName === room.name && site.overlords.mine.miners.length > 0,
      );
      if (staffed.length < getRoomSources(room).length) return;
    }
    // TODO: rewrite to include suspension?
    const numSources = sumBy(colony.roomNames, (roomName) =>
      !mineralOutpost(roomName) && Memory.rooms[roomName]?.[RMEM.SOURCES]
        ? Memory.rooms[roomName][RMEM.SOURCES]!.length
        : 0,
    );
    const numRemotes = numSources - getRoomSources(colony.room).length;
    let neededRemotes = Colony.settings.remoteSourcesByLevel[colony.level];
    if (getAllColonies().length <= 2) {
      neededRemotes = Math.floor(neededRemotes * 1.5);
    }
    if (numRemotes < neededRemotes) {
      const possibleOutposts = this.computePossibleOutposts(colony).filter(
        (room) => !isRemoteMiningPaused(room),
      );

      const origin = colony.pos;
      const bestOutpost = minBy(possibleOutposts, function (outpostName) {
        const sourceInfo = RoomIntel.getSourceInfo(outpostName);
        if (!sourceInfo) return undefined;
        const sourceDistances = sourceInfo.map((src) => Pathing.distance(origin, src.pos));
        if (
          sourceDistances.some(
            (dist) => dist == undefined || dist > Colony.settings.maxSourceDistance,
          )
        ) {
          return undefined;
        }
        return sumBy(sourceDistances, (distance) => distance!) / sourceDistances.length;
      });

      if (bestOutpost) {
        const pos = Pathing.findPathablePosition(bestOutpost);
        log.info(
          `Colony ${getRoomPrint(colony.room)} now remote mining from ${getRoomPositionPrint(pos)}`,
        );
        DirectiveOutpost.createIfNotPresent(pos, "room", { memory: { [MEM.COLONY]: colony.name } });
      }
    }
  }

  private handleAutoPoisoning() {
    // Can only have a max number of concurrent poisons at a time
    const poisonDirectives = this.directivesByType[DirectivePoisonRoom.directiveName] || [];
    if (poisonDirectives.length >= Memory.settings.autoPoison.maxConcurrent) {
      return;
    }
    // Find a room to poison
    for (const room of getAllRooms()) {
      if (!isRoomTick(room.name, Overseer.settings.poisonCheckFrequency, 3)) continue;
      if (DirectivePoisonRoom.canAutoPoison(room)) {
        const controller = room.controller!;
        const maxRange = Memory.settings.autoPoison.maxRange;
        if (!DirectivePoisonRoom.isPresent(controller.pos)) {
          // See if you can poison a room
          const colonies = getAllColonies().filter(
            (colony) =>
              colony.level >= DirectivePoisonRoom.requiredRCL &&
              Game.map.getRoomLinearDistance(room.name, colony.room.name) <= maxRange,
          );
          for (const colony of colonies) {
            const route = Game.map.findRoute(colony.room, room);
            if (route != ERR_NO_PATH && route.length <= maxRange) {
              log.notify(`Poisoning room ${getRoomPrint(room)}`);
              DirectivePoisonRoom.create(controller.pos);
              return;
            }
          }
        }
      }
    }
  }

  /**
   * Place directives to respond to various conditions
   */
  private placeDirectives(): void {
    const allColonies = getAllColonies();

    if (LATEST_BUILD_TICK == Game.time) {
      this.placeKeeperOutpost();
      allColonies.forEach((colony) => this.placeHarvestingDirectives(colony));
    }

    allColonies.forEach((colony) => this.handleBootstrapping(colony));

    allColonies.forEach((colony) => this.handleOutpostDefense(colony));

    // _.forEach(allColonies, colony => this.handleStrongholds(colony));

    allColonies.forEach((colony) => this.handleColonyInvasions(colony));

    for (const colony of allColonies) {
      if (isRoomTick(colony.name, Overseer.settings.nukeCheckFrequency, 1)) {
        this.handleNukeResponse(colony);
      }
      if (isRoomTick(colony.name, 100, 2)) {
        this.handleUnkillableStrongholds(colony);
      }
    }

    this.handleHighwayMining(allColonies);

    if (Memory.settings.autoPoison.enabled && canClaimAnotherRoom() && Game.cpu.bucket > 9500) {
      this.handleAutoPoisoning();
    }

    if (getAutonomyLevel() > Autonomy.Manual) {
      allColonies.forEach((colony) => {
        if (isRoomTick(colony.name, Overseer.settings.outpostCheckFrequency, 5)) {
          this.handleNewOutposts(colony);
        }
        // Place pioneer directives in case the colony doesn't have a spawn for some reason
        if (isRoomTick(colony.name, 25, 6) && colony.spawns.length == 0) {
          // verify that there are no spawns (not just a caching glitch)
          if (colony.room.find(FIND_MY_SPAWNS).length == 0) {
            const pos = Pathing.findPathablePosition(colony.room.name);
            DirectiveColonize.createIfNotPresent(pos, "room");
          }
        }
      });
    }
  }

  // Harass Response =================================================================================================

  private handleUnkillableStrongholds(colony: Colony): void {
    const suspensionDuration = 5000;

    for (const room of colony.outposts) {
      const invaderCore = getRoomInvaderCore(room);
      if (
        Cartographer.roomType(room.name) == ROOMTYPE_SOURCEKEEPER &&
        invaderCore &&
        invaderCore.level > 3
      ) {
        const roomDirectives = Directive.find(getRoomFlags(room));

        for (const directive of roomDirectives) {
          for (const name in directive.overlords) {
            directive.overlords[name].suspendFor(suspensionDuration);
          }
        }
        if (colony.isRoomActive(room.name)) {
          log.notify(`Disabling outpost ${getRoomPrint(room)} due to Stronghold presence`);
        }
        colony.suspendOutpost(
          room.name,
          OutpostDisableReason.inactiveStronghold,
          suspensionDuration,
        );
      }
    }
  }

  // Safe mode condition =============================================================================================

  private handleSafeMode(colony: Colony): void {
    if (colony.memory.colonyDefense?.enabled) {
      const policy = colony.memory.colonyDefense;
      if (policy.lastSafeModeAttempt == Game.time || !colonySafeModeReason(colony)) return;
      policy.lastSafeModeAttempt = Game.time;
      policy.lastSafeModeResult = colony.controller.activateSafeMode();
      return;
    }
    if (colony.stage == ColonyStage.Larva && onPublicServer()) {
      return;
    }
    // Safe mode activates when there are dangerous player hostiles that can reach the spawn
    const criticalStructures = compact([
      ...colony.spawns,
      colony.storage,
      colony.terminal,
    ]) as Structure[];
    for (const structure of criticalStructures) {
      if (
        structure.hits < structure.hitsMax &&
        structure.pos.findInRange(getRoomDangerousPlayerHostiles(colony.room), 2).length > 0
      ) {
        const ret = colony.controller.activateSafeMode();
        if (ret != OK && !colony.controller.safeMode) {
          if (colony.terminal) {
            DirectiveTerminalEvacuateState.createIfNotPresent(colony.terminal.pos, "room");
          }
        } else {
          return;
        }
      }
    }
    const firstHostile = getRoomDangerousPlayerHostiles(colony.room)[0];
    if (firstHostile && colony.spawns[0]) {
      const barriers = getRoomBarriers(colony.room).map((barrier) => barrier.pos);
      if (Pathing.isReachable(firstHostile.pos, colony.spawns[0].pos, barriers)) {
        const ret = colony.controller.activateSafeMode();
        if (ret != OK && !colony.controller.safeMode) {
          if (colony.terminal) {
            DirectiveTerminalEvacuateState.createIfNotPresent(colony.terminal.pos, "room");
          }
        } else {
          return;
        }
      }
    }
  }

  // Operation =======================================================================================================

  run(): void {
    for (const directive of this.directives) {
      directive.run();
    }
    for (const overlord of this.overlords) this.runOverlord(overlord, "run");
    for (const colony of getAllColonies()) {
      this.handleSafeMode(colony);
    }

    this.placeDirectives();
  }
}
