/** Store methods are non-enumerable, as on engine objects, so cargo copies contain resources only. */
export function createStore(
  resources: Record<string, number>,
  capacity: number | Record<string, number> | null,
) {
  const generalPurpose = typeof capacity === "number" || capacity === null;
  const getCapacity = (resource?: string): number | null =>
    generalPurpose ? capacity : resource ? (capacity[resource] ?? null) : null;
  const getUsedCapacity = (resource?: string): number | null => {
    if (resource)
      return generalPurpose || getCapacity(resource) !== null ? resources[resource] || 0 : null;
    return generalPurpose
      ? Object.values(resources).reduce((total, amount) => total + amount, 0)
      : null;
  };
  const getFreeCapacity = (resource?: string) => {
    const limit = getCapacity(resource);
    const used = generalPurpose ? getUsedCapacity() : getUsedCapacity(resource);
    return limit === null || used === null ? null : limit - used;
  };
  const methods = { getCapacity, getUsedCapacity, getFreeCapacity };
  Object.defineProperties(resources, {
    getCapacity: { value: getCapacity },
    getUsedCapacity: { value: getUsedCapacity },
    getFreeCapacity: { value: getFreeCapacity },
  });
  return resources as Record<string, number> & typeof methods;
}
