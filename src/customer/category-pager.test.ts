import { describe, expect, it } from 'vitest'
import { pageAt } from './category-pager'

// The menu's categories lie side by side, each as wide as the pager. The
// scroll position alone says which one is on screen and where the green
// slider is.

describe('pageAt: the pager position as a category', () => {
  it('at rest on a category', () => {
    expect(pageAt(0, 390, 5)).toEqual({ position: 0, index: 0 })
    expect(pageAt(780, 390, 5)).toEqual({ position: 2, index: 2 })
  })

  it('half way: the slider is between, the category is the nearer one', () => {
    expect(pageAt(156, 390, 5)).toEqual({ position: 0.4, index: 0 })
    expect(pageAt(234, 390, 5)).toEqual({ position: 0.6, index: 1 })
  })

  it('pulled past either end (iOS): stays on the first / last category', () => {
    expect(pageAt(-60, 390, 5)).toEqual({ position: 0, index: 0 })
    expect(pageAt(1700, 390, 5)).toEqual({ position: 4, index: 4 })
  })

  it('no width yet (hidden) or no categories -> the first', () => {
    expect(pageAt(0, 0, 5)).toEqual({ position: 0, index: 0 })
    expect(pageAt(100, 390, 0)).toEqual({ position: 0, index: 0 })
  })
})
