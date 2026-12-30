// T5.3b: price_cart reason code -> the Thai text the customer reads.
// The one table of these texts. A raw code is never shown.

const TEXT: Record<string, string> = {
  item_not_found: 'ไม่มีในเมนูแล้ว',
  variant_not_sold: 'ไม่มีในเมนูแล้ว',
  option_not_on_item: 'ไม่มีในเมนูแล้ว',
  group_below_min: 'ยังเลือกไม่ครบ',
  group_above_max: 'เลือกเกินที่กำหนด',
  quantity_over_max: 'สั่งได้ไม่เกิน 50 ต่อรายการ',
  invalid_note: 'หมายเหตุไม่ถูกต้อง',
}

const SOLD_OUT = 'หมดแล้ว'
const OTHER = 'สั่งรายการนี้ไม่ได้ กรุณาแก้ไขหรือลบ'

export function reasonText(code: string | null | undefined): string {
  if (typeof code !== 'string' || code === '') return OTHER
  if (code.endsWith('_unavailable')) return SOLD_OUT
  return Object.hasOwn(TEXT, code) ? TEXT[code] : OTHER
}

// T5.4b: customer_place_order refused the whole order with this code
// (shown after "ส่งไม่สำเร็จ"). The server does not say which line; the
// cart page asks price_cart again to mark it.

const REFUSED_TEXT: Record<string, string> = {
  item_not_found: 'มีรายการที่ไม่มีในเมนูแล้ว',
  variant_not_sold: 'มีรายการที่ไม่มีในเมนูแล้ว',
  option_not_on_item: 'มีรายการที่ไม่มีในเมนูแล้ว',
  group_below_min: 'มีรายการที่ยังเลือกไม่ครบ',
  group_above_max: 'มีรายการที่เลือกเกินที่กำหนด',
  quantity_over_max: 'สั่งได้ไม่เกิน 50 ชิ้นต่อรายการ',
  invalid_lines: 'ส่งได้ไม่เกิน 50 รายการต่อครั้ง',
  total_over_max: 'ยอดรวมมากเกินไป กรุณาแบ่งส่งหลายครั้ง',
  invalid_note: 'มีหมายเหตุที่ไม่ถูกต้อง',
  invalid_request_id: 'กรุณากดส่งอีกครั้ง',
}

const REFUSED_SOLD_OUT = 'มีรายการที่หมดแล้ว'
const REFUSED_OTHER = 'กรุณาตรวจรายการในตะกร้าแล้วลองใหม่'

export function refusedText(code: string | null | undefined): string {
  if (typeof code !== 'string' || code === '') return REFUSED_OTHER
  if (code.endsWith('_unavailable')) return REFUSED_SOLD_OUT
  return Object.hasOwn(REFUSED_TEXT, code) ? REFUSED_TEXT[code] : REFUSED_OTHER
}
