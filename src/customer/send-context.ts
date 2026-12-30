// A send (use-send-order.ts) kept above the pages, by a screen where the cart
// can move between its own page and beside the menu while it is being sent.
// null: the cart page keeps its own, as the customer's does.

import { createContext } from 'react'
import type { SendView } from './use-send-order'

export const SharedSendContext = createContext<SendView | null>(null)
