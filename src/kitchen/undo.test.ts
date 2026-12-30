import { describe, expect, it } from 'vitest'
import { activeUndo, canUndo, offerUndo, UNDO_MS, undoText } from './undo'

describe('the "เลิกทำ" bar (T6.2)', () => {
  it('shows "เสร็จ {table} · เลิกทำ" for about 5 seconds', () => {
    expect(UNDO_MS).toBe(5000)
    const bar = offerUndo(7, 'โต๊ะ 3', 1_000)
    expect(undoText(bar)).toBe('เสร็จ โต๊ะ 3')
    expect(activeUndo(bar, 1_000)).toBe(bar)
    expect(activeUndo(bar, 1_000 + UNDO_MS - 1)).toBe(bar)
    expect(activeUndo(bar, 1_000 + UNDO_MS)).toBeNull()
    expect(activeUndo(null, 0)).toBeNull()
  })

  it('only the latest "เสร็จ" can be undone', () => {
    const first = offerUndo(7, 'โต๊ะ 3', 1_000)
    const latest = offerUndo(8, 'โต๊ะ 5', 2_000)
    // The screen keeps one bar: the latest replaces the first.
    expect(canUndo(latest, 8, 2_500)).toBe(true)
    expect(canUndo(latest, 7, 2_500)).toBe(false)
    expect(canUndo(first, 7, 2_500)).toBe(true) // (the first bar alone would have allowed it)
  })

  it('not after the bar is gone', () => {
    const bar = offerUndo(7, 'โต๊ะ 3', 1_000)
    expect(canUndo(bar, 7, 1_000 + UNDO_MS)).toBe(false)
    expect(canUndo(null, 7, 1_000)).toBe(false)
  })
})
