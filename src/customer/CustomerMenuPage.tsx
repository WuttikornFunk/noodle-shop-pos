import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Link } from 'react-router'
import { totalDishes } from './cart'
import { pageAt } from './category-pager'
import { useOrder, type FromState, type MenuPlace } from './customer-context'
import { DishCard } from './DishCard'
import { sectionImage, type MenuSection } from './menu-model'
import { searchMenu } from './menu-search'
import { Header, PriceStatus } from './parts'
import { PlaceholderIcon } from './PlaceholderIcon'
import { chipScrollLeft, shownActive } from './scroll-spy'
import { BILL_TEXT, SEARCH_TEXT } from './texts'
import { useRestOnCategory } from './use-rest'

// T5.2: /t/:token, the customer's menu. Loaded by CustomerShell (T5.3b),
// once per visit (no live updates; Realtime is a later task).
// Design: docs/design/customer-ui.md ("หมวดเป็นหน้าเลื่อนข้าง").
//
// The page is exactly one screen high. The header, the search box and the
// category cards stay; the categories lie side by side in a box the browser
// scrolls sideways (CSS scroll snap, no swipe code here), and each category
// scrolls up and down by itself. Categories off screen are NOT inert: Tab
// and screen readers go through all of them, and the pager follows.
//
// The token never appears on screen or in the console. The whole app sends
// no Referer (index.html), so the token in this URL is not leaked to
// another site either.
//
// T7.2 (Q5ก): links, the header and the "ดูบิล" link come from useOrder
// (paths, header), so the waiter's order pages reuse this page.

export function CustomerMenuScreen() {
  const { session } = useOrder()
  return <Menu tableName={session.tableName} sections={session.sections} />
}

export function MenuSkeleton() {
  return (
    <>
      <Header tableName={null} />
      <div className="cm-page cm-browse">
        <h1 className="cm-visually-hidden">สั่งอาหาร</h1>
        <div className="cm-find" aria-hidden="true">
          <div className="cm-search" />
        </div>
        <div className="cm-tabs" aria-hidden="true">
          <div className="cm-tabs-scroll">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="cm-bone cm-bone-tab" />
            ))}
          </div>
        </div>
        <main className="cm-menu" aria-busy="true">
          <p className="cm-visually-hidden" role="status">
            กำลังโหลดเมนู
          </p>
          <div className="cm-pager" aria-hidden="true">
            <div className="cm-section">
              <div className="cm-section-head">
                <div className="cm-bone cm-bone-line" style={{ width: '40%', height: 28 }} />
              </div>
              <div className="cm-grid">
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="cm-card">
                    <div className="cm-photo" />
                    <div className="cm-card-body">
                      <div className="cm-bone cm-bone-line" />
                      <div className="cm-bone cm-bone-line" style={{ width: '70%' }} />
                      <div className="cm-bone cm-bone-price" />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </main>
      </div>
    </>
  )
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

const START: MenuPlace = { categoryId: null, tops: {}, query: '', foundTop: 0 }

/** Remembers how the page is left (the ref outlives this page, see customer-context.ts). */
function leave(ref: RefObject<MenuPlace | null>, place: MenuPlace) {
  ref.current = place
}

