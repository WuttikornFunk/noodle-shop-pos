// T2.4 part 2: /manager/menu, switching menu rows on / off and changing prices
// and costs (manager only, StaffPage checks). Loaded lazily, so none of it is
// in the customer's bundle. Data only through the manager_* functions (the
// pictures: menu_items). Prices, costs and profits are shown as the database
// sent them (D3). Design: docs/design/manager-ui.md section 4.

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { CannotConnect, Loading } from '../waiter/parts'
import { COST_MAX, type Cost, type Costs } from './costs'
import { DishPicture } from './DishPicture'
import { extraBoxes, type ExtraBox } from './extras'
import { ManagerHead } from './ManagerHead'
import type { Change, LastChange, ManagerGroup, ManagerItem, ManagerMenu, ManagerOption, PriceKind } from './menu'
import { NoticeBar } from './NoticeBar'
import { usePictures, type Pictures } from './pictures'
import { showNumber } from './report-view'
import { parsePriceText, priceInRange, PRICE_MAX_DIGITS, PRICE_RANGE } from './save'
import type { SheetChange } from './sheet-save'
import { MANAGER_TEXT as T } from './texts'
import { useManagerMenu, type MenuChange } from './use-manager-menu'
import { allVariantsClosed, leavesGroupShort, visibleRows, type Chip } from './view'
import '../waiter/waiter.css'
import './manager.css'

/** The sheet: what was pressed. `price` and `cost` are the values read then; they are sent as the expected ones. */
type PriceTarget = {
  kind: PriceKind
  id: number
  name: string
  price: number
  cost: Cost
  usedBy: number | null
  /** an option's row has no room for its last changes: the sheet says them. A dish's card says its own. */
  lastChange: LastChange
}

type LastOption = { group: ManagerGroup; option: ManagerOption }

type RowActions = {
  /** no editing: a change is being saved, or the connection is down */
  locked: boolean
  saving: MenuChange | null
  costs: Costs
  switchTo: (change: Change) => void
  editPrice: (target: PriceTarget) => void
}

