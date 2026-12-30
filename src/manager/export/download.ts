// T9.4 part 2: the file the manager downloads = BOM + the csv, byte for byte.
//
// Self-contained (type-only imports, erasable syntax): the sample-file script
// uses exportFileBytes so the owner's samples are the very bytes of a download.
//
// Nothing is stored (no localStorage / sessionStorage / IndexedDB), nothing is
// logged, nothing is sent: the csv goes from the answer to the browser's
// download and nowhere else. The DOM is injected (DownloadEnv).

import { EXPORT_FILENAME } from './parse.ts'
import type { ExportFile } from './parse.ts'

export const CSV_MIME = 'text/csv;charset=utf-8'

/** Excel reads UTF-8 only when the file starts with this mark. */
const BOM = [0xef, 0xbb, 0xbf]

export function exportFileBytes(csv: string): Uint8Array {
  const body = new TextEncoder().encode(csv)
  const bytes = new Uint8Array(BOM.length + body.length)
  bytes.set(BOM, 0)
  bytes.set(body, BOM.length)
  return bytes
}

export type DownloadEnv = {
  createObjectUrl(blob: Blob): string
  revokeObjectUrl(url: string): void
  click(url: string, filename: string): void
}

/** true = the browser was handed the file; false = nothing (or a failed click). */
export function downloadCsvFile(file: Pick<ExportFile, 'filename' | 'csv'>, env: DownloadEnv): boolean {
  if (!EXPORT_FILENAME.test(file.filename)) return false
  let url: string
  try {
    url = env.createObjectUrl(new Blob([exportFileBytes(file.csv) as BlobPart], { type: CSV_MIME }))
  } catch {
    return false
  }
  try {
    env.click(url, file.filename)
    return true
  } catch {
    return false
  } finally {
    env.revokeObjectUrl(url)
  }
}

type LinkLike = { href: string; download: string; rel: string; style: { display: string }; click(): void }

export type BrowserWindowLike = {
  document: {
    createElement(tag: 'a'): LinkLike
    body: { append(link: LinkLike): void; removeChild(link: LinkLike): void }
  }
  URL: { createObjectURL(blob: Blob): string; revokeObjectURL(url: string): void }
  setTimeout(fn: () => void, ms: number): unknown
}

export function createBrowserDownloadEnv(win: BrowserWindowLike): DownloadEnv {
  return {
    createObjectUrl: (blob) => win.URL.createObjectURL(blob),
    // A moment later: the browser must have started reading the blob.
    revokeObjectUrl: (url) => {
      win.setTimeout(() => win.URL.revokeObjectURL(url), 1000)
    },
    click(url, filename) {
      const link = win.document.createElement('a')
      link.href = url
      link.download = filename
      link.rel = 'noopener'
      link.style.display = 'none'
      win.document.body.append(link)
      try {
        link.click()
      } finally {
        win.document.body.removeChild(link)
      }
    },
  }
}
