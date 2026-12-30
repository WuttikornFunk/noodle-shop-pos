// T7.6 (part 3): the PromptPay QR of the waiter's transfer sheet. Design:
// docs/design/waiter-ui.md 13.5 and 13.7. Tested by PromptPayQr.test.tsx.
//
// Draws `payload` (the text from promptPayPayload, built from the
// database's amount_due) as an <svg> of <rect>s, in JSX: uqr's encode()
// gives the module matrix (error correction M, a quiet zone of 4 modules,
// included in `size`), and each horizontal run of dark modules becomes one
// rect. No renderSVG, no innerHTML: React writes every attribute itself.
//
// Black on its own white background (a dark theme does not change it), 240
// CSS px and square at any width (viewBox + .wt-qr in waiter.css),
// crispEdges so the modules stay sharp.
//
// Privacy (13.7): the only text is the aria-label "QR พร้อมเพย์ {amount}
// บาท". The payload, the recipient and the PromptPay AID are never written
// into the markup (no title, desc, data-* or id). The component keeps
// nothing: no hook, no storage, no logging. Bad input renders nothing.

import { encode } from 'uqr'
import { WAITER_TEXT as T } from './texts'

type Props = {
  /** The QR text from promptPayPayload (never shown, never stored). */
  payload: string
  /** Whole baht, for the label only. */
  amount: number
}

type Run = { x: number; y: number; width: number }

/** The dark modules of each row, as horizontal runs. */
function darkRuns(data: boolean[][]): Run[] {
  const runs: Run[] = []
  data.forEach((row, y) => {
    let start = -1
    row.forEach((dark, x) => {
      if (dark && start < 0) start = x
      if (!dark && start >= 0) {
        runs.push({ x: start, y, width: x - start })
        start = -1
      }
    })
    if (start >= 0) runs.push({ x: start, y, width: row.length - start })
  })
  return runs
}

export function PromptPayQr({ payload, amount }: Props) {
  if (typeof payload !== 'string' || payload === '') return null
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1) return null

  let matrix: { size: number; data: boolean[][] }
  try {
    matrix = encode(payload, { ecc: 'M', border: 4 })
  } catch {
    return null
  }
  const n = matrix.size

  return (
    <svg
      className="wt-qr"
      role="img"
      aria-label={T.qrLabel(amount)}
      viewBox={`0 0 ${n} ${n}`}
      width={240}
      height={240}
      shapeRendering="crispEdges"
    >
      <rect width={n} height={n} fill="#fff" />
      {darkRuns(matrix.data).map((r) => (
        <rect key={`${r.y}:${r.x}`} x={r.x} y={r.y} width={r.width} height={1} fill="#000" />
      ))}
    </svg>
  )
}
