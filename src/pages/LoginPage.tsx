import { useState, type FormEvent } from 'react'
import { Navigate } from 'react-router'
import { useAuth } from '../auth/auth-context'
import { SHOP_MASCOT, SHOP_NAME } from '../brand'
import { DemoLabel } from '../demo/DemoLabel'
import { supabase } from '../lib/supabase'
import { LoadError } from './StaffPage'
import '../customer/fonts'
import '../customer/customer.css'
import './login.css'

// D5: email + password. No sign-up and no "forgot password" here: accounts
// are created and reset by the developer in the Supabase dashboard.

const WRONG_LOGIN = 'อีเมลหรือรหัสผ่านไม่ถูกต้อง'
const LOGIN_FAILED = 'เข้าสู่ระบบไม่สำเร็จ กรุณาลองใหม่'

export function LoginPage() {
  const { state, notice, clearNotice, loadError } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (state.kind === 'signedIn' && state.role !== null) return <Navigate to="/" replace />
  if (loadError) return <LoadError />

  // Also busy while the role of a just-logged-in user is loading.
  const busy = submitting || state.kind !== 'signedOut'

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setSubmitting(true)
    setError(null)
    clearNotice()

    const { error: signInError } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    })
    setSubmitting(false)
    if (signInError) {
      // Never say which field was wrong.
      setError(signInError.code === 'invalid_credentials' ? WRONG_LOGIN : LOGIN_FAILED)
      setPassword('')
    }
    // On success the auth state changes, the role is loaded, and the
    // redirect above takes over.
  }

  return (
    <div className="cm lg" data-page="login">
      <div className="lg-frame">
        <div className="lg-shop">
          <img className="lg-mascot" src={SHOP_MASCOT} alt="" width={512} height={512} />
          <p className="lg-name">{SHOP_NAME}</p>
          <p className="lg-pitch">สั่งผ่าน QR ส่งเข้าครัว เก็บเงิน และดูกำไรในที่เดียว</p>
        </div>
        <main className="lg-card">
          <h1 className="lg-title">เข้าสู่ระบบพนักงาน</h1>
          <DemoLabel text="login" className="lg-note" />
          {notice && (
            <p className="lg-alert" role="alert">
              {notice}
            </p>
          )}
          <form className="lg-form" onSubmit={(e) => void handleSubmit(e)}>
            <label className="lg-field">
              อีเมล{' '}
              <input
                className="lg-input"
                type="email"
                name="email"
                autoComplete="username"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            <label className="lg-field">
              รหัสผ่าน{' '}
              <input
                className="lg-input"
                type="password"
                name="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {error && (
              <p className="lg-alert" role="alert">
                {error}
              </p>
            )}
            <button className="cm-button lg-submit" type="submit" disabled={busy}>
              {busy ? 'กำลังเข้าสู่ระบบ…' : 'เข้าสู่ระบบ'}
            </button>
          </form>
        </main>
      </div>
    </div>
  )
}