const WHEN = new Intl.DateTimeFormat('th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

function LastChangeLine({ change }: { change: LastChange }) {
  if (!change) return null
  return <p className="mg-last">{T.lastChange(change.byName, WHEN.format(change.at))}</p>
}

/** The cost and the profit of one piece. Something free earns nothing: no cost is missing from any profit then. */
function CostLine({ cost: { cost, profit }, price }: { cost: Cost; price: number }) {
  if (cost === null || profit === null) return <p className={price > 0 ? 'mg-cost mg-cost--none' : 'mg-cost'}>{T.noCost}</p>
  return <p className="mg-cost">{T.cost(cost, showNumber(profit))}</p>
}

function LastCostLine({ cost: { lastChange } }: { cost: Cost }) {
  if (!lastChange) return null
  return <p className="mg-last">{T.lastCostChange(lastChange.byName, WHEN.format(lastChange.at))}</p>
}

function Switch({ name, on, change, actions, short }: { name: string; on: boolean; change: Change; actions: RowActions; short?: boolean }) {
  const saving =
    actions.saving?.type === 'available' && actions.saving.kind === change.kind && actions.saving.id === change.id
  return (
    <button
      type="button"
      role="switch"
      className="mg-switch"
      aria-checked={on}
      aria-label={T.sellLabel(name)}
      aria-busy={saving}
      disabled={actions.locked}
      onClick={() => actions.switchTo(change)}
    >
      {/* short: the columns stay in line; the notice at the bottom says it in words */}
      {saving ? (short ? T.savingShort : T.saving) : on ? T.on : T.off}
    </button>
  )
}

/** A row without its own answer (made between the two readings): no cost known. */
const NO_COST: Cost = { cost: null, profit: null, lastChange: null }

/** The row's name with its price under it, then "ราคา / ทุน" (the switch follows). */
function Price({ rowName, target, label, actions }: { rowName: string; target: PriceTarget; label: string; actions: RowActions }) {
  const saving = actions.saving?.type === 'sheet' && actions.saving.kind === target.kind && actions.saving.id === target.id
  return (
    <>
      <span className="mg-row-name">
        {rowName}
        <span className="mg-price">{label}</span>
      </span>
      <button
        type="button"
        className="wt-btn wt-btn--small mg-edit"
        aria-label={T.editPriceLabel(target.name)}
        aria-busy={saving}
        disabled={actions.locked}
        onClick={() => actions.editPrice(target)}
      >
        {saving ? T.saving : T.editPrice}
      </button>
    </>
  )
}

function ItemCard({ item, pictures, actions }: { item: ManagerItem; pictures: Pictures; actions: RowActions }) {
  return (
    <section className={item.isAvailable ? 'mg-card' : 'mg-card mg-card--off'} aria-label={item.name}>
      <div className="mg-card-head">
        <DishPicture id={item.itemId} pictures={pictures} size={84} />
        <h3 className="mg-name">{item.name}</h3>
        <Switch
          name={item.name}
          on={item.isAvailable}
          change={{ type: 'available', kind: 'item', id: item.itemId, expected: item.isAvailable, available: !item.isAvailable }}
          actions={actions}
        />
      </div>
      {!item.isAvailable && <p className="mg-badge">{T.closedBadge}</p>}
      {item.isAvailable && allVariantsClosed(item) && <p className="mg-badge">{T.allVariantsClosed}</p>}
      {item.needsConfirm && <p className="mg-hidden">{T.hidden}</p>}
      <LastChangeLine change={item.lastChange} />
      <ul className="mg-rows">
        {item.variants.map((v) => {
          const name = `${item.name} ${v.name}`
          const cost = actions.costs.variant.get(v.variantId) ?? NO_COST
          return (
            <li key={v.variantId} className="mg-row">
              <div className="mg-row-line">
                <Price
                  rowName={v.name}
                  target={{ kind: 'variant', id: v.variantId, name, price: v.price, cost, usedBy: null, lastChange: null }}
                  label={T.baht(v.price)}
                  actions={actions}
                />
                <Switch
                  name={name}
                  on={v.isAvailable}
                  change={{ type: 'available', kind: 'variant', id: v.variantId, expected: v.isAvailable, available: !v.isAvailable }}
                  actions={actions}
                />
              </div>
              <CostLine cost={cost} price={v.price} />
              {!v.isAvailable && <p className="mg-badge">{T.closedBadge}</p>}
              {v.needsConfirm && <p className="mg-hidden">{T.hidden}</p>}
              <LastChangeLine change={v.lastChange} />
              <LastCostLine cost={cost} />
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** The cost under an option's name. Something free has none to miss. */
function OptionCost({ cost: { cost, profit }, price }: { cost: Cost; price: number }) {
  if (cost !== null && profit !== null) return <p className="mg-cost">{T.optionCost(cost, showNumber(profit))}</p>
  return price > 0 ? <p className="mg-cost mg-cost--none">{T.noCost}</p> : null
}

function OptionRow({ group, option: o, actions }: { group: ManagerGroup; option: ManagerOption; actions: RowActions }) {
  const name = `${group.name} ${o.name}`
  const cost = actions.costs.option.get(o.optionId) ?? NO_COST
  const saving = actions.saving?.type === 'sheet' && actions.saving.kind === 'option' && actions.saving.id === o.optionId
  return (
    <li className={o.isAvailable ? 'mg-opt' : 'mg-opt mg-opt--off'}>
      <p className="mg-opt-line">
        <span className="mg-opt-name">{o.name}</span>
        {o.priceDelta > 0 && <span className="mg-opt-price">{T.optionPrice(o.priceDelta)}</span>}
      </p>
      <div className="mg-opt-under">
        <OptionCost cost={cost} price={o.priceDelta} />
        {!o.isAvailable && <p className="mg-badge">{T.closedBadge}</p>}
        {o.needsConfirm && <p className="mg-hidden">{T.hidden}</p>}
      </div>
      <button
        type="button"
        className="mg-edit"
        aria-label={T.editPriceLabel(name)}
        aria-busy={saving}
        disabled={actions.locked}
        onClick={() =>
          actions.editPrice({
            kind: 'option',
            id: o.optionId,
            name,
            price: o.priceDelta,
            cost,
            usedBy: group.itemCount,
            lastChange: o.lastChange,
          })
        }
      >
        {saving ? T.savingShort : T.editShort}
      </button>
      <Switch
        short
        name={name}
        on={o.isAvailable}
        change={{ type: 'available', kind: 'option', id: o.optionId, expected: o.isAvailable, available: !o.isAvailable }}
        actions={actions}
      />
    </li>
  )
}

/** One white box of "ของเพิ่ม": its groups one under the other, a row for each option. */
function Extras({ box, actions }: { box: ExtraBox; actions: RowActions }) {
  const text = T.extraBoxes[box.kind]
  return (
    <div className="mg-extras" data-kind={box.kind}>
      <h2>{text.title}</h2>
      <p className="mg-extras-hint">{text.hint}</p>
      {box.groups.map((g) => (
        <section key={g.groupId} aria-label={g.name}>
          <div className="mg-extras-head">
            <h3>{g.name}</h3>
            <p className="mg-extras-used">
              {T.usedBy(g.itemCount)}
              {g.minSelect > 0 && ` · ${T.required}`}
            </p>
          </div>
          <ul>
            {g.options.map((o) => (
              <OptionRow key={o.optionId} group={g} option={o} actions={actions} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

/** The bottom sheet of the other staff pages; Esc closes it. */
function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    }
  }
  return (
    <div className="wt-overlay">
      <div className="wt-sheet" role="dialog" aria-modal="true" aria-labelledby="mg-sheet-title" onKeyDown={onKeyDown}>
        <h2 id="mg-sheet-title" className="wt-sheet-title">
          {title}
        </h2>
        {children}
      </div>
    </div>
  )
}

const costText = (cost: number | null) => (cost === null ? T.costNone : T.baht(cost))

/** One box of the sheet: digits only. */
function NumberBox({
  id,
  label,
  text,
  onText,
  problem,
  hint,
  first,
}: {
  id: string
  label: string
  text: string
  onText: (text: string) => void
  problem: string | null
  hint?: string
  first?: RefObject<HTMLInputElement | null>
}) {
  return (
    <div className="mg-box">
      <label className="wt-sheet-label" htmlFor={id}>
        {label}
      </label>
      <div className="wt-cash-row">
        <input
          ref={first}
          id={id}
          className="wt-cash-input"
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="off"
          maxLength={PRICE_MAX_DIGITS}
          aria-describedby={hint ? `${id}-hint` : undefined}
          value={text}
          onChange={(e) => onText(e.target.value.replace(/[^0-9]/g, ''))}
        />
        <span className="wt-cash-unit">{T.bahtUnit}</span>
      </div>
      {hint && (
        <p id={`${id}-hint`} className="mg-used">
          {hint}
        </p>
      )}
      {problem && (
        <p className="wt-sheet-error" role="alert">
          {problem}
        </p>
      )}
    </div>
  )
}

/** Two steps: type the price and the cost, then confirm "old → new" of what is changed. */
function PriceSheet({
  target,
  stale,
  onSave,
  onClose,
}: {
  target: PriceTarget
  stale: boolean
  onSave: (change: SheetChange) => void
  onClose: () => void
}) {
  const { kind, id } = target
  const [priceText, setPriceText] = useState(String(target.price))
  const [costTyped, setCostTyped] = useState(target.cost.cost === null ? '' : String(target.cost.cost))
  const [confirming, setConfirming] = useState(false)
  const input = useRef<HTMLInputElement | null>(null)
  const back = useRef<HTMLButtonElement | null>(null)
  const price = parsePriceText(priceText)
  const range = PRICE_RANGE[kind]
  const cost = costTyped === '' ? null : parsePriceText(costTyped)
  const costOk = cost === null || cost <= COST_MAX
  const priceOk = price !== null && priceInRange(kind, price)
  const change: SheetChange = {
    type: 'sheet',
    kind,
    id,
    price: priceOk && price !== target.price ? { type: 'price', kind, id, expected: target.price, price } : null,
    cost: costOk && cost !== target.cost.cost ? { kind, id, expected: target.cost.cost, cost } : null,
  }
  const canNext = priceOk && costOk && (change.price !== null || change.cost !== null)

  useEffect(() => {
    if (confirming) back.current?.focus()
    else input.current?.focus()
  }, [confirming])

  return (
    <Sheet title={T.sheetTitle(target.name)} onClose={onClose}>
      {target.usedBy !== null && (
        <div>
          <p className="mg-used">{T.usedBy(target.usedBy)}</p>
          <LastChangeLine change={target.lastChange} />
          <LastCostLine cost={target.cost} />
        </div>
      )}
      {!confirming ? (
        <form
          className="mg-step"
          onSubmit={(e) => {
            e.preventDefault()
            if (canNext) setConfirming(true)
          }}
        >
          <p>{T.currentPrice(target.price)}</p>
          <NumberBox
            id="mg-price-input"
            first={input}
            label={T.newPrice}
            text={priceText}
            onText={setPriceText}
            problem={price !== null && !priceOk ? T.invalidPrice(range.min, range.max) : null}
          />
          <NumberBox
            id="mg-cost-input"
            label={T.newCost}
            text={costTyped}
            onText={setCostTyped}
            hint={T.emptyCost}
            problem={costOk ? null : T.invalidCost(COST_MAX)}
          />
          <p className="mg-profit">
            {target.cost.profit === null ? T.noCost : T.profitNow(showNumber(target.cost.profit))}
            <span>{T.profitLater}</span>
          </p>
          <div className="wt-sheet-actions">
            <button type="button" className="wt-btn" onClick={onClose}>
              {T.goBack}
            </button>
            <button type="submit" className="wt-btn wt-btn--primary" disabled={!canNext}>
              {T.next}
            </button>
          </div>
        </form>
      ) : (
        <div className="mg-step">
          {change.price && <p className="mg-confirm">{T.priceChange(target.name, target.price, change.price.price)}</p>}
          {change.cost && <p className="mg-confirm">{T.costChange(costText(change.cost.expected), costText(change.cost.cost))}</p>}
          <p className="mg-used">{T.newOrdersOnly}</p>
          <div className="wt-sheet-actions">
            <button ref={back} type="button" className="wt-btn" onClick={() => setConfirming(false)}>
              {T.goBack}
            </button>
            <button
              type="button"
              className="wt-btn wt-btn--primary"
              disabled={stale}
              onClick={() => {
                onSave(change)
                onClose()
              }}
            >
              {T.confirm}
            </button>
          </div>
        </div>
      )}
    </Sheet>
  )
}

function LastOptionSheet({
  last,
  stale,
  onConfirm,
  onClose,
}: {
  last: LastOption
  stale: boolean
  onConfirm: () => void
  onClose: () => void
}) {
  const back = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    back.current?.focus()
  }, [])
  return (
    <Sheet title={T.lastTitle(last.option.name)} onClose={onClose}>
      <p className="mg-warning" role="alert">
        {T.lastWarning(last.group.name, last.group.itemCount)}
      </p>
      <p className="mg-used">{T.ordersKept}</p>
      <div className="wt-sheet-actions">
        <button ref={back} type="button" className="wt-btn" onClick={onClose}>
          {T.goBack}
        </button>
        <button type="button" className="wt-btn wt-btn--primary" disabled={stale} onClick={onConfirm}>
          {T.lastConfirm}
        </button>
      </div>
    </Sheet>
  )
}

function Rows({
  menu,
  pictures,
  actions,
  chip,
  setChip,
}: {
  menu: ManagerMenu
  pictures: Pictures
  actions: RowActions
  chip: Chip | null
  setChip: (chip: Chip) => void
}) {
  const [query, setQuery] = useState('')
  const [onlyClosed, setOnlyClosed] = useState(false)
  const chosen: Chip = chip ?? menu.categories[0]?.categoryId ?? 'extras'
  const everywhere = query.trim() !== '' || onlyClosed
  const rows = visibleRows(menu, { chip: chosen, query, onlyClosed })
  const chips: { id: Chip; label: string; picture: number | null }[] = [
    // the first dish that has one, as on the customer's menu
    ...menu.categories.map((c) => ({
      id: c.categoryId,
      label: c.name,
      picture: c.items.find((i) => pictures.has(i.itemId))?.itemId ?? null,
    })),
    { id: 'extras', label: T.extras, picture: null },
  ]
  const at = Math.max(0, chips.findIndex((c) => c.id === chosen))
  // The cards come in from the side of the category that was pressed.
  const [from, setFrom] = useState<'left' | 'right'>('right')
  const row = useRef<HTMLDivElement>(null)

  return (
    <>
      <div className="mg-filters">
        <input
          type="search"
          className="mg-search"
          aria-label={T.search}
          placeholder={T.search}
          autoComplete="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <label className="mg-only">
          <input type="checkbox" checked={onlyClosed} onChange={(e) => setOnlyClosed(e.target.checked)} />
          {T.onlyClosed}
        </label>
      </div>
      <div className="mg-chips" ref={row}>
        <div className="mg-chips-row" role="group" aria-label={T.chips}>
          {!everywhere && (
            <span className="mg-chip-slider" aria-hidden="true" style={{ transform: `translateX(calc(${at} * (100% + var(--mg-gap))))` }} />
          )}
          {chips.map((c, i) => (
            <button
              key={c.id}
              type="button"
              className="mg-chip"
              // a search or the filter looks through every section
              aria-pressed={!everywhere && c.id === chosen}
              onClick={(e) => {
                setFrom(i < at ? 'left' : 'right')
                setChip(c.id)
                setQuery('')
                setOnlyClosed(false)
                bringIntoView(row.current, e.currentTarget)
              }}
            >
              <DishPicture id={c.picture} pictures={pictures} size={56} />
              {c.label}
            </button>
          ))}
        </div>
      </div>

      <div key={everywhere ? 'all' : chosen} className="mg-list" data-from={from}>
        {rows.categories.length === 0 && rows.groups.length === 0 && (
          <p className="wt-empty">{onlyClosed && query.trim() === '' ? T.nothingClosed : T.nothing}</p>
        )}
        {rows.categories.map((c) => (
          <div key={c.categoryId} className="mg-section">
            <h2 className="wt-heading">{c.name}</h2>
            <div className="mg-cards">
              {c.items.map((item) => (
                <ItemCard key={item.itemId} item={item} pictures={pictures} actions={actions} />
              ))}
            </div>
          </div>
        ))}
        {rows.groups.length > 0 && (
          <div className="mg-extras-boxes">
            {extraBoxes(rows.groups, menu.optionGroups).map((box) => (
              <Extras key={box.kind} box={box} actions={actions} />
            ))}
          </div>
        )}
      </div>
    </>
  )
}

/** Scrolls the row of cards only, so that the pressed one and its neighbours show. */
function bringIntoView(row: HTMLElement | null, card: HTMLElement) {
  if (!row) return
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  row.scrollTo({ left: card.offsetLeft - (row.clientWidth - card.offsetWidth) / 2, behavior: calm ? 'auto' : 'smooth' })
}

export default function MenuPage() {
  const data = useManagerMenu()
  const pictures = usePictures()
  const [chip, setChip] = useState<Chip | null>(null)
  const [priceTarget, setPriceTarget] = useState<PriceTarget | null>(null)
  const [lastOption, setLastOption] = useState<LastOption | null>(null)
  const { menu, costs, stale, saving, notice } = data

  const actions: RowActions = {
    locked: stale || saving !== null,
    saving,
    costs: costs ?? { variant: new Map(), option: new Map() },
    switchTo(change) {
      if (change.type === 'available' && change.kind === 'option' && !change.available) {
        // the whole group, not the rows the filter left
        const group = menu?.optionGroups.find((g) => g.options.some((o) => o.optionId === change.id))
        const option = group?.options.find((o) => o.optionId === change.id)
        if (group && option && leavesGroupShort(group, change.id)) {
          setLastOption({ group, option })
          return
        }
      }
      data.save(change)
    },
    editPrice: setPriceTarget,
  }

  return (
    <div className="wt mg" data-page="manager-menu">
      <ManagerHead title={T.title} live={menu === null ? (data.cannotConnect ? false : null) : !stale} />

      {stale && (
        <div className="wt-banner" role="alert">
          <p className="wt-banner-text">{data.notAllowed ? T.notAllowed : T.dropped}</p>
        </div>
      )}

      {menu === null ? (
        data.notAllowed ? (
          <main className="wt-center">
            <p className="wt-big" role="alert">
              {T.notAllowed}
            </p>
          </main>
        ) : data.cannotConnect ? (
          <CannotConnect onRetry={data.reload} />
        ) : (
          <Loading />
        )
      ) : (
        <main className={stale ? 'wt-main mg-main--stale' : 'wt-main'}>
          <Rows menu={menu} pictures={pictures} actions={actions} chip={chip} setChip={setChip} />
        </main>
      )}

      <NoticeBar
        saving={
          saving && (
            <>
              <p>{T.saving}</p>
              {saving.type === 'available' && !saving.available && <p>{T.ordersKept}</p>}
            </>
          )
        }
        notice={notice}
        locked={stale}
        onRetry={data.save}
        onDismiss={data.dismiss}
      />

      {priceTarget && (
        <PriceSheet target={priceTarget} stale={stale} onSave={data.save} onClose={() => setPriceTarget(null)} />
      )}
      {lastOption && (
        <LastOptionSheet
          last={lastOption}
          stale={stale}
          onClose={() => setLastOption(null)}
          onConfirm={() => {
            const id = lastOption.option.optionId
            data.save({ type: 'available', kind: 'option', id, expected: true, available: false })
            setLastOption(null)
          }}
        />
      )}
    </div>
  )
}
