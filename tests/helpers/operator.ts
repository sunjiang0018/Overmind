import vm from "node:vm";
import { createStore } from "./store";
import type { TestScope } from "./types";

/** Run the real flag initializer. Tests supply the next tick's snapshots after each intent. */
export function bindOperator(context: vm.Context, colony: TestScope, name = "Operator1") {
  const { Game, Overmind } = context;
  const { room } = colony;
  const pos = new context.RoomPosition(24, 24, room.name);
  room.controller ??= { id: "controller", pos, my: true, isPowerEnabled: true };
  colony.flags ??= [];
  Overmind.colonies[room.name] = colony;
  Overmind.colonyMap[room.name] = room.name;
  const flag: TestScope = (Game.flags[name] = {
    name,
    pos,
    room,
    memory: {},
    color: context.COLOR_CYAN,
    secondaryColor: context.COLOR_PURPLE,
  });
  const actions: unknown[][] = [];
  const intent =
    (action: string) =>
    (...args: unknown[]) => {
      actions.push([action, ...args]);
      return context.OK;
    };
  const creep: TestScope = (Game.powerCreeps[name] = {
    name,
    pos,
    room,
    my: true,
    ticksToLive: 4000,
    shard: Game.shard.name,
    store: createStore({}, 500),
    powers: {},
    spawn: intent("spawn"),
    renew: intent("renew"),
    moveTo: (target: TestScope, options: TestScope) => intent("move")(target, options.range),
    enableRoom: intent("enable"),
    usePower: intent("use"),
    withdraw: intent("withdraw"),
    transfer: intent("transfer"),
  });
  const directive = vm.runInContext("DirectiveWrapper", context)(flag);
  return { flag, creep, directive, actions };
}
