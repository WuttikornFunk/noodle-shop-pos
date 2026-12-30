// The search box of the menu: looks through the menu already loaded, in
// every category. Pure functions, no I/O.

import type { MenuCard, MenuSection } from './menu-model.ts'

export type Found = { card: MenuCard; category: string }

/**
 * One spelling for the same word: no spaces, no letter case, and "ำ" always
 * as two characters (NFKC does that). With a tone mark those two are typed
 * in either order ("น้ํา", "นํ้า"): the tone mark goes first.
 */
function plain(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u200b]+/g, '')
    .replace(/\u0E4D([\u0E48-\u0E4B])/g, '$1\u0E4D')
}

/** Dishes whose name has the words, in menu order; null = nothing typed. */
export function searchMenu(sections: readonly MenuSection[], query: string): Found[] | null {
  const wanted = plain(query)
  if (wanted === '') return null
  return sections.flatMap((s) =>
    s.cards.filter((card) => plain(card.name).includes(wanted)).map((card) => ({ card, category: s.name })),
  )
}
