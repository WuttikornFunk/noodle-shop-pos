import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { DemoLabel } from '../demo/DemoLabel'
import { appMode } from '../demo/mode'
import { addLine, MAX_LINE_QUANTITY, replaceLine, type CartLine, type Dining } from './cart'
import { cameFrom, useOrder } from './customer-context'
import {
  blockBadge,
  buildOrderLine,
  canOrderDish,
  clampNote,
  displayBlocks,
  firstMissing,
  groupIsFull,
  initialSelection,
  lineDisplay,
  missingText,
  NOTE_MAX,
  noteLength,
  optionPriceText,
  selectionFromLine,
  selectVariant,
  setOptionQuantity,
  shownTitle,
  toggleOption,
  usesChips,
  variantHeading,
  variantMode,
  type DisplayBlock,
  type Dish,
  type DishGroup,
  type Missing,
  type OptionRow,
  type Selection,
} from './dish-model'
import { newKey } from './new-key'
import { BackIcon, Message } from './parts'
import { ADD_TEXT, PRICE_TEXT } from './texts'
import { PlaceholderIcon } from './PlaceholderIcon'
import { reasonText } from './reason-text'
import { usePrice } from './use-price'

// T5.3b: /t/:token/item/:itemId, choose the options of one dish, then add
// it to the cart. ?edit=<line key> edits that cart line instead.
// Design: docs/design/customer-ui.md ("หน้าเลือกตัวเลือก").
//
// Rule D3: the price on the button is price_cart's for this one line. It is
// asked only once the choice is complete; option prices are shown as read
// ("+10"). Nothing here computes money.
// T7.2 (Q5ก): links come from useOrder (paths).

export function DishPage() {
  const { itemId } = useParams()
  const [params] = useSearchParams()
  const { paths, session, cart } = useOrder()
  const navigate = useNavigate()
  const location = useLocation()
  const from = cameFrom(location.state)

  const dish = session.dishes.get(Number(itemId))
  const editKey = params.get('edit')
  // An edit link to a line that is gone (removed in another tab) -> add mode.
  const editing = editKey !== null ? cart.find((l) => l.key === editKey && l.item_id === dish?.id) : undefined

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [itemId])

  const back = () => {
    if (from) navigate(-1)
    else navigate(editing ? paths.cart : paths.menu, { replace: true })
  }

  if (!dish || !canOrderDish(dish)) {
    return (
      <Message
        text={dish ? 'รายการนี้หมดแล้ว' : 'ไม่มีรายการนี้ในเมนู'}
        action={
          <Link className="cm-button cm-button-link" to={paths.menu} replace>
            กลับไปเลือกเมนู
          </Link>
        }
      />
    )
  }

  return <DishForm key={`${dish.id}-${editing?.key ?? 'new'}`} dish={dish} editing={editing} onDone={back} onBack={back} />
}

