// The row of category cards on the menu page. Pure functions; which category
// is on screen comes from category-pager.ts.

/**
 * What the bar shows. After a card is tapped the menu scrolls past other
 * categories on the way; the tapped one (`pending`) stays highlighted until
 * that scroll is over, so the bar does not flicker.
 */
export function shownActive(computed: number | null, pending: number | null): number | null {
  return pending ?? computed
}

/**
 * New scrollLeft for the chip bar so the active chip is fully visible with
 * `pad` px around it, like scrollIntoView({ inline: 'nearest' }) but only
 * inside the bar. null = already visible, do not scroll.
 * chip.left is its offset in the bar's scrolled content.
 */
export function chipScrollLeft(
  bar: { scrollLeft: number; width: number },
  chip: { left: number; width: number },
  pad: number,
): number | null {
  const start = Math.max(0, chip.left - pad)
  if (chip.width + 2 * pad > bar.width) return start
  if (start < bar.scrollLeft) return start
  const end = chip.left + chip.width + pad
  if (end > bar.scrollLeft + bar.width) return end - bar.width
  return null
}
