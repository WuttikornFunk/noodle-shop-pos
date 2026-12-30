// T9.4 part 2: the file the manager downloads: BOM + the csv, byte for byte.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EXPORT_HEADERS, BILL_ROW, exportFixture } from './fixture'
import { parseExportAnswer } from './parse'
import { createBrowserDownloadEnv, CSV_MIME, downloadCsvFile, exportFileBytes, type DownloadEnv } from './download'

afterEach(() => vi.restoreAllMocks())

function firstFile() {
  const answer = parseExportAnswer(exportFixture())
  if (!answer) throw new Error('fixture')
  return answer.files[0]
}

/** An env that records every step; `blobs` keeps what was offered to the browser. */
function recorder(options: { clickThrows?: boolean; createThrows?: boolean } = {}) {
  const steps: string[] = []
  const blobs: Blob[] = []
  const clicks: { url: string; filename: string }[] = []
  const env: DownloadEnv = {
    createObjectUrl(blob) {
      if (options.createThrows) throw new Error('no url')
      steps.push('create')
      blobs.push(blob)
      return 'blob:fake-1'
    },
    revokeObjectUrl(url) {
      steps.push(`revoke ${url}`)
    },
    click(url, filename) {
      steps.push('click')
      clicks.push({ url, filename })
      if (options.clickThrows) throw new Error('blocked')
    },
  }
  return { env, steps, blobs, clicks }
}

describe('exportFileBytes', () => {
  it('is EF BB BF and then the csv as UTF-8, byte for byte', () => {
    const csv = `${EXPORT_HEADERS.bills}\r\n${BILL_ROW}\r\n`
    const bytes = exportFileBytes(csv)
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(bytes.slice(3)).toEqual(new TextEncoder().encode(csv))
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)).toBe(`﻿${csv}`)
  })

  it('keeps Thai tone marks and stacked vowels, quotes and new lines as they are', () => {
    const csv = 'ก๋วยเตี๋ยว "ไก่"\r\nข้าวผัด, ปู\r\n'
    expect(exportFileBytes(csv).slice(3)).toEqual(new TextEncoder().encode(csv))
  })

  it('an empty csv is just the BOM', () => {
    expect([...exportFileBytes('')]).toEqual([0xef, 0xbb, 0xbf])
  })
})

describe('downloadCsvFile', () => {
  it('offers a text/csv;charset=utf-8 blob with the BOM, clicks once with the file name, then revokes', async () => {
    const r = recorder()
    const file = firstFile()
    expect(downloadCsvFile(file, r.env)).toBe(true)
    expect(r.steps).toEqual(['create', 'click', 'revoke blob:fake-1'])
    expect(r.blobs[0].type).toBe(CSV_MIME)
    expect(CSV_MIME).toBe('text/csv;charset=utf-8')
    expect(new Uint8Array(await r.blobs[0].arrayBuffer())).toEqual(exportFileBytes(file.csv))
    expect(r.clicks).toEqual([{ url: 'blob:fake-1', filename: 'noodle-shop-2026-03-10-bills.csv' }])
  })

  it('revokes the url even when the click fails; says false', () => {
    const r = recorder({ clickThrows: true })
    expect(downloadCsvFile(firstFile(), r.env)).toBe(false)
    expect(r.steps).toEqual(['create', 'click', 'revoke blob:fake-1'])
  })

  it('no url made: nothing to revoke; says false', () => {
    const r = recorder({ createThrows: true })
    expect(downloadCsvFile(firstFile(), r.env)).toBe(false)
    expect(r.steps).toEqual([])
  })

  it('refuses a file name that is not the agreed form, before making any url', () => {
    for (const filename of ['../x.csv', 'noodle-shop-2026-03-10-bills.csv/../x', 'a.csv', '', 'noodle-shop-2026-03-10-bills.csv\n']) {
      const r = recorder()
      expect(downloadCsvFile({ ...firstFile(), filename }, r.env)).toBe(false)
      expect(r.steps).toEqual([])
    }
  })

  it('writes to no storage and never logs the csv', () => {
    const storage = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() }
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('sessionStorage', storage)
    vi.stubGlobal('indexedDB', { open: vi.fn() })
    const logs = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    downloadCsvFile(firstFile(), recorder().env)
    downloadCsvFile(firstFile(), recorder({ clickThrows: true }).env)
    downloadCsvFile({ ...firstFile(), filename: '../x' }, recorder().env)
    for (const fn of Object.values(storage)) expect(fn).not.toHaveBeenCalled()
    expect((globalThis as unknown as { indexedDB: { open: ReturnType<typeof vi.fn> } }).indexedDB.open).not.toHaveBeenCalled()
    for (const spy of logs) expect(spy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})

describe('createBrowserDownloadEnv', () => {
  function fakeWindow() {
    const link = { href: '', download: '', rel: '', style: { display: '' }, click: vi.fn() }
    const body = { append: vi.fn(), removeChild: vi.fn() }
    const timers: (() => void)[] = []
    const win = {
      document: { createElement: vi.fn(() => link), body },
      URL: { createObjectURL: vi.fn(() => 'blob:real-1'), revokeObjectURL: vi.fn() },
      setTimeout: vi.fn((fn: () => void) => {
        timers.push(fn)
        return 1
      }),
    }
    return { win, link, body, timers }
  }

  it('makes a temporary link: href = the blob url, download = the file name, clicked, removed', () => {
    const { win, link, body } = fakeWindow()
    const env = createBrowserDownloadEnv(win as unknown as Parameters<typeof createBrowserDownloadEnv>[0])
    expect(env.createObjectUrl(new Blob(['x']))).toBe('blob:real-1')
    env.click('blob:real-1', 'noodle-shop-2026-03-10-bills.csv')
    expect(win.document.createElement).toHaveBeenCalledWith('a')
    expect(link.href).toBe('blob:real-1')
    expect(link.download).toBe('noodle-shop-2026-03-10-bills.csv')
    expect(link.click).toHaveBeenCalledTimes(1)
    expect(body.append).toHaveBeenCalledWith(link)
    expect(body.removeChild).toHaveBeenCalledWith(link)
  })

  it('removes the link even if the click throws', () => {
    const { win, link, body } = fakeWindow()
    link.click.mockImplementation(() => {
      throw new Error('blocked')
    })
    const env = createBrowserDownloadEnv(win as unknown as Parameters<typeof createBrowserDownloadEnv>[0])
    expect(() => env.click('blob:real-1', 'noodle-shop-2026-03-10-bills.csv')).toThrow()
    expect(body.removeChild).toHaveBeenCalledWith(link)
  })

  it('revokes the url a moment later (the browser has started the download), exactly once', () => {
    const { win, timers } = fakeWindow()
    const env = createBrowserDownloadEnv(win as unknown as Parameters<typeof createBrowserDownloadEnv>[0])
    env.revokeObjectUrl('blob:real-1')
    expect(win.URL.revokeObjectURL).not.toHaveBeenCalled()
    expect(timers).toHaveLength(1)
    timers[0]()
    expect(win.URL.revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(win.URL.revokeObjectURL).toHaveBeenCalledWith('blob:real-1')
  })
})
