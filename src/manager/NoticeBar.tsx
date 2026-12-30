// The bar at the bottom: "กำลังบันทึก", and what came of it.
import type { ReactNode } from 'react'
import type { Notice } from './save'
import { MANAGER_TEXT as T } from './texts'
import './manager.css'

export function NoticeBar<C>({
  saving,
  notice,
  locked,
  onRetry,
  onDismiss,
}: {
  /** what is said while saving; null = not saving */
  saving: ReactNode
  notice: Notice<C> | null
  /** no connection: nothing can be sent again now */
  locked: boolean
  onRetry: (change: C) => void
  onDismiss: () => void
}) {
  if (!saving && !notice) return null
  const retry = notice?.retry ?? null
  return (
    <div className="mg-bottom">
      {saving && (
        <div className="mg-saving" role="status">
          {saving}
        </div>
      )}
      {notice && (
        <div className={`mg-notice mg-notice--${notice.tone}`} role={notice.tone === 'ok' ? 'status' : 'alert'}>
          <div className="mg-notice-text">
            <p>{notice.text}</p>
            {retry !== null && <p className="mg-notice-hint">{T.unsureHint}</p>}
          </div>
          {retry !== null && (
            <button type="button" className="wt-btn wt-btn--small" disabled={locked} onClick={() => onRetry(retry)}>
              {T.retry}
            </button>
          )}
          <button type="button" className="mg-close" aria-label={T.closeNotice} onClick={onDismiss}>
            ×
          </button>
        </div>
      )}
    </div>
  )
}
