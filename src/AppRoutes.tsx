import { Navigate, Route, Routes } from 'react-router'
import { guardRoot } from './auth/access'
import { useAuth } from './auth/auth-context'
import { BillPage } from './customer/BillPage'
import { ReceiptPage } from './customer/ReceiptPage'
import { CartPage } from './customer/CartPage'
import { CustomerMenuScreen } from './customer/CustomerMenuPage'
import { CustomerShell } from './customer/CustomerShell'
import { DishPage } from './customer/DishPage'
import { SentPage } from './customer/SentPage'
import { LoginPage } from './pages/LoginPage'
import { pathFor } from './pages/paths'
import { LoadError, Loading, NoRole, StaffPage } from './pages/StaffPage'
import { ManagerBarLayout } from './staff-ui/ManagerBar'
import { WaiterAlertsLayout } from './waiter/WaiterAlerts'
import { WaiterSent } from './waiter/WaiterOrderShell'
import { TakeawaySent } from './waiter/WaiterTakeawayShell'

function RootRedirect() {
  const auth = useAuth()
  if (auth.loadError) return <LoadError />
  const guard = guardRoot(auth.state)
  switch (guard.kind) {
    case 'loading':
      return <Loading />
    case 'toLogin':
      return <Navigate to="/login" replace />
    case 'noRole':
      return <NoRole />
    case 'toHome':
      return <Navigate to={pathFor(guard.home)} replace />
  }
}

// Staff pages check the login (StaffPage / RootRedirect). /t/:token is the
// customer's pages (T5.2 menu, T5.3b dish and cart under one layout that
// resolves the token once): public, it never reads the auth state, so a staff
// login left on the same browser neither blocks nor redirects it.
// Tested by AppRoutes.test.tsx.
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/t/:token" element={<CustomerShell />}>
        <Route index element={<CustomerMenuScreen />} />
        <Route path="item/:itemId" element={<DishPage />} />
        <Route path="cart" element={<CartPage />} />
        <Route path="sent" element={<SentPage />} />
        <Route path="bill" element={<BillPage />} />
      </Route>
      {/* T8.1: the receipt page, public like /t/:token (no login, no table token). */}
      <Route path="/r/:token" element={<ReceiptPage />} />
      <Route path="/" element={<RootRedirect />} />
      <Route path="/login" element={<LoginPage />} />
      {/* The manager's bar at the bottom of a narrow screen; nothing for the other roles. */}
      <Route element={<ManagerBarLayout />}>
        <Route path="/kitchen" element={<StaffPage page="kitchen" />} />
        {/* T6.3: the new-order watcher stays mounted across every waiter page. */}
        <Route element={<WaiterAlertsLayout />}>
          <Route path="/waiter" element={<StaffPage page="waiter" />} />
          <Route path="/waiter/table/:tableId" element={<StaffPage page="waiter" />} />
          {/* T7.5: the bill page after taking money (waiter / manager, as /waiter). */}
          <Route path="/waiter/bill/:billId" element={<StaffPage page="waiter" />} />
          {/* T7.2: the waiter orders for a table with the customer's menu, dish and
              cart pages (WaiterOrderShell gives them the waiter's paths, sender,
              header and cart keys). "sent" has no page: it goes on to the table. */}
          <Route path="/waiter/table/:tableId/order" element={<StaffPage page="waiter" />}>
            <Route index element={<CustomerMenuScreen />} />
            <Route path="item/:itemId" element={<DishPage />} />
            <Route path="cart" element={<CartPage />} />
            <Route path="sent" element={<WaiterSent />} />
          </Route>
          {/* T7.3: a NEW takeaway (name first, the slot is chosen when sending):
              the same shared order pages; "sent" goes on to the slot's table page. */}
          <Route path="/waiter/takeaway/order" element={<StaffPage page="waiter" />}>
            <Route index element={<CustomerMenuScreen />} />
            <Route path="item/:itemId" element={<DishPage />} />
            <Route path="cart" element={<CartPage />} />
            <Route path="sent" element={<TakeawaySent />} />
          </Route>
        </Route>
        <Route path="/manager" element={<StaffPage page="manager" />} />
        <Route path="/manager/menu" element={<StaffPage page="manager" />} />
        <Route path="/manager/export" element={<StaffPage page="manager" />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}
