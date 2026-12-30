// The menu's categories lie side by side in a box that scrolls sideways
// (CSS scroll snap). Pure function; CustomerMenuPage feeds it the position.

/**
 * position: where the green slider is, in categories (1.5 = half way from
 * the second to the third). index: the category that counts as shown.
 */
export function pageAt(scrollLeft: number, width: number, count: number): { position: number; index: number } {
  if (width <= 0 || count <= 0) return { position: 0, index: 0 }
  const position = Math.min(count - 1, Math.max(0, scrollLeft / width))
  return { position, index: Math.round(position) }
}
