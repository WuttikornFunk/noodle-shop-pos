// T8.1: copy text to the clipboard (waiter receipt sheet).

/** Copies `text`: the Clipboard API, else a temporary textarea (its value is a property, never an attribute). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the textarea
  }
  const before = document.activeElement
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  try {
    area.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
    // select() moved the focus; give it back (Esc must still reach the sheet)
    if (before instanceof HTMLElement) before.focus()
  }
}
