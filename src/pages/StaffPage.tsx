import { lazy, Suspense, useState, type ReactNode } from 'react'
import { Link, matchPath, Navigate, useLocation } from 'react-router'
import { guardPage, type Page } from '../auth/access'
import { NO_ROLE_MESSAGE, useAuth } from '../auth/auth-context'
import { SHOP_MASCOT, SHOP_NAME } from '../brand'
import { KitchenAccountOffline, KitchenScreen } from '../kitchen/KitchenScreen'
import { WAITER_TEXT } from '../waiter/texts'
import { WaiterScreen } from '../waiter/WaiterScreen'
import { ManagerHead } from '../manager/ManagerHead'
import { ManagerShell } from '../manager/ManagerShell'
import { useWide } from '../waiter/use-wide'
import { managerNav } from './manager-nav'
import { MANAGER_EXPORT, MANAGER_MENU, PAGE_TITLE, pathFor } from './paths'
import '../customer/fonts'
import '../waiter/waiter.css'
import './staff.css'

// Page shells for T1.4. /kitchen is the kitchen screen (T6.1), /waiter and
// /waiter/table/:tableId the waiter screen (T7.1). /manager is the overview,
// with /manager/menu (T2.4) and /manager/export (T9.4) beside it.

// T2.4: chunks of their own, so the customer's pages do not download them.
const ManagerOverviewPage = lazy(() => import('../manager/OverviewPage'))
const ManagerMenuPage = lazy(() => import('../manager/MenuPage'))
const ManagerExportPage = lazy(() => import('../manager/ExportPage'))

/** The look of the pages here that have no screen of their own: the shop's white head, then one card in the middle. */
function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="wt sp">
      <header className="wt-header wt-header--table">
        <img className="wt-mascot" src={SHOP_MASCOT} alt="" width={46} height={46} />
        <p className="sp-shop">{SHOP_NAME}</p>
      </header>
      <main className="wt-center">
        <div className="sp-card">{children}</div>
      </main>
    </div>
  )
}

export function Loading() {
  return (
    <Frame>
      <p className="wt-big wt-big--muted">กำลังโหลด…</p>
    </Frame>
  )
}

/** Logged in, but loading the role failed (e.g. no network). */
export function LoadError() {
  const { retry, signOut } = useAuth()
  return (
    <Frame>
      <p className="wt-big" role="alert">
        โหลดข้อมูลบัญชีไม่สำเร็จ
      </p>
      <div className="sp-actions">
        <button type="button" className="wt-retry" onClick={retry}>
          ลองใหม่
        </button>
        <button type="button" className="wt-retry" onClick={() => void signOut()}>
          ออกจากระบบ
        </button>
      </div>
    </Frame>
  )
}

export function NoRole() {
  return (
    <Frame>
      <p className="wt-big" role="alert">
        {NO_ROLE_MESSAGE}
      </p>
    </Frame>
  )
}

export function StaffPage({ page }: { page: Page }) {
  const auth = useAuth()
  // The kitchen screen runs unattended: without a network it says so and
  // tries again by itself (T6.1), instead of waiting for a button press.
  // The waiter screen shows the same page (T7.1, owner's Q8).
  if (auth.loadError) {
    if (page === 'kitchen') return <KitchenAccountOffline retry={auth.retry} />
    if (page === 'waiter') return <KitchenAccountOffline retry={auth.retry} title={WAITER_TEXT.title} />
    return <LoadError />
  }

  const guard = guardPage(auth.state, page)
  switch (guard.kind) {
    case 'loading':
      return <Loading />
    case 'toLogin':
      return <Navigate to="/login" replace />
    case 'noRole':
      return <NoRole />
    case 'forbidden':
      return (
        <Frame>
          <h1 className="wt-big">ไม่มีสิทธิ์เข้าหน้านี้</h1>
          <Link className="wt-retry" to={pathFor(guard.home)}>
            กลับไป{PAGE_TITLE[guard.home]}
          </Link>
        </Frame>
      )
    case 'allowed':
      return <PageShell page={page} />
  }
}

function PageShell({ page }: { page: Page }) {
  const { state, displayName, signOut } = useAuth()
  const [signingOut, setSigningOut] = useState(false)
  const { pathname } = useLocation()
  const wide = useWide()
  const items = managerNav(state.kind === 'signedIn' ? state.role : null)

  async function handleSignOut() {
    setSigningOut(true)
    await signOut()
    // On success the auth state becomes "signed out" and the guard above
    // redirects to /login.
    setSigningOut(false)
  }

  const account = { displayName, onSignOut: () => void handleSignOut(), signingOut }
  if (page === 'waiter') return <WaiterScreen links={items ?? []} {...account} />
  if (!items) return <KitchenScreen account={account} />

  const { to: here, label } = items.find((i) => matchPath(i.to, pathname)) ?? items[0]
  return (
    <ManagerShell wide={wide} here={here} items={items} kitchen={page === 'kitchen'} {...account}>
      {page === 'kitchen' ? (
        <KitchenScreen account={null} />
      ) : (
        <Suspense
          fallback={
            <div className="wt sp">
              <ManagerHead title={label} />
              <main className="wt-center wt-big wt-big--muted">กำลังโหลด…</main>
            </div>
          }
        >
          {here === MANAGER_MENU.path ? <ManagerMenuPage /> : here === MANAGER_EXPORT.path ? <ManagerExportPage /> : <ManagerOverviewPage />}
        </Suspense>
      )}
    </ManagerShell>
  )
}
