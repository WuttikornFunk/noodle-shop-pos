// T9.4 part 3: the export screen's data. Asks manager_export_day when the screen
// opens (without a day: the database says what today is), when the day is
// changed and when the manager presses "โหลดใหม่". Nothing by itself.

import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { createExportController, INITIAL_EXPORT, type ExportState } from './export-controller'
import { createBrowserDownloadEnv, downloadCsvFile, type BrowserWindowLike } from './export/download'
import { EXPORT_TIMEOUT_MS, fetchExportDay, type ExportRpcClient } from './export/fetch'
import type { ExportKey } from './export/parse'

export function useManagerExport() {
  const [state, setState] = useState<ExportState>(INITIAL_EXPORT)
  const controller = useRef<ReturnType<typeof createExportController> | null>(null)

  useEffect(() => {
    const env = createBrowserDownloadEnv(window as unknown as BrowserWindowLike)
    const made = createExportController({
      fetch: (day, cancel) => fetchExportDay(supabase as unknown as ExportRpcClient, day, EXPORT_TIMEOUT_MS, cancel),
      download: (file) => downloadCsvFile(file, env),
      onState: setState,
    })
    controller.current = made
    made.reload()
    return () => {
      made.dispose()
      controller.current = null
    }
  }, [])

  return {
    state,
    select: useCallback((day: string) => controller.current?.select(day), []),
    reload: useCallback(() => controller.current?.reload(), []),
    download: useCallback((key: ExportKey) => controller.current?.download(key), []),
  }
}
