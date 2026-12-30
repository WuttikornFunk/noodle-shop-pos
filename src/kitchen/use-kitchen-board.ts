// T6.1: the kitchen board's data, after "เริ่มรับออเดอร์".
//
// Realtime is a SIGNAL only: an INSERT on public.kitchen_board_signals
// (id, order_id, at; nothing else in it) means "something changed", and the
// board is loaded again with rpc('kitchen_get_board'). Never orders /
// order_items: their change events carry cancel reasons and staff names.
// supabase-js passes the logged-in session's token to Realtime itself
// (SIGNED_IN / INITIAL_SESSION / TOKEN_REFRESHED -> realtime.setAuth).
//
// When it loads (signals, (re)join, tab visible, online, every 30 s) is
// src/live/connect-live.ts, shared with the waiter pages. The board is kept
// in memory only, never in localStorage.

import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { connectLive } from '../live/connect-live'
import { arrivals, newlyCancelled } from './arrivals'
import { parseBoard, type Board } from './board'
import { serverOffset } from './clock'
import type { Connection } from './connection'
import { parseDoneList, type DoneList } from './done-list'

export { POLL_MS, SIGNAL_MERGE_MS } from '../live/connect-live'
export const TICK_MS = 30_000
const FETCH_TIMEOUT_MS = 10_000
const FLASH_MS = 8_000

export type KitchenTab = 'board' | 'done'

type Fetched = { ok: true; board: Board; done: DoneList | null; at: number } | { ok: false }

async function rpcData(name: 'kitchen_get_board' | 'kitchen_get_done'): Promise<unknown> {
  const { data, error } = await supabase.rpc(name).abortSignal(AbortSignal.timeout(FETCH_TIMEOUT_MS))
  if (error) throw error
  return data
}

/** The board; with the "เสร็จแล้ววันนี้" list too while that tab is open (T6.2). */
async function fetchBoard(withDone: boolean): Promise<Fetched> {
  try {
    const [boardData, doneData] = await Promise.all([
      rpcData('kitchen_get_board'),
      withDone ? rpcData('kitchen_get_done') : Promise.resolve(null),
    ])
    const at = Date.now()
    const board = parseBoard(boardData)
    const done = withDone ? parseDoneList(doneData) : null
    if (!board || (withDone && !done)) return { ok: false }
    return { ok: true, board, done, at }
  } catch {
    return { ok: false }
  }
}

export type KitchenBoardState = {
  connection: Connection
  /** server clock - local clock, ms */
  offset: number
  /** local time of the last good answer (ms), for "ข้อมูลล่าสุด" */
  updatedAt: number | null
  /** local "now", moved on every TICK_MS so "รอ N นาที" updates */
  now: number
  /** orders whose card flashes (a dish was just cancelled) */
  flashing: ReadonlySet<number>
  /** orders that just arrived (highlighted for a moment) */
  arrived: ReadonlySet<number>
  /** how many times the chime rang (shown as data-chimes, for tests) */
  chimes: number
  /** the "เสร็จแล้ววันนี้" list, loaded while that tab is open */
  done: DoneList | null
  reload: () => void
}

export function useKitchenBoard(started: boolean, onNewOrders: () => void, tab: KitchenTab = 'board'): KitchenBoardState {
  const [connection, setConnection] = useState<Connection>(() => ({
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
    channel: 'connecting',
    lastFetch: 'none',
    board: null,
  }))
  const [offset, setOffset] = useState(0)
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [flashing, setFlashing] = useState<ReadonlySet<number>>(new Set())
  const [arrived, setArrived] = useState<ReadonlySet<number>>(new Set())
  const [chimes, setChimes] = useState(0)
  const [done, setDone] = useState<DoneList | null>(null)
  const tabRef = useRef(tab)
  const reloadRef = useRef<() => void>(() => {})
  const onNewRef = useRef(onNewOrders)
  useEffect(() => {
    onNewRef.current = onNewOrders
  }, [onNewOrders])

  // Opening the done tab loads its list at once; signals keep it fresh.
  useEffect(() => {
    tabRef.current = tab
    if (tab === 'done') reloadRef.current()
  }, [tab])

  useEffect(() => {
    if (!started) return
    let seen: Set<number> | null = null
    let previous: Board | null = null
    const timers = new Set<ReturnType<typeof setTimeout>>()

    function later(fn: () => void, ms: number): void {
      const t = setTimeout(() => {
        timers.delete(t)
        fn()
      }, ms)
      timers.add(t)
    }

    function mark(set: (f: (s: ReadonlySet<number>) => ReadonlySet<number>) => void, ids: number[]): void {
      if (ids.length === 0) return
      set((s) => new Set([...s, ...ids]))
      later(() => set((s) => new Set([...s].filter((id) => !ids.includes(id)))), FLASH_MS)
    }

    const live = connectLive<Fetched>({
      channelName: 'kitchen-board',
      client: supabase,
      window,
      document,
      fetch: () => fetchBoard(tabRef.current === 'done'),
      onResult: (r) => {
        if (!r.ok) {
          setConnection((c) => ({ ...c, lastFetch: 'failed' }))
          return
        }
        const next = arrivals(seen, r.board)
        const cancelled = newlyCancelled(previous, r.board)
        seen = next.seen
        previous = r.board
        setOffset(serverOffset(r.board.serverNow, r.at))
        setUpdatedAt(r.at)
        setNow(r.at)
        setConnection((c) => ({ ...c, lastFetch: 'ok', board: r.board }))
        if (r.done) setDone(r.done)
        mark(setArrived, next.fresh)
        mark(setFlashing, cancelled)
        if (next.fresh.length > 0) {
          setChimes((n) => n + 1)
          onNewRef.current()
        }
      },
      onChannel: (channel) => setConnection((c) => ({ ...c, channel })),
      onOnline: (online) => setConnection((c) => ({ ...c, online })),
      onVisible: () => setNow(Date.now()),
    })
    reloadRef.current = live.reload
    const tick = setInterval(() => setNow(Date.now()), TICK_MS)

    return () => {
      live.dispose()
      reloadRef.current = () => {}
      clearInterval(tick)
      for (const t of timers) clearTimeout(t)
    }
  }, [started])

  return { connection, offset, updatedAt, now, flashing, arrived, chimes, done, reload: () => reloadRef.current() }
}
