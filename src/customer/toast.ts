// T5.3b: the short message after adding to / editing the cart. It belongs
// to the page it was announced for (path), shows there about 2 seconds and
// never on another page. Placed by CustomerShell at the bottom, just above
// the page's fixed bottom bar.

export const TOAST_MS = 2000
/** A message with an action ("ลบ…แล้ว" + "เลิกทำ") stays longer, to give time to tap it. */
export const UNDO_TOAST_MS = 5000

export type ToastAction = { label: string; run: () => void }

export type Toast = { text: string; path: string; action?: ToastAction }

function samePage(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '')
}

export function visibleToast(toast: Toast | null, pathname: string): string | null {
  return toast !== null && samePage(toast.path, pathname) ? toast.text : null
}
