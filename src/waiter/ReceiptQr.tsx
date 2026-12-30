// T8.1 / T7.7 part 2: the QR of the receipt link, drawn like PromptPayQr (a
// small copy of its drawing: that file and its test are not changed). `text`
// is the link; it is never written into the markup: the only text is the
// generic aria-label "QR ใบเสร็จ" (no id, title, desc or data-*). Black on its
// own white background, 240 CSS px, crispEdges. Bad input renders nothing.

import { encode } from 'uqr'
import { WAITER_TEXT as T } from './texts'

type Run = { x: number; y: number; width: number }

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

export function ReceiptQr({ text }: { text: string }) {
  if (typeof text !== 'string' || text === '') return null
  let matrix: { size: number; data: boolean[][] }
  try {
    matrix = encode(text, { ecc: 'M', border: 4 })
  } catch {
    return null
  }
  const n = matrix.size
  return (
    <svg
      className="wt-qr"
      role="img"
      aria-label={T.receiptQrLabel}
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
