// The notice after the first dish is shown once per browser tab: remembered
// in sessionStorage and, where that is blocked or full, until a reload.

const KEY = 'noodle-shop.demo-notice.v1'
let claimed = false

/** true once per tab: the caller shows the notice. */
export function claimFirstDishNotice(): boolean {
  if (claimed) return false
  claimed = true
  try {
    if (window.sessionStorage.getItem(KEY) !== null) return false
    window.sessionStorage.setItem(KEY, '1')
  } catch {
    // no storage: `claimed` remembers
  }
  return true
}
