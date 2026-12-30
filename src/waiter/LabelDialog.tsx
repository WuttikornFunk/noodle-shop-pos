import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { checkLabel, labelLength, trimLabel } from './takeaway'
import { WAITER_TEXT as T } from './texts'

// T7.3 part 2: the name dialog (design: docs/design/waiter-ui.md 10.2), a
// bottom sheet like the cancel dialog. "เลือกอาหาร ›" only when the name
// passes checkLabel (trimmed, 1-20 characters, one line); the caller saves
// it. "กลับ" / Esc close without writing anything. With a draft on this
// phone: its dish count and "ทิ้งร่างแล้วเริ่มใหม่".

export function LabelDialog({
  initial,
  draftDishes,
  confirmText,
  onConfirm,
  onClose,
  onDiscard,
}: {
  initial: string
  /** Dishes in the draft cart (0 = no draft). */
  draftDishes: number
  confirmText: string
  onConfirm: (label: string) => void
  onClose: () => void
  /** null = no discard button. */
  onDiscard: (() => void) | null
}) {
  const [value, setValue] = useState(initial)
  const input = useRef<HTMLInputElement | null>(null)
  const check = checkLabel(value)
  const count = labelLength(trimLabel(value))

  useEffect(() => {
    input.current?.focus()
  }, [])

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    if (check.ok) onConfirm(check.label)
  }

  const hint = check.ok ? null : check.reason === 'empty' ? T.labelEmpty : T.labelInvalid

  return (
    <div className="wt-overlay">
      <form
        className="wt-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wt-label-title"
        onKeyDown={onKeyDown}
        onSubmit={submit}
      >
        <h2 id="wt-label-title" className="wt-sheet-title">
          {T.labelDialogTitle}
        </h2>
        {draftDishes > 0 && (
          <p className="wt-label-draft">
            <span>{T.draftPending(draftDishes)}</span>
            {onDiscard && (
              <button
                type="button"
                className="wt-btn wt-btn--small"
                onClick={() => {
                  onDiscard()
                  setValue('')
                  input.current?.focus()
                }}
              >
                {T.discardDraft}
              </button>
            )}
          </p>
        )}
        <label className="wt-sheet-label" htmlFor="wt-label-input">
          {T.labelField}
        </label>
        <input
          id="wt-label-input"
          ref={input}
          className="wt-note-input wt-label-input"
          type="text"
          autoComplete="off"
          enterKeyHint="next"
          value={value}
          aria-describedby="wt-label-hint"
          aria-invalid={!check.ok && value !== ''}
          onChange={(e) => setValue(e.target.value)}
        />
        <p id="wt-label-hint" className="wt-label-hint">
          <span>{T.labelHint}</span>
          <span className={count > 20 ? 'wt-label-count wt-label-count--over' : 'wt-label-count'}>{T.labelCount(count)}</span>
        </p>
        {hint && <p className="wt-sheet-hint">{hint}</p>}
        <div className="wt-sheet-actions">
          <button type="button" className="wt-btn" onClick={onClose}>
            {T.goBack}
          </button>
          <button type="submit" className="wt-btn wt-btn--primary" disabled={!check.ok}>
            {confirmText}
          </button>
        </div>
      </form>
    </div>
  )
}
