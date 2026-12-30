import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { browserStorage } from '../customer/cart-storage'
import { supabase } from '../lib/supabase'
import { forgetAcked } from '../waiter/new-orders'
import { parseRole, type AuthState, type Role } from './access'
import { AuthContext, NO_ROLE_MESSAGE, type AuthContextValue } from './auth-context'

// Who is logged in, and their role.
//
// The role always comes from rpc('my_role') (the staff table on the server),
// fetched on every app load and every login. It is never read from
// user_metadata, localStorage or the URL. Hiding pages is UX only; RLS in the
// database (T1.3) is what actually protects data.

// Tagged with the user it belongs to, so a profile left over from a previous
// login is never used for the next user (not even for one render).
type Profile =
  | { userId: string; status: 'ready'; role: Role | null; displayName: string | null }
  | { userId: string; status: 'error' }

export function AuthProvider({ children }: { children: ReactNode }) {
  // undefined = session not known yet; null = signed out.
  const [userId, setUserId] = useState<string | null | undefined>(undefined)
  const [loaded, setLoaded] = useState<Profile | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  // Synchronous callback only (the installed auth-js warns that async work in
  // this callback can deadlock). It fires INITIAL_SESSION on subscribe, so this
  // also restores the remembered login after a page refresh.
  const signedInAs = useRef<string | null>(null)
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      setUserId(session?.user.id ?? null)
      // T6.3 (Q3 ค): signing out (here or in another tab) forgets the
      // acknowledged order ids of that account.
      if (event === 'SIGNED_OUT' && signedInAs.current) forgetAcked(browserStorage(), signedInAs.current)
      signedInAs.current = session?.user.id ?? null
      // Forget the role on sign-out, so the next login (even by the same
      // user) waits for a fresh my_role().
      if (!session) setLoaded(null)
    })
    return () => data.subscription.unsubscribe()
  }, [])

  // Fetch the role (and display name) whenever a different user is logged in.
  // Token refreshes keep the same user id, so they do not refetch.
  useEffect(() => {
    if (!userId) return
    let cancelled = false

    void (async () => {
      const roleResult = await supabase.rpc('my_role')
      if (cancelled) return
      if (roleResult.error) {
        setLoaded({ userId, status: 'error' })
        return
      }
      const role = parseRole(roleResult.data)

      if (role === null) {
        // Logged in, but not staff or the account is inactive.
        setLoaded({ userId, status: 'ready', role: null, displayName: null })
        setNotice(NO_ROLE_MESSAGE)
        await supabase.auth.signOut({ scope: 'local' })
        return
      }

      const staffResult = await supabase
        .from('staff')
        .select('display_name')
        .eq('user_id', userId)
        .maybeSingle()
      if (cancelled) return
      if (staffResult.error) {
        setLoaded({ userId, status: 'error' })
        return
      }
      setLoaded({
        userId,
        status: 'ready',
        role,
        displayName: (staffResult.data?.display_name as string | undefined) ?? null,
      })
    })()

    return () => {
      cancelled = true
    }
  }, [userId, attempt])

  // Only the profile of the user who is logged in right now counts.
  const profile = userId && loaded?.userId === userId ? loaded : null

  let state: AuthState
  if (userId === undefined) state = { kind: 'loading' }
  else if (userId === null) state = { kind: 'signedOut' }
  else if (profile?.status === 'ready') state = { kind: 'signedIn', role: profile.role }
  else state = { kind: 'loading' }

  const signOut = useCallback(async () => {
    // 'local': sign out this device only. The same person stays logged in on
    // their other devices (the auth-js default 'global' would end them all).
    await supabase.auth.signOut({ scope: 'local' })
  }, [])

  const value: AuthContextValue = {
    state,
    displayName: profile?.status === 'ready' ? profile.displayName : null,
    userId: profile?.status === 'ready' ? profile.userId : null,
    notice,
    loadError: profile?.status === 'error',
    retry: () => {
      setLoaded(null)
      setAttempt((n) => n + 1)
    },
    signOut,
    clearNotice: () => setNotice(null),
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
