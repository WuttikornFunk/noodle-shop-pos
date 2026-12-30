import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { BillAnswer } from './bill'
import { BillPage } from './BillPage'

// T7.7 part 3: with the "ชำระแล้ว" card, "ไปเลือกเมนู" is a
// secondary button, so "ดูใบเสร็จ" is the only main one. The empty bill keeps
// its button as it was.

const shown = vi.hoisted(() => ({ answer: null as unknown }))

vi.mock('../lib/supabase', () => ({ supabase: {} }))
vi.mock('./use-bill', () => ({
  useBill: () => ({
    state: { phase: 'ready', answer: shown.answer, updatedAt: 0, stale: false, refreshing: false },
    refresh: () => {},
  }),
}))
vi.mock('./customer-context', async (original) => ({
  ...(await original<typeof import('./customer-context')>()),
  useCustomer: () => ({ token: 'b'.repeat(32), session: { tableName: 'โต๊ะ 1' } }),
}))

/** The class of the "ไปเลือกเมนู" button. */
function menuButtonClass(answer: BillAnswer): string | undefined {
  shown.answer = answer
  const html = renderToString(
    <MemoryRouter>
      <BillPage />
    </MemoryRouter>,
  )
  return /<button type="button" class="([^"]*)">ไปเลือกเมนู<\/button>/.exec(html)?.[1]
}

describe('"ไปเลือกเมนู" on the bill page', () => {
  it('with the "ชำระแล้ว" card: the secondary button, not the main one', () => {
    const paid = { token: 'a'.repeat(32), paidAt: '2026-12-07T07:32:00+00:00' }
    expect(menuButtonClass({ bill: null, receipt: paid })).toBe('cb-to-menu')
  })

  it('on the empty bill: the main button, as before', () => {
    expect(menuButtonClass({ bill: null, receipt: null })).toBe('cm-button')
  })
})
