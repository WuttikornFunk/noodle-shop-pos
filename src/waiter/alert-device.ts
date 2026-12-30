// T6.3 (part 3b): the one alert device of the app (one AudioContext, so moving
// between pages keeps the sound unlocked). See alert-sound.ts.

import { browserStorage } from '../customer/cart-storage'
import { createChime } from '../kitchen/chime'
import { keepScreenOn } from '../kitchen/wake-lock'
import { createAlertDevice } from './alert-sound'

export const alertDevice = createAlertDevice({
  chime: createChime(),
  keepScreenOn,
  vibrate: () => {
    try {
      navigator.vibrate?.([200, 100, 200])
    } catch {
      // No vibration on this phone (iPhone): the sound and the bar remain.
    }
  },
  storage: browserStorage,
})
