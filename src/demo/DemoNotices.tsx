import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { useOrder } from '../customer/customer-context'
import { visibleToast } from '../customer/toast'
import { claimFirstDishNotice } from './first-dish'
import { appMode } from './mode'
import { DEMO_TEXT } from './texts'
import './demo.css'

// What tells a customer that the shop is invented, when they do something
// (docs/design/demo-mode.md). CustomerShell places both, so the waiter's order
// pages, which share the menu, have neither. Nothing outside the demo mode.

const NOTICE_MS = 5000

/** The "i" button of the customer's menu header, and the text it opens. */
export function DemoAbout() {
  const [open, setOpen] = useState(false)
  const id = useId()
  if (appMode() !== 'demo') return null
  return (
    <>
      <button
        type="button"
        className="demo-about"
        aria-label="เกี่ยวกับร้านตัวอย่าง"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="demo-about-mark" aria-hidden="true">
          i
        </span>
      </button>
      {open && (
        <p className="demo-about-text" id={id}>
          {DEMO_TEXT.about}
        </p>
      )}
    </>
  )
}

/** On the menu, for 5 seconds after the cart gets its first dish; once per tab. */
export function DemoFirstDishNotice() {
  return appMode() === 'demo' ? <FirstDishNotice /> : null
}

function FirstDishNotice() {
  const { cart, paths } = useOrder()
  const { pathname } = useLocation()
  const [open, setOpen] = useState(false)
  const dishes = useRef(cart.length)
  const area = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const before = dishes.current
    dishes.current = cart.length
    if (before === 0 && cart.length > 0 && claimFirstDishNotice()) setOpen(true)
  }, [cart.length])

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => setOpen(false), NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [open])

  const text = visibleToast(open ? { text: DEMO_TEXT.about, path: paths.menu } : null, pathname)

  // Above the cart bar, whose height changes when the price arrives.
  useLayoutEffect(() => {
    const bar = document.querySelector<HTMLElement>('.cm-cartbar')
    if (!text || !bar) return
    const place = () => area.current?.style.setProperty('--demo-notice-bottom', `${bar.offsetHeight}px`)
    place()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(place)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [text])

  return (
    // Always in the page, so screen readers pick up the change.
    <div className="demo-notice-area" role="status" ref={area}>
      {text && (
        <div className="demo-notice">
          <p>{text}</p>
          <button type="button" className="demo-notice-close" aria-label="ปิด" onClick={() => setOpen(false)}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
      )}
    </div>
  )
}
