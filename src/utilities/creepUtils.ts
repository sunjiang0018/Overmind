import { compact, countBy, uniq, zipObject } from "es-toolkit";

/** Lists boosts in first-occurrence order. */
export function getBodyBoosts(body: BodyPartDefinition[]): ResourceConstant[] {
  return uniq(compact(body.map((part) => part.boost as ResourceConstant | undefined)));
}

/** Builds the ordinary-object name lookup used during creep synchronization. */
export function getNameLookup(units: { name: string }[] | null | undefined): {
  [name: string]: boolean;
} {
  const names = (units ?? []).map((unit) => unit.name);
  return zipObject(
    names,
    names.map(() => true),
  );
}

// TODO should probably live in combat intell or something similar
// Does not account for range, just total of body parts
export function calculateFormationStrength(creeps: Creep[]): Record<BodyPartConstant, number> {
  const tally: Record<BodyPartConstant, number> = {
    move: 0,
    work: 0,
    carry: 0,
    attack: 0,
    ranged_attack: 0,
    tough: 0,
    heal: 0,
    claim: 0,
  };

  creeps.forEach(function (unit) {
    const individualTally = calculateBodyPotential(unit.body);
    for (const bodyType in individualTally) {
      const type = bodyType as BodyPartConstant;
      tally[type] += individualTally[type];
    }
  });
  return tally;
}

export function calculateBodyPotential(
  body: BodyPartDefinition[],
): Record<BodyPartConstant, number> {
  const tally: Record<BodyPartConstant, number> = {
    move: 0,
    work: 0,
    carry: 0,
    attack: 0,
    ranged_attack: 0,
    tough: 0,
    heal: 0,
    claim: 0,
  };
  return Object.assign(
    tally,
    countBy(body, (part) => part.type),
  );
}
