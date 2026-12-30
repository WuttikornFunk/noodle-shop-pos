// T2.4 part 2: the menu screen's data and saving.
//
// Loads manager_get_menu and manager_get_costs together: at the start, when the tab is visible again, when
// back online, after every change, and every 5 s while the last load failed
// or nothing was loaded yet. No Realtime and no polling otherwise. Only the
// newest request's answer is used. The menu is in memory only: nothing in
// localStorage or the URL.

import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { rpcData } from '../waiter/use-waiter-data'
import { parseCosts, type Costs } from './costs'
import { parseManagerMenu, type Change, type ManagerMenu } from './menu'
import { createSaverOf, noticeFor, sendChange, type SaveState } from './save'
import { sendSheet, sheetNotice, sheetSenders, type SheetChange } from './sheet-save'
import { onReturn, RETRY_MS, useOnline } from './use-return'

/** A switch, or the price and the cost of one row. */
export type MenuChange = Change | SheetChange

type Load = {
  menu: ManagerMenu | null
  costs: Costs | null
  failed: boolean
  notAllowed: boolean
}

type Answer = { menu: ManagerMenu; costs: Costs } | { notAllowed: boolean }

async function fetchMenu(): Promise<Answer> {
  try {
    const [menuData, costData] = await Promise.all([rpcData('manager_get_menu'), rpcData('manager_get_costs')])
    const menu = parseManagerMenu(menuData)
    const costs = parseCosts(costData)
    return menu && costs ? { menu, costs } : { notAllowed: false }
  } catch (e) {
    const code = (e as { code?: unknown }).code
    const message = (e as { message?: unknown }).message
    return { notAllowed: code === '42501' || (code === 'P0001' && message === 'staff_not_allowed') }
  }
}

/** load() resolves once the newest answer is in; an older answer is dropped. */
function createMenuLoader(apply: (answer: Answer) => void) {
  let latest = 0
  let newest: Promise<void> = Promise.resolve()
  let disposed = false
  return {
    load(): Promise<void> {
      const seq = ++latest
      newest = fetchMenu().then((answer) => {
        if (disposed) return
        if (seq !== latest) return newest
        apply(answer)
      })
      return newest
    },
    dispose() {
      disposed = true
    },
  }
}

export function useManagerMenu() {
  const online = useOnline()
  const [load, setLoad] = useState<Load>({ menu: null, costs: null, failed: false, notAllowed: false })
  const [save, setSave] = useState<SaveState<MenuChange>>({ saving: null, notice: null })
  const controls = useRef<{ reload: () => void; saver: ReturnType<typeof createSaverOf<MenuChange>> } | null>(null)

  useEffect(() => {
    const loader = createMenuLoader((answer) =>
      setLoad((before) =>
        'menu' in answer
          ? { menu: answer.menu, costs: answer.costs, failed: false, notAllowed: false }
          : { ...before, failed: true, notAllowed: answer.notAllowed },
      ),
    )
    const reload = () => void loader.load()
    const saver = createSaverOf<MenuChange>({
      send: async (change) =>
        change.type === 'sheet'
          ? sheetNotice(await sendSheet(change, sheetSenders(supabase)), change)
          : noticeFor(await sendChange(supabase, change), change),
      reload: () => loader.load(),
      onState: setSave,
    })
    controls.current = { reload, saver }
    reload()

    const leave = onReturn(reload)
    return () => {
      leave()
      loader.dispose()
      controls.current = null
    }
  }, [])

  const reload = useCallback(() => controls.current?.reload(), [])
  useEffect(() => {
    if (!load.failed) return
    const timer = setInterval(reload, RETRY_MS)
    return () => clearInterval(timer)
  }, [load.failed, reload])

  const saveChange = useCallback((change: MenuChange) => void controls.current?.saver.save(change), [])
  const dismiss = useCallback(() => controls.current?.saver.dismiss(), [])

  return {
    menu: load.menu,
    costs: load.costs,
    notAllowed: load.notAllowed,
    /** nothing to show and no way to get it right now */
    cannotConnect: load.menu === null && (load.failed || !online),
    /** the rows on screen may be old: no editing */
    stale: load.menu !== null && (load.failed || !online),
    saving: save.saving,
    notice: save.notice,
    reload,
    save: saveChange,
    dismiss,
  }
}
