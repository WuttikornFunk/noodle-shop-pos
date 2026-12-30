// T5.2: load what /t/:token shows: the table's name (resolve_table_token,
// T5.1) and the menu. The Supabase client is passed in, so the same code
// runs in the page, the unit tests (fake client) and the integration test
// (a real anon client).
//
// The token is a secret (anyone with it can order for that table). Nothing
// here logs it, and no result or screen text carries it or any error detail.

import type { SupabaseClient } from '@supabase/supabase-js'
import { buildDishes, type Dish, type GroupRow, type ItemGroupRow, type OptionRow } from './dish-model.ts'
import { buildMenu, type CategoryRow, type ItemRow, type MenuSection, type VariantRow } from './menu-model.ts'

export type MenuClient = Pick<SupabaseClient, 'rpc' | 'from'>

export type CustomerMenu = { tableName: string; sections: MenuSection[] }

export type LoadFailure = 'invalid' | 'failed'

export type LoadResult = { kind: 'ready'; menu: CustomerMenu } | { kind: LoadFailure }

export const SCREEN_TEXT: Record<LoadFailure, string> = {
  invalid: 'QR นี้ใช้ไม่ได้ กรุณาเรียกพนักงาน',
  failed: 'โหลดเมนูไม่สำเร็จ กรุณาตรวจสอบอินเทอร์เน็ต แล้วลองใหม่',
}

// A token the database could ever accept: table_tokens.token is
// ^[0-9a-f]{32,}$ and resolve_table_token refuses more than 64 characters.
// Anything else is a bad QR, found without sending it anywhere.
const TOKEN_FORMAT = /^[0-9a-f]{32,64}$/

export function isTokenFormat(token: string | undefined): token is string {
  return token !== undefined && TOKEN_FORMAT.test(token)
}

/** Reason codes of resolve_table_token (T5.1) -> "QR นี้ใช้ไม่ได้"; anything else -> "try again". */
export function classifyLoadError(error: unknown): LoadFailure {
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error) {
    const { code, message } = error as { code: unknown; message: unknown }
    if (code === 'P0001' && message === 'invalid_token') return 'invalid'
    if (code === '22023' && message === 'invalid_token_format') return 'invalid'
  }
  return 'failed'
}

export type CustomerSession = {
  /** The cart is saved per table_id (never per token). */
  tableId: number
  tableName: string
  sections: MenuSection[]
  dishes: Map<number, Dish>
}

export type SessionResult = { kind: 'ready'; session: CustomerSession } | { kind: LoadFailure }

/** T5.2: the menu page's data. Same load as loadCustomerSession. */
export async function loadCustomerMenu(client: MenuClient, token: string | undefined): Promise<LoadResult> {
  const result = await loadCustomerSession(client, token)
  if (result.kind !== 'ready') return result
  return { kind: 'ready', menu: { tableName: result.session.tableName, sections: result.session.sections } }
}

/**
 * T5.3b: everything the customer pages need, loaded once per visit (the
 * menu, dish and cart pages share it): the table, and the menu with its
 * option groups, options and item-group links.
 */
export async function loadCustomerSession(client: MenuClient, token: string | undefined): Promise<SessionResult> {
  if (!isTokenFormat(token)) return { kind: 'invalid' }

  let row: { table_id: number; table_name: string } | undefined
  try {
    const resolved = await client.rpc('resolve_table_token', { p_token: token })
    if (resolved.error) return { kind: classifyLoadError(resolved.error) }
    row = (resolved.data as { table_id: number; table_name: string }[] | null)?.[0]
    if (!row) return { kind: 'invalid' }
  } catch {
    // e.g. fetch rejected (offline). The error itself is not kept.
    return { kind: 'failed' }
  }

  const data = await loadMenuData(client)
  if (data.kind !== 'ready') return data
  return {
    kind: 'ready',
    session: { tableId: row.table_id, tableName: row.table_name, sections: data.menu.sections, dishes: data.menu.dishes },
  }
}

/** The menu with its option groups, options and item-group links (no table). */
export type MenuData = { sections: MenuSection[]; dishes: Map<number, Dish> }

export type MenuDataResult = { kind: 'ready'; menu: MenuData } | { kind: 'failed' }

/**
 * T7.2 (Q5ก): the menu alone, without a token and without any rpc. The
 * customer pages call it after resolve_table_token (loadCustomerSession);
 * the waiter's order pages know the table from waiter_get_table instead.
 */
export async function loadMenuData(client: MenuClient): Promise<MenuDataResult> {
  try {
    // needs_confirm is filtered here too: RLS already hides those rows from
    // customers, but a staff member logged in on the same browser would see
    // them through the staff read policy. menu_item_option_groups has no
    // such column: a link to a group that was not read is dropped by
    // buildDishes.
    const [categories, items, variants, groups, options, links] = await Promise.all([
      client.from('menu_categories').select('id, name, sort_order').order('sort_order').order('id'),
      client
        .from('menu_items')
        .select('id, category_id, name, sort_order, is_available, image_path')
        .eq('needs_confirm', false)
        .order('sort_order')
        .order('id'),
      client
        .from('menu_variants')
        .select('id, item_id, name, price, sort_order, is_available')
        .eq('needs_confirm', false)
        .order('sort_order')
        .order('id'),
      client
        .from('option_groups')
        .select('id, name, min_select, max_select')
        .eq('needs_confirm', false)
        .order('id'),
      client
        .from('options')
        .select('id, group_id, name, price_delta, max_quantity, is_default, sort_order, is_available')
        .eq('needs_confirm', false)
        .order('sort_order')
        .order('id'),
      client.from('menu_item_option_groups').select('item_id, group_id, sort_order').order('sort_order'),
    ])
    if (categories.error || items.error || variants.error || groups.error || options.error || links.error) {
      return { kind: 'failed' }
    }

    const c = categories.data as CategoryRow[]
    const i = items.data as ItemRow[]
    const v = variants.data as VariantRow[]
    return {
      kind: 'ready',
      menu: {
        sections: buildMenu(c, i, v),
        dishes: buildDishes(c, i, v, groups.data as GroupRow[], options.data as OptionRow[], links.data as ItemGroupRow[]),
      },
    }
  } catch {
    // e.g. fetch rejected (offline). The error itself is not kept.
    return { kind: 'failed' }
  }
}
