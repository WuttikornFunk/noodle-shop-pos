import { SHOP_MASCOT } from '../brand'
import { LiveBadge } from '../waiter/parts'
import { useWide } from '../waiter/use-wide'
import './shell.css'

/** The top of a manager's page: white with the cartoon on a narrow screen; on a wide one the rail has the cartoon. */
export function ManagerHead({ title, live = null }: { title: string; live?: boolean | null }) {
  const wide = useWide()
  return (
    <header className="wt-header wt-header--table mw-head">
      {!wide && <img className="wt-mascot" src={SHOP_MASCOT} alt="" width={46} height={46} />}
      <h1 className="wt-title wt-title--table">{title}</h1>
      <LiveBadge live={live} />
    </header>
  )
}
