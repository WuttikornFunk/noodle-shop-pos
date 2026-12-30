// T6.3 (part 3b): the bar that turns the sound on, at the top of every waiter
// page, in the page's flow (it covers nothing). The order alerts (bar,
// highlight, tab title) do not depend on it.

import { useSyncExternalStore } from 'react'
import { alertDevice } from './alert-device'
import { WAITER_TEXT as T } from './texts'

export function SoundBar() {
  const { view, activated, wakeFailed, chimes } = useSyncExternalStore(
    alertDevice.subscribe,
    alertDevice.getSnapshot,
    alertDevice.getSnapshot,
  )
  return (
    <div className={`wn wn--${view}`} data-chimes={chimes}>
      {view === 'lost' ? (
        <button type="button" className="wn-btn wn-btn--wide" onClick={alertDevice.enable}>
          {T.soundLost}
        </button>
      ) : (
        <>
          <p className="wn-text">{view === 'off' ? T.soundOff : view === 'muted' ? T.soundMuted : T.soundOn}</p>
          <div className="wn-actions">
            {view === 'off' && (
              <button type="button" className="wn-btn wn-btn--primary" onClick={alertDevice.enable}>
                {T.soundEnable}
              </button>
            )}
            {view === 'muted' && (
              <>
                {!activated && (
                  <button type="button" className="wn-btn" onClick={alertDevice.keepAwake}>
                    {T.keepAwake}
                  </button>
                )}
                <button type="button" className="wn-btn" onClick={alertDevice.enable}>
                  {T.soundUnmute}
                </button>
              </>
            )}
            {view === 'on' && (
              <>
                <button type="button" className="wn-btn" onClick={alertDevice.mute}>
                  {T.soundMute}
                </button>
                <button type="button" className="wn-btn" onClick={alertDevice.test}>
                  {T.soundTest}
                </button>
              </>
            )}
          </div>
        </>
      )}
      {wakeFailed && (
        <p className="wn-warn" role="alert">
          {T.wakeFailed}
        </p>
      )}
    </div>
  )
}
