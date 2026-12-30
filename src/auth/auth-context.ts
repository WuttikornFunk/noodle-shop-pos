import { createContext, useContext } from 'react'
import type { AuthState } from './access'

export const NO_ROLE_MESSAGE = 'บัญชีนี้ไม่มีสิทธิ์ใช้งานระบบ'

export type AuthContextValue = {
  state: AuthState
  displayName: string | null
  /**
   * T7.2: the logged-in user's id (auth.users.id) once the role is loaded,
   * else null. Not a secret: it scopes the waiter's cart in localStorage
   * (staffScope). Optional so older test doubles stay valid.
   */
  userId?: string | null
  /** Shown on the login page, e.g. after a user without a role was signed out. */
  notice: string | null
  /** Loading the role failed (e.g. network). */
  loadError: boolean
  retry: () => void
  signOut: () => Promise<void>
  clearNotice: () => void
}

export const AuthContext = createContext<AuthContextValue | null>(null)

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext)
  if (!value) throw new Error('useAuth must be used inside <AuthProvider>')
  return value
}
