// Which kind of shop this is, told by the database the app talks to. There is
// no switch to forget: a copy of the app on any database but the real one is
// a demo and says so. Design: docs/design/demo-mode.md.

export type AppMode = 'real' | 'local' | 'demo'

/** The real project's host (a public address, also in public/_headers). */
export const REAL_HOST = 'realprojectref000000.supabase.co'

/** Exact hosts only; everything else, also what cannot be read, is a demo. */
export function modeForUrl(url: string | undefined): AppMode {
  let host: string
  try {
    host = new URL(url ?? '').hostname
  } catch {
    return 'demo'
  }
  if (host === REAL_HOST) return 'real'
  if (host === 'localhost' || host === '127.0.0.1') return 'local'
  return 'demo'
}

export function appMode(): AppMode {
  return modeForUrl(import.meta.env.VITE_SUPABASE_URL)
}
