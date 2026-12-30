// T7.1: live data for the waiter pages (the cards and one table).
//
// As the kitchen board (src/kitchen/use-kitchen-board.ts), Realtime is a
// SIGNAL only: an INSERT on public.kitchen_board_signals ("order X changed":
// a new order, a cancel, a kitchen status) loads the page again through its
// rpc. When it loads (signals, (re)join, tab visible, online, every 30 s,
// and when the cancel dialog asks: reload) is src/live/connect-live.ts,
// shared with the kitchen board since T6.3. A bill being paid / cancelled
// has no signal yet (owner's Q5, T7.5): the 30 s load covers it.
//
// Q7: the kitchen's connection state is imported as it is. Nothing is kept
// in localStorage.

import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { connectLive } from '../live/connect-live'
import type { Board } from '../kitchen/board'
import { kitchenScreen, type KitchenScreen } from '../kitchen/connection'

export { POLL_MS, SIGNAL_MERGE_MS } from '../live/connect-live'
export const FETCH_TIMEOUT_MS = 10_000

export type Fetched<T> = { ok: true; data: T; notFound: false } | { ok: true; data: null; notFound: true } | { ok: false }

export type LiveConnection = {
  online: boolean
  channel: 'connecting' | 'live' | 'down'
  lastFetch: 'none' | 'ok' | 'failed'
}

/** One finished load, for listeners (the cancel dialog decides on it). */
export type LoadEvent<T> = { ok: true; data: T | null; at: number } | { ok: false; at: number }

export type WaiterData<T> = {
  /** connecting / cannotConnect / loaded (stale when not live) */
  screen: KitchenScreen
  data: T | null
  /** the rpc said the thing asked for does not exist (table_not_found) */
  notFound: boolean
  /** local time of the last good answer (ms) */
  updatedAt: number | null
  reload: () => void
  /** Listen to every finished load; returns the unsubscribe. */
  onLoad: (listener: (e: LoadEvent<T>) => void) => () => void
}

// kitchenScreen() decides connecting / cannot connect / stale from a
// connection with a kitchen Board in it; only "is there data" matters, so
// the waiter passes this stand-in when it has an answer.
const LOADED: Board = { serverNow: 0, orders: [] }

/** rpc with the 10 s timeout; throws on an error. */
export async function rpcData(name: string, args?: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await supabase.rpc(name, args).abortSignal(AbortSignal.timeout(FETCH_TIMEOUT_MS))
  if (error) throw error
  return data
}

// realtime-js gives back the old channel while one of the same name is still
// leaving (table A, B, then A again within a round trip), so each has its own.
let channels = 0

export function useWaiterData<T>(channelName: string, key: string, fetch: () => Promise<Fetched<T>>): WaiterData<T> {
  const [connection, setConnection] = useState<LiveConnection>(() => ({
    // Only an explicit false is offline (navigator.onLine is undefined outside a browser).
    online: typeof navigator === 'undefined' || navigator.onLine !== false,
    channel: 'connecting',
    lastFetch: 'none',
  }))
  const [data, setData] = useState<T | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)
  const fetchRef = useRef(fetch)
  const reloadRef = useRef<() => void>(() => {})
  const listeners = useRef(new Set<(e: LoadEvent<T>) => void>())
  const onLoad = useCallback((listener: (e: LoadEvent<T>) => void) => {
    listeners.current.add(listener)
    return () => {
      listeners.current.delete(listener)
    }
  }, [])
  useEffect(() => {
    fetchRef.current = fetch
  }, [fetch])

  // A page for another key is a new component (key={...}), so the state
  // starts empty; this effect only connects.
  useEffect(() => {
    const live = connectLive<Fetched<T>>({
      channelName: `${channelName}-${key}-${++channels}`,
      client: supabase,
      window,
      document,
      fetch: async () => {
        try {
          return await fetchRef.current()
        } catch {
          return { ok: false }
        }
      },
      onResult: (r) => {
        const at = Date.now()
        if (!r.ok) {
          setConnection((c) => ({ ...c, lastFetch: 'failed' }))
          for (const l of listeners.current) l({ ok: false, at })
          return
        }
        setData(r.data)
        setNotFound(r.notFound)
        setUpdatedAt(at)
        setConnection((c) => ({ ...c, lastFetch: 'ok' }))
        for (const l of listeners.current) l({ ok: true, data: r.data, at })
      },
      onChannel: (channel) => setConnection((c) => ({ ...c, channel })),
      onOnline: (online) => setConnection((c) => ({ ...c, online })),
    })
    reloadRef.current = live.reload

    return () => {
      live.dispose()
      reloadRef.current = () => {}
    }
  }, [channelName, key])

  const screen = kitchenScreen({ ...connection, board: data !== null || notFound ? LOADED : null })
  return { screen, data, notFound, updatedAt, reload: () => reloadRef.current(), onLoad }
}
