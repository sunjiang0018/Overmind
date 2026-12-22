import { MEM } from "../memory/MemoryKeys";
import { DirectiveOutpost } from "../directives/colony/outpost";
import { DirectiveSKOutpost } from "../directives/colony/outpostSK";
import { profile } from "../profiler/decorator";

/**
 * GameCache does initial low-level preprocessing before each tick is run
 */
@profile
export class GameCache implements ICache {
  overlords: { [overlord: string]: { [roleName: string]: string[] } };
  creepsByColony: { [colonyName: string]: Creep[] | undefined };
  targets: { [ref: string]: string[] };
  outpostFlags: Flag[];

  constructor() {
    this.overlords = {};
    this.creepsByColony = {};
    this.targets = {};
    this.outpostFlags = Object.values(Game.flags ?? {}).filter(
      (flag) => DirectiveOutpost.filter(flag) || DirectiveSKOutpost.filter(flag),
    );
  }

  build() {
    this.refresh();
  }

  refresh() {
    // Index all three views in one pass. Names and task references may be arbitrary strings.
    this.creepsByColony = Object.create(null);
    this.overlords = Object.create(null);
    this.targets = Object.create(null);
    for (const name in Game.creeps) {
      const creep = Game.creeps[name];
      const memory = creep.memory;
      const colony = String(memory[MEM.COLONY]);
      (this.creepsByColony[colony] ??= []).push(creep);

      const ref = String(memory[MEM.OVERLORD]);
      const roles: Record<string, string[]> = (this.overlords[ref] ??= Object.create(null));
      (roles[memory.role] ??= []).push(name);

      for (let task = memory.task; task; task = task._parent) {
        (this.targets[task._target.ref] ??= []).push(creep.name);
      }
    }
  }
}
