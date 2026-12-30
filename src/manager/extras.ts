// "ของเพิ่ม" on /manager/menu: which box each option group is in. Pure.

import type { ManagerGroup } from './menu'

/** hidden: customers do not see the group yet (needs_confirm). */
export type ExtraKind = 'paid' | 'free' | 'hidden'
export type ExtraBox = { kind: ExtraKind; groups: ManagerGroup[] }

const kindOf = (group: ManagerGroup): ExtraKind =>
  group.needsConfirm ? 'hidden' : group.options.some((o) => o.priceDelta > 0) ? 'paid' : 'free'

/**
 * The boxes that have something, in their order; in a box the groups with more
 * options first. `all` has the whole groups: a search that leaves some of a
 * group's options does not move the group.
 */
export function extraBoxes(shown: ManagerGroup[], all: ManagerGroup[]): ExtraBox[] {
  const whole = new Map(all.map((g) => [g.groupId, g]))
  const of = (g: ManagerGroup) => whole.get(g.groupId) ?? g
  const sorted = [...shown].sort((a, b) => of(b).options.length - of(a).options.length)
  return (['paid', 'free', 'hidden'] as const)
    .map((kind) => ({ kind, groups: sorted.filter((g) => kindOf(of(g)) === kind) }))
    .filter((box) => box.groups.length > 0)
}
