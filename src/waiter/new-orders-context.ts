// T6.3: between the layout and the waiter pages: the tables with an
// unacknowledged new order (for the cards), and what a table page is showing
// (which acknowledges it).

import { createContext, useContext } from 'react'
import type { ShownTable } from './new-orders'

export const NewOrderTablesContext = createContext<ReadonlySet<number>>(new Set())

export function useNewOrderTables(): ReadonlySet<number> {
  return useContext(NewOrderTablesContext)
}

export const ReportShownTableContext = createContext<(shown: ShownTable | null) => void>(() => {})

export function useReportShownTable(): (shown: ShownTable | null) => void {
  return useContext(ReportShownTableContext)
}
