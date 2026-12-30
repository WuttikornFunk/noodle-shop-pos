import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

// The menu always rests on a category. CSS scroll snap does this by itself;
// this is for the times it does not: a scroll that was cut short, or a box
// that got another width (the window, a turned tablet, the part beside it).
// It never moves the menu under a finger, only once the scrolling is over.

const STILL_MS = 300

/** From the edge of the box to each page's edge; the page nearest to it. */
export function nearestPage(edges: readonly number[]): { index: number; off: number } | null {
  let best: { index: number; off: number } | null = null
  edges.forEach((off, index) => {
    if (best === null || Math.abs(off) < Math.abs(best.off)) best = { index, off }
  })
  return best
}

function edgesOf(box: HTMLElement): number[] {
  const left = box.getBoundingClientRect().left
  return [...box.children].map((page) => page.getBoundingClientRect().left - left)
}

/** active: the category that counts as shown, kept when the box changes its width. */
export function useRestOnCategory(pager: RefObject<HTMLElement | null>, active: number, calm: () => boolean) {
  const shown = useRef(active)
  useLayoutEffect(() => {
    shown.current = active
  }, [active])

  useEffect(() => {
    const box = pager.current
    if (!box) return
    let timer = 0
    let touched = false
    const rest = () => {
      if (touched || box.clientWidth === 0) return
      const near = nearestPage(edgesOf(box))
      if (near && Math.abs(near.off) > 1) box.scrollTo({ left: box.scrollLeft + near.off, behavior: calm() ? 'auto' : 'smooth' })
    }
    const wait = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(rest, STILL_MS)
    }
    const down = () => {
      touched = true
    }
    const up = (e: TouchEvent) => {
      touched = e.touches.length > 0
      wait()
    }
    let width = box.clientWidth
    const sized = new ResizeObserver(() => {
      const before = width
      width = box.clientWidth
      // 0 = hidden by a search; the page puts it back itself.
      if (before === width || before === 0 || width === 0) return
      box.scrollTo({ left: box.scrollLeft + (edgesOf(box)[shown.current] ?? 0), behavior: 'auto' })
      wait()
    })
    sized.observe(box)
    box.addEventListener('scroll', wait, { passive: true })
    box.addEventListener('touchstart', down, { passive: true })
    box.addEventListener('touchend', up, { passive: true })
    box.addEventListener('touchcancel', up, { passive: true })
    return () => {
      window.clearTimeout(timer)
      sized.disconnect()
      box.removeEventListener('scroll', wait)
      box.removeEventListener('touchstart', down)
      box.removeEventListener('touchend', up)
      box.removeEventListener('touchcancel', up)
    }
  }, [pager, calm])
}
