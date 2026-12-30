// T6.3 (part 2): the wiring shared by the kitchen board and the waiter pages:
// the first load, the Realtime signal, (re)join, tab visible, online /
// offline, the 30 s poll, reload and dispose. The client, window and document
// are fakes, so no DOM and no Supabase is needed.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectLive, POLL_MS, SIGNAL_MERGE_MS } from './connect-live'

function fakeTarget(name: string, log: string[]) {
  const listeners = new Map<string, Set<() => void>>()
  return {
    visibilityState: 'visible' as 'visible' | 'hidden',
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: () => void) {
      log.push(`remove:${name}.${type}`)
      listeners.get(type)?.delete(fn)
    },
    emit(type: string) {
      for (const fn of listeners.get(type) ?? []) fn()
    },
    count() {
      return [...listeners.values()].reduce((n, set) => n + set.size, 0)
    },
  }
}

function setup() {
  const log: string[] = []
  const pending: ((value: string) => void)[] = []
  let signal: () => void = () => {}
  let status: (value: string) => void = () => {}
  const channel = {
    on: vi.fn((type: string, _filter: unknown, callback: () => void) => {
      if (type === 'postgres_changes') signal = callback
      return channel
    }),
    subscribe: vi.fn((callback: (value: string) => void) => {
      log.push('subscribe')
      status = callback
      return channel
    }),
  }
  const client = {
    channel: vi.fn(() => channel),
    removeChannel: vi.fn(() => {
      log.push('removeChannel')
      return Promise.resolve('ok')
    }),
  }
  const win = fakeTarget('window', log)
  const doc = fakeTarget('document', log)
  const fetch = vi.fn(() => {
    log.push('fetch')
    return new Promise<string>((resolve) => pending.push(resolve))
  })
  const onResult = vi.fn()

  const live = connectLive<string>({
    channelName: 'test-channel',
    fetch,
    onResult,
    onChannel: (state) => log.push(`channel:${state}`),
    onOnline: (online) => log.push(`online:${online}`),
    onVisible: () => log.push('visible'),
    client: client as unknown as Parameters<typeof connectLive>[0]['client'],
    window: win as unknown as Parameters<typeof connectLive>[0]['window'],
    document: doc as unknown as Parameters<typeof connectLive>[0]['document'],
  })

  return {
    live,
    log,
    pending,
    channel,
    client,
    win,
    doc,
    fetch,
    onResult,
    signal: () => signal(),
    status: (value: string) => status(value),
    /** the log since the last call */
    take: () => log.splice(0),
  }
}

const settle = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('connectLive: start', () => {
  it('listens to INSERT on kitchen_board_signals on the named channel, then loads once', () => {
    const t = setup()
    expect(t.client.channel).toHaveBeenCalledWith('test-channel')
    expect(t.channel.on.mock.calls[0].slice(0, 2)).toEqual([
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'kitchen_board_signals' },
    ])
    expect(t.take()).toEqual(['subscribe', 'fetch'])
  })

  it('keeps the timings of the two screens: signals merged 300 ms, poll every 30 s', () => {
    expect([SIGNAL_MERGE_MS, POLL_MS]).toEqual([300, 30_000])
  })

  it('gives the answer to onResult', async () => {
    const t = setup()
    t.pending[0]('board')
    await settle()
    expect(t.onResult.mock.calls).toEqual([['board']])
  })
})

describe('connectLive: what loads again', () => {
  it('signals within 300 ms give one load, when the window closes', () => {
    const t = setup()
    t.signal()
    vi.advanceTimersByTime(100)
    t.signal()
    t.signal()
    vi.advanceTimersByTime(199)
    expect(t.fetch).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(t.fetch).toHaveBeenCalledTimes(2)
  })

  it('joined: "live" first, then a load; joined again after a drop: the same', () => {
    const t = setup()
    t.take()
    t.status('SUBSCRIBED')
    expect(t.take()).toEqual(['channel:live', 'fetch'])
    t.status('CHANNEL_ERROR')
    t.status('SUBSCRIBED')
    expect(t.take()).toEqual(['channel:down', 'channel:live', 'fetch'])
  })

  it.each(['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'])('%s: "down" and no load', (status) => {
    const t = setup()
    t.take()
    t.status(status)
    expect(t.take()).toEqual(['channel:down'])
  })

  it('the tab visible again: onVisible first, then a load', () => {
    const t = setup()
    t.take()
    t.doc.emit('visibilitychange')
    expect(t.take()).toEqual(['visible', 'fetch'])
  })

  it('the tab hidden: nothing', () => {
    const t = setup()
    t.take()
    t.doc.visibilityState = 'hidden'
    t.doc.emit('visibilitychange')
    expect(t.take()).toEqual([])
  })

  it('online: onOnline(true) first, then a load', () => {
    const t = setup()
    t.take()
    t.win.emit('online')
    expect(t.take()).toEqual(['online:true', 'fetch'])
  })

  it('offline: onOnline(false) and no load', () => {
    const t = setup()
    t.take()
    t.win.emit('offline')
    expect(t.take()).toEqual(['online:false'])
  })

  it('every 30 s', () => {
    const t = setup()
    vi.advanceTimersByTime(29_999)
    expect(t.fetch).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(t.fetch).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(30_000)
    expect(t.fetch).toHaveBeenCalledTimes(3)
  })

  it('reload() loads at once and takes a pending signal with it', () => {
    const t = setup()
    t.signal()
    t.live.reload()
    expect(t.fetch).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1_000)
    expect(t.fetch).toHaveBeenCalledTimes(2)
  })

  it('an old answer that arrives late is dropped', async () => {
    const t = setup()
    t.live.reload()
    t.pending[1]('new')
    await settle()
    t.pending[0]('old')
    await settle()
    expect(t.onResult.mock.calls).toEqual([['new']])
  })
})

