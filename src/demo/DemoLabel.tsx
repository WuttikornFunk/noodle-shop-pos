import type { ReactNode } from 'react'
import { SHOP_IS_FICTIONAL } from '../brand'
import { appMode } from './mode'
import { DEMO_TEXT } from './texts'
import './demo.css'

/** One label of the demo; nothing at all outside the demo mode. */
export function DemoLabel({ text, id, className = 'demo-note' }: { text: keyof typeof DEMO_TEXT; id?: string; className?: string }) {
  if (appMode() !== 'demo') return null
  return (
    <p className={className} id={id}>
      {DEMO_TEXT[text]}
    </p>
  )
}

/**
 * Around the whole app: when the real database is opened by a site that still
 * wears the invented brand (a demo site pointed at the wrong project), an
 * error page and nothing else.
 */
export function DemoFrame({ children }: { children: ReactNode }) {
  if (appMode() === 'real' && SHOP_IS_FICTIONAL) {
    return (
      <main>
        <h1>เปิดแอปไม่ได้</h1>
        <p role="alert">เว็บนี้ยังเป็นร้านสมมติ แต่ตั้งค่าให้ใช้ฐานข้อมูลของร้านจริง แจ้งผู้ดูแลระบบ</p>
      </main>
    )
  }
  return children
}
