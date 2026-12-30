import { describe, expect, it } from 'vitest'
import type { Board } from './board'
import { kitchenScreen, type Connection } from './connection'

const board: Board = { serverNow: 0, orders: [] }

function conn(over: Partial<Connection>): Connection {
  return { online: true, channel: 'live', lastFetch: 'ok', board, ...over }
}

describe('kitchenScreen', () => {
  it('connecting before the first answer', () => {
    expect(kitchenScreen(conn({ board: null, lastFetch: 'none', channel: 'connecting' }))).toEqual({ kind: 'connecting' })
  })

  it('cannot connect when the first load failed: no old cards (nothing is kept on the phone)', () => {
    expect(kitchenScreen(conn({ board: null, lastFetch: 'failed' }))).toEqual({ kind: 'cannotConnect' })
  })

  it('cannot connect when the phone is offline before the first answer', () => {
    expect(kitchenScreen(conn({ board: null, lastFetch: 'none', online: false }))).toEqual({ kind: 'cannotConnect' })
  })

  it('the board, up to date', () => {
    expect(kitchenScreen(conn({}))).toEqual({ kind: 'board', stale: false })
  })

  it('not stale while Realtime is still joining for the first time', () => {
    expect(kitchenScreen(conn({ channel: 'connecting' }))).toEqual({ kind: 'board', stale: false })
  })

  it.each<[string, Partial<Connection>]>([
    ['offline', { online: false }],
    ['Realtime down', { channel: 'down' }],
    ['the last load failed', { lastFetch: 'failed' }],
  ])('the old board, marked stale, when %s', (_name, over) => {
    expect(kitchenScreen(conn(over))).toEqual({ kind: 'board', stale: true })
  })
})
