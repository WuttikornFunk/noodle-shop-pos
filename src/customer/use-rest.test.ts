import { describe, expect, it } from 'vitest'
import { nearestPage } from './use-rest'

describe('nearestPage', () => {
  it.each([
    ['at rest', [0, 1300, 2600], { index: 0, off: 0 }],
    ['18px past the first', [-18, 1282, 2582], { index: 0, off: -18 }],
    ['almost on the second', [-1275, 25, 1325], { index: 1, off: 25 }],
  ])('%s', (_, edges, wanted) => {
    expect(nearestPage(edges)).toEqual(wanted)
  })
  it('no pages: nothing', () => {
    expect(nearestPage([])).toBeNull()
  })
})
