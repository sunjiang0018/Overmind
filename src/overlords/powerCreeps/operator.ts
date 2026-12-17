import { MEM } from "../../memory/MemoryKeys";
import { DirectiveBaseOperator } from "../../directives/powerCreeps/baseOperator";
import { OverlordPriority } from "../../priorities/priorities_overlords";
import { PowerOverlord, PowerOverlordMemory } from "../PowerOverlord";

interface OperatorOverlordMemory extends PowerOverlordMemory {}

const getDefaultOperatorOverlordMemory: () => OperatorOverlordMemory = () => ({
  [MEM.TICK]: Game.time,
});

export class OperatorOverlord extends PowerOverlord {
  constructor(directive: DirectiveBaseOperator, priority = OverlordPriority.powerCreeps.default) {
    super(directive, "operator", priority, getDefaultOperatorOverlordMemory);
    this.powerZerg("baseOperator");
  }

  init(): void {}

  run(): void {}
}
