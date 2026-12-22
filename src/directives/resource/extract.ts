import { MEM } from "../../memory/MemoryKeys";
import { isRoomMine } from "../../game/Room";
import { log } from "../../console/log";
import { ExtractorOverlord } from "../../overlords/mining/extractor";
import { RotatingMineralOverlord } from "../../overlords/mining/mineralRotation";
import { mineralOutpost, KEANIUM_OUTPOST } from "../../~settings";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { profile } from "../../profiler/decorator";
import { Directive } from "../Directive";

/**
 * Mineral extraction directive. Spawns extraction creeps to operate extractors in owned or source keeper rooms
 */
@profile
export class DirectiveExtract extends Directive {
  static directiveName = "extract";
  static color = COLOR_YELLOW;
  static secondaryColor = COLOR_CYAN;

  overlords: {
    extract: ExtractorOverlord;
  };

  constructor(flag: Flag) {
    super(flag);
    // The route to K crosses an unowned transit room outside the colony road plan.
    if (this.colony && mineralOutpost(this.pos.roomName) !== KEANIUM_OUTPOST) {
      this.colony.destinations.push({ pos: this.pos, order: this.memory[MEM.TICK] || Game.time });
    }
  }

  spawnMoarOverlords() {
    let priority: number;
    if (this.room && isRoomMine(this.room)) {
      if (this.colony.level == 8) {
        priority = OverlordPriority.ownedRoom.mineralRCL8;
      } else {
        priority = OverlordPriority.ownedRoom.mineral;
      }
    } else {
      priority = OverlordPriority.remoteSKRoom.mineral;
    }
    this.overlords.extract = mineralOutpost(this.pos.roomName)
      ? new RotatingMineralOverlord(this, OverlordPriority.remoteSKRoom.firstMineral)
      : new ExtractorOverlord(this, priority);
  }

  init() {}

  run() {
    if (this.colony.level < 6) {
      log.notify(`Removing extraction directive in ${this.pos.roomName}: room RCL insufficient.`);
      this.remove();
    } else if (!this.colony.terminal) {
      log.notify(
        `Removing extraction directive in ${this.pos.roomName}: room is missing terminal.`,
      );
      this.remove();
    }
  }
}