function DishForm({
  dish,
  editing,
  onDone,
  onBack,
}: {
  dish: Dish
  editing: CartLine | undefined
  onDone: () => void
  onBack: () => void
}) {
  const { paths, updateCart, announce, defaultDining } = useOrder()
  const cameFromCart = cameFrom(useLocation().state) !== 'menu'
  const [sel, setSel] = useState<Selection>(() => (editing ? selectionFromLine(editing) : initialSelection(dish, defaultDining)))
  const [highlight, setHighlight] = useState<string | null>(null)
  const [limitNote, setLimitNote] = useState<string | null>(null)
  const highlightTimer = useRef(0)
  useEffect(() => () => window.clearTimeout(highlightTimer.current), [])

  const missing = firstMissing(dish, sel)
  const line = buildOrderLine(dish, sel)
  // Same array while the line does not change: usePrice needs that.
  const lineJson = line ? JSON.stringify(line) : null
  const lines = useMemo(() => (lineJson ? [JSON.parse(lineJson)] : null), [lineJson])
  const price = usePrice(lines)

  const mode = variantMode(dish.variants)
  const heading = variantHeading(mode)
  const blocks = displayBlocks(dish.groups)

  const goToMissing = (m: Missing) => {
    const id = m.kind === 'variant' ? 'cd-variants' : blockDomId(blocks.find((b) => b.groups.some((g) => g.id === m.groupId))!)
    const el = document.getElementById(id)
    if (!el) return
    el.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' })
    el.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus({ preventScroll: true })
    setHighlight(id)
    window.clearTimeout(highlightTimer.current)
    highlightTimer.current = window.setTimeout(() => setHighlight(null), 1600)
  }

  const submit = () => {
    if (!line) return
    const display = lineDisplay(dish, sel)
    let result: string = 'added'
    updateCart((cart) => {
      const next = editing ? replaceLine(cart, editing.key, line, display) : addLine(cart, line, display, newKey())
      result = next.result
      return next.cart
    })
    if (result === 'full') {
      setLimitNote(ADD_TEXT.full)
      return
    }
    const capped = result === 'capped' ? ' (สั่งได้ไม่เกิน 50 ต่อรายการ)' : ''
    // shown on the page we go back to (the cart after an edit there, else the menu)
    announce((editing ? 'บันทึกการแก้ไขแล้ว' : ADD_TEXT.added) + capped, editing && cameFromCart ? paths.cart : paths.menu)
    onDone()
  }

  return (
    <div className="cd">
      <div className="cd-photo">
        {dish.imageUrl ? (
          <img src={dish.imageUrl} alt="" width={640} height={640} decoding="async" />
        ) : (
          <span className="cd-no-photo">
            <PlaceholderIcon kind={dish.icon} />
          </span>
        )}
        <button type="button" className="cd-back" onClick={onBack} aria-label="กลับ">
          <BackIcon />
        </button>
      </div>

      <main className="cd-sheet">
        <h1 className="cd-name">{dish.name}</h1>

        {heading && (
          <section
            id="cd-variants"
            className="cd-group"
            data-highlight={highlight === 'cd-variants' ? 'true' : undefined}
            aria-labelledby="cd-variants-h"
          >
            <GroupHead id="cd-variants-h" title={heading} badge={{ text: 'ต้องเลือก 1', required: true }} />
            <div className="cd-rows" role="radiogroup" aria-labelledby="cd-variants-h">
              {dish.variants.map((v) => (
                <label key={v.id} className="cd-row" data-off={!v.is_available ? 'true' : undefined}>
                  <input
                    type="radio"
                    name="cd-variant"
                    className="cd-input"
                    checked={sel.variantId === v.id}
                    disabled={!v.is_available}
                    onChange={() => setSel((s) => selectVariant(dish, s, v.id))}
                  />
                  <span className="cd-mark cd-mark-radio" aria-hidden="true" />
                  <span className="cd-row-name">
                    {v.name}
                    {!v.is_available && <span className="cd-soldout"> หมด</span>}
                  </span>
                  <span className="cd-row-price">{v.price}</span>
                </label>
              ))}
            </div>
          </section>
        )}

        {blocks.map((block) => (
          <Block
            key={block.key}
            block={block}
            sel={sel}
            highlighted={highlight === blockDomId(block)}
            onToggle={(optionId) => setSel((s) => toggleOption(dish, s, optionId))}
            onQuantity={(optionId, q) => setSel((s) => setOptionQuantity(dish, s, optionId, q))}
          />
        ))}

        <DiningChoice value={sel.dining} onChange={(dining) => setSel((s) => ({ ...s, dining }))} />

        <NoteBox value={sel.note} onChange={(note) => setSel((s) => ({ ...s, note }))} />
      </main>

      <div className="cm-bottom-space" />
      <div className="cm-bottombar">
        <div className="cm-bottombar-inner cd-bar">
          {limitNote && (
            <p className="cd-bar-note" role="alert">
              {limitNote}
            </p>
          )}
          <Stepper
            value={sel.quantity}
            min={1}
            max={MAX_LINE_QUANTITY}
            label="จำนวน"
            onChange={(quantity) => setSel((s) => ({ ...s, quantity }))}
          />
          <AddButton
            editing={editing !== undefined}
            missing={missing}
            price={price}
            onMissing={() => missing && goToMissing(missing)}
            onSubmit={submit}
          />
        </div>
      </div>
    </div>
  )
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

function blockDomId(block: DisplayBlock): string {
  return `cd-${block.key}`
}

function GroupHead({ id, title, badge }: { id: string; title: string; badge: { text: string; required: boolean } }) {
  return (
    <div className="cd-group-head">
      <h2 className="cd-group-title" id={id}>
        {title}
      </h2>
      <span className="cd-badge" data-required={badge.required ? 'true' : undefined}>
        {badge.text}
      </span>
    </div>
  )
}

function Block({
  block,
  sel,
  highlighted,
  onToggle,
  onQuantity,
}: {
  block: DisplayBlock
  sel: Selection
  highlighted: boolean
  onToggle: (optionId: number) => void
  onQuantity: (optionId: number, quantity: number) => void
}) {
  const id = blockDomId(block)
  const chips = block.groups.length === 1 && usesChips(block.groups[0])
  return (
    <section id={id} className="cd-group" data-highlight={highlighted ? 'true' : undefined} aria-labelledby={`${id}-h`}>
      <GroupHead id={`${id}-h`} title={shownTitle(block)} badge={blockBadge(block)} />
      {chips ? (
        <Chips group={block.groups[0]} sel={sel} labelledBy={`${id}-h`} onToggle={onToggle} />
      ) : (
        block.groups.map((g) => <Checks key={g.id} group={g} sel={sel} onToggle={onToggle} onQuantity={onQuantity} />)
      )}
    </section>
  )
}

function Chips({
  group,
  sel,
  labelledBy,
  onToggle,
}: {
  group: DishGroup
  sel: Selection
  labelledBy: string
  onToggle: (optionId: number) => void
}) {
  return (
    <div className="cd-chips" role="radiogroup" aria-labelledby={labelledBy}>
      {group.options.map((o) => (
        <label key={o.id} className="cd-chip" data-off={!o.is_available ? 'true' : undefined}>
          <input
            type="radio"
            name={`cd-g-${group.id}`}
            className="cd-input"
            checked={(sel.options[o.id] ?? 0) > 0}
            disabled={!o.is_available}
            onChange={() => onToggle(o.id)}
          />
          <span className="cd-chip-name">{o.name}</span>
          {!o.is_available && <span className="cd-soldout">หมด</span>}
          {optionPriceText(group, o) && <span className="cd-chip-price">{optionPriceText(group, o)}</span>}
        </label>
      ))}
    </div>
  )
}

function Checks({
  group,
  sel,
  onToggle,
  onQuantity,
}: {
  group: DishGroup
  sel: Selection
  onToggle: (optionId: number) => void
  onQuantity: (optionId: number, quantity: number) => void
}) {
  const full = groupIsFull(group, sel)
  const blocked = full && group.options.some((o) => o.is_available && !((sel.options[o.id] ?? 0) > 0))
  return (
    <div className="cd-rows">
      {group.options.map((o) =>
        o.max_quantity > 1 ? (
          <QuantityRow key={o.id} group={group} option={o} sel={sel} full={full} onQuantity={onQuantity} />
        ) : (
          <CheckRow key={o.id} group={group} option={o} sel={sel} full={full} onToggle={onToggle} />
        ),
      )}
      {blocked && <p className="cd-full">เลือกได้ไม่เกิน {group.max} อย่าง ครบแล้ว (เอาที่เลือกออกก่อนถ้าจะเปลี่ยน)</p>}
    </div>
  )
}

function CheckRow({
  group,
  option,
  sel,
  full,
  onToggle,
}: {
  group: DishGroup
  option: OptionRow
  sel: Selection
  full: boolean
  onToggle: (optionId: number) => void
}) {
  const checked = (sel.options[option.id] ?? 0) > 0
  const disabled = !checked && (!option.is_available || full)
  const price = optionPriceText(group, option)
  return (
    <label className="cd-row" data-off={disabled ? 'true' : undefined}>
      <input
        type="checkbox"
        className="cd-input"
        checked={checked}
        disabled={disabled}
        onChange={() => onToggle(option.id)}
      />
      <span className="cd-mark cd-mark-check" aria-hidden="true" />
      <span className="cd-row-name">
        {option.name}
        {!option.is_available && <span className="cd-soldout"> หมด</span>}
      </span>
      {price && <span className="cd-row-price" data-free={price === 'ฟรี' ? 'true' : undefined}>{price}</span>}
    </label>
  )
}

function QuantityRow({
  group,
  option,
  sel,
  full,
  onQuantity,
}: {
  group: DishGroup
  option: OptionRow
  sel: Selection
  full: boolean
  onQuantity: (optionId: number, quantity: number) => void
}) {
  const q = sel.options[option.id] ?? 0
  const canAdd = option.is_available && q < option.max_quantity && (q > 0 || !full)
  const price = optionPriceText(group, option)
  return (
    <div className="cd-row cd-row-qty" data-off={!option.is_available && q === 0 ? 'true' : undefined}>
      <span className="cd-row-name">
        {option.name}
        {!option.is_available && <span className="cd-soldout"> หมด</span>}
        {price && <span className="cd-row-sub">{price} ต่อชิ้น · ได้ถึง {option.max_quantity}</span>}
      </span>
      <Stepper
        value={q}
        min={0}
        max={canAdd ? option.max_quantity : q}
        label={option.name}
        small
        onChange={(n) => onQuantity(option.id, n)}
      />
    </div>
  )
}

export function Stepper({
  value,
  min,
  max,
  label,
  small,
  onChange,
}: {
  value: number
  min: number
  max: number
  label: string
  small?: boolean
  onChange: (n: number) => void
}) {
  return (
    <div className={small ? 'cm-stepper cm-stepper-small' : 'cm-stepper'} role="group" aria-label={label}>
      <button
        type="button"
        className="cm-step"
        aria-label={`ลด${label}`}
        disabled={value <= min}
        onClick={() => onChange(value - 1)}
      >
        −
      </button>
      <output className="cm-step-value" aria-live="polite">
        {value}
      </output>
      <button
        type="button"
        className="cm-step"
        aria-label={`เพิ่ม${label}`}
        disabled={value >= max}
        onClick={() => onChange(value + 1)}
      >
        +
      </button>
    </div>
  )
}

function DiningChoice({ value, onChange }: { value: Dining; onChange: (d: Dining) => void }) {
  const choices: [Dining, string][] = [
    ['dine_in', 'ทานที่ร้าน'],
    ['takeaway', 'ห่อกลับ'],
  ]
  return (
    <section className="cd-group" aria-labelledby="cd-dining-h">
      <div className="cd-group-head">
        <h2 className="cd-group-title" id="cd-dining-h">
          ทานที่ไหน
        </h2>
      </div>
      <div className="cd-dining" role="radiogroup" aria-labelledby="cd-dining-h">
        {choices.map(([d, text]) => (
          <label key={d} className="cd-dining-choice">
            <input
              type="radio"
              name="cd-dining"
              className="cd-input"
              checked={value === d}
              onChange={() => onChange(d)}
            />
            <span>{text}</span>
          </label>
        ))}
      </div>
    </section>
  )
}

export function NoteBox({ value, onChange }: { value: string; onChange: (note: string) => void }) {
  const id = useId()
  // Stays once touched: hiding it again would move the page under a finger.
  const [touched, setTouched] = useState(false)
  return (
    <section className="cd-group">
      <div className="cd-group-head">
        <label className="cd-group-title" htmlFor={id}>
          หมายเหตุถึงครัว
        </label>
        <span className="cd-badge">ไม่บังคับ</span>
      </div>
      {/* before that only hidden from sight: aria-describedby still reads it */}
      <DemoLabel text="note" id={`${id}-demo`} className={touched || value !== '' ? 'demo-note' : 'cm-visually-hidden'} />
      <textarea
        id={id}
        className="cd-note"
        rows={2}
        value={value}
        placeholder="เช่น ไม่ใส่ผักชี, ไม่เผ็ด"
        aria-describedby={appMode() === 'demo' ? `${id}-demo ${id}-count` : `${id}-count`}
        onFocus={() => setTouched(true)}
        onChange={(e) => onChange(clampNote(e.target.value))}
      />
      <p className="cd-note-count" id={`${id}-count`}>
        {noteLength(value)}/{NOTE_MAX}
      </p>
    </section>
  )
}

function AddButton({
  editing,
  missing,
  price,
  onMissing,
  onSubmit,
}: {
  editing: boolean
  missing: Missing | null
  price: ReturnType<typeof usePrice>
  onMissing: () => void
  onSubmit: () => void
}) {
  const label = editing ? 'บันทึกการแก้ไข' : 'ใส่ตะกร้า'

  // Not complete: nothing is sent to the server. Still focusable and
  // tappable (aria-disabled, not disabled): a tap shows what is missing.
  if (missing) {
    return (
      <button type="button" className="cm-button cd-add" aria-disabled="true" onClick={onMissing}>
        <span className="cd-add-main">{missingText(missing)}</span>
      </button>
    )
  }
  if (price.status === 'failed') {
    return (
      <button type="button" className="cm-button cd-add" onClick={price.retry}>
        <span className="cd-add-sub">{PRICE_TEXT.failed}</span>
      </button>
    )
  }
  if (price.status === 'ready') {
    const first = price.price.lines[0]
    if (first && !first.ok) {
      return (
        <button type="button" className="cm-button cd-add" aria-disabled="true">
          <span className="cd-add-main">{reasonText(first.reason)}</span>
        </button>
      )
    }
    if (first && first.ok) {
      return (
        <button type="button" className="cm-button cd-add" onClick={onSubmit}>
          <span className="cd-add-main">{label}</span>
          <span className="cd-add-price">{first.lineTotal} บาท</span>
        </button>
      )
    }
  }
  return (
    <button type="button" className="cm-button cd-add" aria-disabled="true">
      <span className="cd-add-main">{label}</span>
      <span className="cd-add-sub">{PRICE_TEXT.loading}</span>
    </button>
  )
}