describe('connectLive: dispose', () => {
  it('removes the three listeners, then the channel last', () => {
    const t = setup()
    t.take()
    t.live.dispose()
    expect(t.take()).toEqual([
      'remove:document.visibilitychange',
      'remove:window.online',
      'remove:window.offline',
      'removeChannel',
    ])
    expect(t.client.removeChannel).toHaveBeenCalledWith(t.channel)
    expect(t.win.count() + t.doc.count()).toBe(0)
  })

  it('leaves no timer: neither the poll nor a pending signal', () => {
    const t = setup()
    t.signal()
    t.live.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('nothing loads and no answer is used afterwards', async () => {
    const t = setup()
    t.live.dispose()
    t.live.reload()
    t.signal()
    t.status('SUBSCRIBED')
    vi.advanceTimersByTime(60_000)
    t.pending[0]('late')
    await settle()
    expect(t.fetch).toHaveBeenCalledTimes(1)
    expect(t.onResult).not.toHaveBeenCalled()
  })
})

// T9.8: SUBSCRIBED comes before the server has bound Postgres Changes, and an
// insert in that gap sends no signal. The server says when it is ready with a
// `system` event on the channel.
describe('connectLive: the server says Postgres Changes is ready', () => {
  const READY = { extension: 'postgres_changes', status: 'ok', message: 'Subscribed to PostgreSQL' }

  function systemListener(t: ReturnType<typeof setup>) {
    const calls = t.channel.on.mock.calls as unknown as [string, unknown, (message: unknown) => void][]
    const found = calls.filter((c) => c[0] === 'system')
    expect(found).toHaveLength(1)
    expect(found[0][1]).toEqual({})
    return found[0][2]
  }

  it('one more load, at once, and the channel state is left alone', () => {
    const t = setup()
    const system = systemListener(t)
    t.status('SUBSCRIBED')
    t.take()
    system(READY)
    expect(t.take()).toEqual(['fetch'])
    vi.advanceTimersByTime(1_000)
    expect(t.take()).toEqual([])
  })

  it('every time it says so (a join after a drop)', () => {
    const t = setup()
    const system = systemListener(t)
    t.take()
    system(READY)
    system(READY)
    expect(t.take()).toEqual(['fetch', 'fetch'])
  })

  it('takes a pending signal with it', () => {
    const t = setup()
    const system = systemListener(t)
    t.take()
    t.signal()
    system(READY)
    vi.advanceTimersByTime(1_000)
    expect(t.take()).toEqual(['fetch'])
  })

  it.each<[string, unknown]>([
    ['status error', { ...READY, status: 'error' }],
    ['the replication_ready message (extension system)', { extension: 'system', status: 'ok' }],
    ['another extension', { extension: 'presence', status: 'ok' }],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'postgres_changes ok'],
    ['a number', 1],
    ['an array', ['postgres_changes', 'ok']],
    ['no keys', {}],
    ['no status', { extension: 'postgres_changes' }],
    ['no extension', { status: 'ok' }],
    ['wrong types', { extension: ['postgres_changes'], status: true }],
  ])('%s: no load, no throw', (_name, message) => {
    const t = setup()
    const system = systemListener(t)
    t.take()
    expect(() => system(message)).not.toThrow()
    vi.advanceTimersByTime(1_000)
    expect(t.take()).toEqual([])
  })

  it('after dispose: no load', () => {
    const t = setup()
    const system = systemListener(t)
    t.live.dispose()
    t.take()
    system(READY)
    vi.advanceTimersByTime(1_000)
    expect(t.fetch).toHaveBeenCalledTimes(1)
    expect(t.take()).toEqual([])
  })
})
