// T6.3 (part 2): the live wiring shared by the kitchen board
// (src/kitchen/use-kitchen-board.ts) and the waiter pages
// (src/waiter/use-waiter-data.ts). Moved from those two hooks unchanged.
//
// Realtime is a SIGNAL only: an INSERT on public.kitchen_board_signals means
// "something changed", and the screen loads again through its rpc. It loads:
// at the start, on a signal (merged, 300 ms), when Realtime (re)joins, when
// the server says Postgres Changes is ready, when the tab is visible again,
// when back online, every 30 s in case a signal was missed, and on reload().
// Only the newest request's answer is used (../kitchen/loader.ts). Each
// callback below runs BEFORE the load it goes with.
//
// The client, window and document are passed in, so this is tested without a
// DOM (connect-live.test.ts).

import type { SupabaseClient } from '@supabase/supabase-js'
import { createLoader } from '../kitchen/loader'

export const SIGNAL_MERGE_MS = 300
export const POLL_MS = 30_000

export type Live = {
  /** load now */
  reload: () => void
  /** stop loading, stop listening, leave the channel */
  dispose: () => void
}

/** A `system` event saying the channel's Postgres Changes are now streaming. */
function isPostgresReady(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const { extension, status } = message as Record<string, unknown>
  return extension === 'postgres_changes' && status === 'ok'
}

export function connectLive<T>(options: {
  channelName: string
  /** must not throw (see createLoader) */
  fetch: () => Promise<T>
  onResult: (result: T) => void
  /** Realtime joined ('live') or lost ('down') */
  onChannel: (channel: 'live' | 'down') => void
  /** the browser's online (true) / offline (false) events */
  onOnline: (online: boolean) => void
  /** the tab is visible again */
  onVisible?: () => void
  client: Pick<SupabaseClient, 'channel' | 'removeChannel'>
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>
  document: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>
}): Live {
  const { client, window: win, document: doc, onChannel, onOnline, onVisible } = options
  const loader = createLoader<T>({ fetch: options.fetch, coalesceMs: SIGNAL_MERGE_MS, onResult: options.onResult })

  const channel = client
    .channel(options.channelName)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'kitchen_board_signals' }, () => loader.signal())
    // SUBSCRIBED comes before the server has bound Postgres Changes, and an
    // insert in that gap sends no signal (T9.8): load again once it is bound.
    .on('system', {}, (message: unknown) => {
      if (isPostgresReady(message)) loader.now()
    })
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        onChannel('live')
        // Joined, or joined again after a drop: what was missed is loaded.
        loader.now()
      } else {
        // CHANNEL_ERROR, TIMED_OUT, CLOSED; realtime-js joins again itself.
        onChannel('down')
      }
    })

  loader.now()
  const poll = setInterval(() => loader.now(), POLL_MS)

  const visible = () => {
    if (doc.visibilityState === 'visible') {
      onVisible?.()
      loader.now()
    }
  }
  const online = () => {
    onOnline(true)
    loader.now()
  }
  const offline = () => onOnline(false)
  doc.addEventListener('visibilitychange', visible)
  win.addEventListener('online', online)
  win.addEventListener('offline', offline)

  return {
    reload: () => loader.now(),
    dispose: () => {
      loader.dispose()
      clearInterval(poll)
      doc.removeEventListener('visibilitychange', visible)
      win.removeEventListener('online', online)
      win.removeEventListener('offline', offline)
      void client.removeChannel(channel)
    },
  }
}
