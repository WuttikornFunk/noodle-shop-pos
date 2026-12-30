// T6.1: when to load the board.
//
//   signal()  a Realtime signal. The first one opens a window of coalesceMs;
//             signals inside it are merged, and one fetch runs when it
//             closes. (A window, not a timer that restarts on every
//             signal: a busy minute still loads every coalesceMs.)
//   now()     load at once (reconnected, tab visible again, the 30 s timer)
//             and drop a pending window, the load covers it.
//
// Only the answer of the NEWEST request is used: an answer that comes back
// after another request was sent may have read the database before the
// change that request is for, so it is dropped. A fetch must not throw; if
// it does, that request simply gives no result.

export type Loader = { signal(): void; now(): void; dispose(): void }

export function createLoader<T>(opts: {
  fetch: () => Promise<T>
  onResult: (result: T) => void
  coalesceMs: number
}): Loader {
  let timer: ReturnType<typeof setTimeout> | null = null
  let latest = 0
  let disposed = false

  function run(): void {
    if (disposed) return
    const seq = ++latest
    opts.fetch().then(
      (result) => {
        if (!disposed && seq === latest) opts.onResult(result)
      },
      () => {},
    )
  }

  function clearWindow(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  return {
    signal() {
      if (disposed || timer !== null) return
      timer = setTimeout(() => {
        timer = null
        run()
      }, opts.coalesceMs)
    },
    now() {
      clearWindow()
      run()
    },
    dispose() {
      disposed = true
      clearWindow()
    },
  }
}
