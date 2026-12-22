import { getRoomCreeps, getRoomOutpostHostiles } from "../../game/Room";
import { OutpostDefenseOverlord } from "../../overlords/defense/outpostDefense";
import { profile } from "../../profiler/decorator";
import { Directive } from "../Directive";
import { NotifierPriority } from "../Notifier";

interface DirectiveInvasionDefenseMemory extends FlagMemory {
  persistent?: boolean;
  idlePos?: Coord;
  controllerGuard?: boolean;
  created: number;
  safeSince?: number;
}

/**
 * Defend an outpost against an incoming player invasion
 */
@profile
export class DirectiveOutpostDefense extends Directive {
  static directiveName = "outpostDefense";
  static color = COLOR_BLUE;
  static secondaryColor = COLOR_RED;

  overlords: { outpostDefense: OutpostDefenseOverlord };
  memory: DirectiveInvasionDefenseMemory;
  room: Room | undefined;

  constructor(flag: Flag) {
    super(flag);
  }

  spawnMoarOverlords() {
    this.overlords.outpostDefense = new OutpostDefenseOverlord(this);
  }

  init(): void {
    const numHostiles: string = this.room
      ? getRoomOutpostHostiles(this.room).length.toString()
      : "???";
    this.alert(`Outpost defense (hostiles: ${numHostiles})`, NotifierPriority.High);
  }

  run(): void {
    if (!this.room || getRoomOutpostHostiles(this.room).length > 0) {
      this.memory.safeSince = Game.time;
      return;
    }
    this.memory.safeSince ??= Game.time;
    if (
      this.memory.persistent ||
      Game.time - this.memory.safeSince <= 100 ||
      getRoomCreeps(this.room).some((creep) => creep.hits < creep.hitsMax)
    )
      return;

    // Hand the returning squad to DefaultOverlord after the flag disappears, including units in transit.
    if (this.remove() !== OK) return;
    const squad = this.overlords.outpostDefense.getAllCombatZerg();
    for (const defender of squad) {
      defender.memory.colonyRetreatRoom = this.colony.name;
      delete defender.memory._go;
    }
    if (squad.length) Overmind.shouldBuild = true;
  }
}
