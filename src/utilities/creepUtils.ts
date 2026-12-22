/** Lists boosts in first-occurrence order. */
export function getBodyBoosts(body: BodyPartDefinition[]): ResourceConstant[] {
  const boosts = new Set<ResourceConstant>();
  for (const part of body) {
    if (part.boost) boosts.add(part.boost as ResourceConstant);
  }
  return Array.from(boosts);
}

/** Resolve the role index against the current tick's engine objects. */
export function resolveAssignments<T>(
  assignments: Record<string, string[]> | undefined,
  registry: Record<string, T>,
): Record<string, T[]> {
  const groups: Record<string, T[]> = Object.create(null);
  for (const role in assignments) {
    const units: T[] = [];
    for (const name of assignments[role]) units.push(registry[name]);
    groups[role] = units;
  }
  return groups;
}

/** Keep the live array and its existing wrappers in order, appending new assignments. */
export function synchronizeUnits<Unit extends { name: string }, Wrapper extends { name: string }>(
  wrappers: Wrapper[],
  units: Unit[] | undefined,
  wrap: (unit: Unit) => Wrapper | undefined,
): void {
  if (!units?.length) {
    wrappers.length = 0;
    return;
  }
  if (!wrappers.length) {
    for (const unit of units) {
      const wrapper = wrap(unit);
      if (wrapper) wrappers.push(wrapper);
    }
    return;
  }
  if (wrappers.length === units.length) {
    let i = 0;
    while (i < units.length && wrappers[i].name === units[i].name) i++;
    if (i === units.length) return;
  }

  const existing = new Set<string>();
  const assigned = new Set<string>();
  for (const wrapper of wrappers) existing.add(wrapper.name);
  for (const unit of units) {
    assigned.add(unit.name);
    if (!existing.has(unit.name)) {
      const wrapper = wrap(unit);
      if (wrapper) wrappers.push(wrapper);
    }
  }
  if (!existing.isSubsetOf(assigned)) {
    let kept = 0;
    for (const wrapper of wrappers) {
      if (assigned.has(wrapper.name)) wrappers[kept++] = wrapper;
    }
    wrappers.length = kept;
  }
}

/** Count all parts, including damaged parts, independently of their current hits. */
export function calculateFormationStrength(creeps: Creep[]): Record<BodyPartConstant, number> {
  const tally = emptyBodyCounts();
  for (const unit of creeps) {
    for (const part of unit.body) tally[part.type]++;
  }
  return tally;
}

function emptyBodyCounts(): Record<BodyPartConstant, number> {
  return { move: 0, work: 0, carry: 0, attack: 0, ranged_attack: 0, tough: 0, heal: 0, claim: 0 };
}

export function calculateBodyPotential(
  body: BodyPartDefinition[],
): Record<BodyPartConstant, number> {
  const tally = emptyBodyCounts();
  for (const part of body) tally[part.type]++;
  return tally;
}