function Menu({ tableName, sections }: { tableName: string; sections: MenuSection[] }) {
  const { paths, header, cart, menuScroll } = useOrder()
  const [query, setQuery] = useState(() => menuScroll.current?.query ?? '')
  const found = useMemo(() => searchMenu(sections, query), [sections, query])
  const searching = found !== null

  // index: the category on screen, from the scroll position.
  // pending: a tapped card, held until its scroll is over (no flicker).
  const [first] = useState(() => indexOf(sections, menuScroll.current?.categoryId ?? null))
  const [index, setIndex] = useState(first)
  const [pending, setPending] = useState<number | null>(null)
  const active = shownActive(index, pending)
  // Categories whose pictures are asked for: those seen, and their neighbours.
  const [near, setNear] = useState<ReadonlySet<number>>(() => withNeighbours(new Set(), first))

  const pager = useRef<HTMLDivElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const releaseTimer = useRef(0)

  /** The green slider, without a render on every frame of a swipe. */
  const slide = useCallback((position: number) => tabs.current?.style.setProperty('--cm-pos', String(position)), [])

  /** Takes the category and the slider from where the pager is now. */
  const follow = useCallback(() => {
    const at = here(pager.current, sections.length)
    if (!at) return
    setPending(null)
    setIndex(at.index)
    setNear((n) => withNeighbours(n, at.index))
    slide(at.position)
  }, [sections, slide])

  const onScroll = () => {
    if (pending === null) follow()
    else {
      const at = here(pager.current, sections.length)
      if (at) setIndex(at.index)
    }
  }

  // Back from a dish or the cart, and after a search: as it was left.
  useLayoutEffect(() => {
    const place = menuScroll.current ?? START
    if (searching) {
      results.current?.scrollTo(0, place.foundTop)
      return
    }
    const box = pager.current
    if (!box) return
    sections.forEach((s, i) => box.children[i]?.scrollTo(0, place.tops[s.id] ?? 0))
    box.scrollTo(indexOf(sections, place.categoryId) * box.clientWidth, 0)
    follow()
  }, [searching, sections, menuScroll, follow])

  const keepPlace = () => {
    const before = menuScroll.current ?? START
    if (searching) {
      leave(menuScroll, { ...before, query, foundTop: results.current?.scrollTop ?? 0 })
      return
    }
    const box = pager.current
    if (!box) return
    leave(menuScroll, {
      categoryId: sections[pageAt(box.scrollLeft, box.clientWidth, sections.length).index]?.id ?? null,
      tops: Object.fromEntries(sections.map((s, i) => [s.id, box.children[i]?.scrollTop ?? 0])),
      query: '',
      foundTop: 0,
    })
  }
  const keepLatest = useRef(keepPlace)
  useLayoutEffect(() => {
    keepLatest.current = keepPlace
  })
  useLayoutEffect(() => () => keepLatest.current(), [])

  const type = (words: string) => {
    // Before the pager is hidden, which forgets its scroll positions.
    if (!searching) keepPlace()
    leave(menuScroll, { ...(menuScroll.current ?? START), query: words, foundTop: 0 })
    results.current?.scrollTo(0, 0)
    setQuery(words)
  }

  const goTo = (i: number) => {
    const behavior = prefersReducedMotion() ? 'auto' : 'smooth'
    if (searching) {
      leave(menuScroll, { ...(menuScroll.current ?? START), categoryId: sections[i].id, query: '' })
      setQuery('')
    } else if (i === active) {
      pager.current?.children[i]?.scrollTo({ top: 0, behavior })
    } else {
      setPending(i)
      setNear((n) => withNeighbours(n, i))
      slide(i)
      pager.current?.scrollTo({ left: i * pager.current.clientWidth, behavior })
    }
  }

  useRestOnCategory(pager, active ?? 0, prefersReducedMotion)

  // A tapped card is held until the pager has stopped for 250ms (also when
  // it did not move at all).
  useEffect(() => {
    const box = pager.current
    if (pending === null || !box) return
    const restart = () => {
      window.clearTimeout(releaseTimer.current)
      releaseTimer.current = window.setTimeout(follow, 250)
    }
    restart()
    box.addEventListener('scroll', restart, { passive: true })
    return () => {
      box.removeEventListener('scroll', restart)
      window.clearTimeout(releaseTimer.current)
    }
  }, [pending, follow])

  // Keep the green card in view, also when the phone is turned. Scrolls the
  // row of cards only.
  useEffect(() => {
    const show = (behavior: ScrollBehavior) => {
      const row = tabs.current
      const chip = row?.querySelectorAll<HTMLElement>('.cm-tab')[active ?? 0]
      if (!row || !chip) return
      const left = chipScrollLeft(
        { scrollLeft: row.scrollLeft, width: row.clientWidth },
        { left: chip.offsetLeft, width: chip.offsetWidth },
        16,
      )
      if (left !== null) row.scrollTo({ left, behavior })
    }
    show(prefersReducedMotion() ? 'auto' : 'smooth')
    const resized = () => show('auto')
    window.addEventListener('resize', resized)
    return () => window.removeEventListener('resize', resized)
  }, [active])

  return (
    <>
      {header.menu(tableName)}
      <div className="cm-page cm-browse">
        <h1 className="cm-visually-hidden">สั่งอาหาร</h1>
        <div className="cm-find">
          <SearchBox query={query} onType={type} input={input} />
          {paths.bill !== null && (
            <Link className="cm-bill-link" to={paths.bill} state={FROM_MENU}>
              {BILL_TEXT.open}
            </Link>
          )}
        </div>
        <nav className="cm-tabs" aria-label="หมวดอาหาร">
          <div className="cm-tabs-scroll" ref={tabs} data-tapped={pending !== null ? 'true' : undefined}>
            {!searching && sections.length > 0 && <span className="cm-slider" aria-hidden="true" />}
            {sections.map((s, i) => (
              <button
                key={s.id}
                type="button"
                className="cm-tab"
                data-cat={s.id}
                aria-current={!searching && active === i ? 'true' : undefined}
                onClick={() => goTo(i)}
              >
                <CategoryPicture section={s} />
                <span className="cm-tab-name">{s.name}</span>
              </button>
            ))}
          </div>
        </nav>
        <main className="cm-menu">
          {/* Always in the page, so screen readers pick up the change. */}
          <p className={searching ? 'cm-found-count' : 'cm-visually-hidden'} role="status">
            {searching ? SEARCH_TEXT.found(found.length) : ''}
          </p>
          {searching && (
            <div className="cm-found" ref={results}>
              <h2 className="cm-visually-hidden">{SEARCH_TEXT.results}</h2>
              <ul className="cm-found-list">
                {found.map(({ card, category }) => (
                  <li key={card.id}>
                    <DishCard card={card} category={category} photo="lazy" />
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div
            className="cm-pager"
            ref={pager}
            hidden={searching}
            onScroll={(e) => e.target === e.currentTarget && onScroll()}
            onPointerDown={() => pending !== null && follow()}
          >
            {sections.map((s, i) => (
              <Category key={s.id} section={s} photos={near.has(i)} eager={i === first} welcome={i === 0 ? header.welcome : undefined} />
            ))}
          </div>
        </main>
      </div>
      {cart.length > 0 && !header.aside && <CartBar />}
    </>
  )
}

const FROM_MENU: FromState = { from: 'menu' }

function indexOf(sections: readonly MenuSection[], id: number | null): number {
  return Math.max(0, sections.findIndex((s) => s.id === id))
}

function withNeighbours(set: ReadonlySet<number>, i: number): ReadonlySet<number> {
  const wanted = [i - 1, i, i + 1]
  return wanted.every((n) => set.has(n)) ? set : new Set([...set, ...wanted])
}

/** null while the pager is hidden (a search): its position means nothing. */
function here(box: HTMLElement | null, count: number) {
  return box && box.clientWidth > 0 ? pageAt(box.scrollLeft, box.clientWidth, count) : null
}

function SearchBox({
  query,
  onType,
  input,
}: {
  query: string
  onType: (words: string) => void
  input: RefObject<HTMLInputElement | null>
}) {
  return (
    <form
      className="cm-search"
      role="search"
      onSubmit={(e) => {
        // Already searched while typing: only put the phone's keyboard away.
        e.preventDefault()
        input.current?.blur()
      }}
    >
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
        <circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="2.5" />
        <path d="M15.5 15.5L21 21" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
      </svg>
      <input
        ref={input}
        type="search"
        className="cm-search-input"
        aria-label={SEARCH_TEXT.label}
        placeholder={SEARCH_TEXT.label}
        value={query}
        autoComplete="off"
        enterKeyHint="search"
        onChange={(e) => onType(e.target.value)}
      />
      {query !== '' && (
        <button
          type="button"
          className="cm-search-clear"
          aria-label={SEARCH_TEXT.clear}
          onClick={() => {
            onType('')
            input.current?.focus()
          }}
        >
          <span aria-hidden="true">×</span>
        </button>
      )}
    </form>
  )
}

function CategoryPicture({ section }: { section: MenuSection }) {
  const url = sectionImage(section)
  return (
    <span className="cm-tab-photo">
      {url ? (
        <img src={url} alt="" width={640} height={640} decoding="async" />
      ) : (
        <PlaceholderIcon kind={section.cards[0]?.icon ?? 'plate'} />
      )}
    </span>
  )
}

function Category({
  section,
  photos,
  eager,
  welcome,
}: {
  section: MenuSection
  photos: boolean
  eager: boolean
  welcome?: ReactNode
}) {
  const headId = `cm-cat-${section.id}-h`
  return (
    <section className="cm-section" data-cat={section.id} aria-labelledby={headId}>
      {welcome}
      <div className="cm-section-head">
        <h2 className="cm-section-title" id={headId}>
          {section.name}
        </h2>
        <span className="cm-section-count">{section.cards.length} รายการ</span>
      </div>
      <ul className="cm-grid">
        {section.cards.map((card, i) => (
          <li key={card.id}>
            {/* the first row on screen: load the photos at once */}
            <DishCard card={card} photo={!photos ? 'none' : eager && i < 2 ? 'eager' : 'lazy'} />
          </li>
        ))}
      </ul>
      {!welcome && (
        <p className="cm-self-service">
          น้ำแข็ง ผักสด <span className="cm-free">ฟรี</span> บริการตัวเอง
        </p>
      )}
    </section>
  )
}

/** Below the menu while the cart has something (in the page's flow: it covers no card). */
function CartBar() {
  const { paths, cart, cartPrice } = useOrder()
  return (
    <div className="cm-cartbar">
      <div className="cm-cartbar-inner">
        <div className="cm-cartbar-text">
          <span className="cm-cartbar-count">ตะกร้า · {totalDishes(cart)} ชิ้น</span>
          <PriceStatus
            view={cartPrice}
            className="cm-cartbar-status"
            ready={({ price }) => <span className="cm-cartbar-total">{price.total} บาท</span>}
          />
        </div>
        <Link className="cm-button cm-button-link cm-cartbar-go" to={paths.cart} state={FROM_MENU}>
          ดูตะกร้า
        </Link>
      </div>
    </div>
  )
}
