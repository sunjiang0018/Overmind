import {
  getRoomPositionPrint,
  roomPositionGetPositionsInRange,
  roomPositionLookForStructure,
} from "../../game/RoomPosition";
import { log } from "../../console/log";
import { profile } from "../../profiler/decorator";
import { insideBunkerBounds } from "../../roomPlanner/layouts/bunker";
import { Directive } from "../Directive";
import { NotifierPriority } from "../Notifier";

/**
 * Nuke response: automatically over-fortify ramparts to withstand an incoming nuclear strike
 */
@profile
export class DirectiveNukeResponse extends Directive {
  static directiveName = "nukeResponse";
  static color = COLOR_ORANGE;
  static secondaryColor = COLOR_BLUE;

  static requiredRCL = 6;

  nukes: Nuke[];
  room: Room;

  constructor(flag: Flag) {
    super(
      flag,
      (colony) =>
        colony.name == Directive.getPos(flag).roomName &&
        colony.level >= DirectiveNukeResponse.requiredRCL,
    );
    this.refresh();
  }

  refresh() {
    super.refresh();
    this.nukes = this.room.find(FIND_NUKES);
    if (this.nukes.length > 0) {
      this.colony.state.isBeingNuked = true;
    }
  }

  spawnMoarOverlords() {}

  init(): void {
    for (const nuke of this.nukes) {
      this.alert(`Nuclear impact in ${nuke.timeToLand}`, NotifierPriority.Critical);
    }
  }

  /**
   * Returns whether a position should be reinforced or not
   */
  static shouldReinforceLocation(pos: RoomPosition): boolean {
    const dontReinforce: StructureConstant[] = [STRUCTURE_ROAD, STRUCTURE_RAMPART, STRUCTURE_WALL];
    const colony = Overmind.colonies[pos.roomName];
    if (colony && insideBunkerBounds(pos, colony, 8)) return false;
    if (colony && colony.assets.energy < 200000) {
      dontReinforce.push(STRUCTURE_EXTENSION);
    }
    return (
      pos.lookFor(LOOK_STRUCTURES).filter((s) => !dontReinforce.includes(s.structureType)).length >
      0
    );
  }

  run(): void {
    // Build ramparts at all positions affected by nukes with structures on them
    if (Game.time % 50 == 0) {
      if (this.nukes.length > 0) {
        for (const nuke of this.nukes) {
          const rampartPositions = roomPositionGetPositionsInRange(nuke.pos, 2).filter((pos) =>
            DirectiveNukeResponse.shouldReinforceLocation(pos),
          );
          for (const pos of rampartPositions) {
            // Build a rampart if there isn't one already
            if (!roomPositionLookForStructure(pos, STRUCTURE_RAMPART)) {
              pos.createConstructionSite(STRUCTURE_RAMPART);
            }
          }
          log.alert(
            `Incoming nuke at ${getRoomPositionPrint(nuke.pos)}! Time until impact: ${nuke.timeToLand}`,
          );
        }
      } else {
        // Remove once nuke is gone
        this.remove();
      }
    }
  }
}
