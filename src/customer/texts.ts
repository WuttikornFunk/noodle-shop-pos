// Texts shared by the customer pages.

/** Rule D3: what is shown instead of a money figure while price_cart has not answered. */
export const PRICE_TEXT = {
  loading: 'กำลังคำนวณ…',
  failed: 'คำนวณไม่สำเร็จ แตะเพื่อลองใหม่',
} as const

/** After a dish is put in the cart (the dish page, and "+" on a menu card). */
export const ADD_TEXT = {
  added: 'ใส่ตะกร้าแล้ว',
  full: 'ตะกร้าเต็มแล้ว (50 รายการ) ส่งออเดอร์หรือลบบางรายการก่อน',
} as const

/** The search box of the menu. */
export const SEARCH_TEXT = {
  label: 'ค้นหาเมนู',
  clear: 'ล้างคำค้น',
  results: 'ผลการค้นหา',
  found: (n: number) => (n === 0 ? 'ไม่พบเมนูนี้ ลองคำอื่น' : `พบ ${n} รายการ`),
} as const

/** T5.4b: sending the order (the cart page and the "ส่งออเดอร์แล้ว" page). Reason codes: reason-text.ts. */
export const SEND_TEXT = {
  send: 'ส่งออเดอร์',
  sending: 'กำลังส่ง…',
  refused: 'ส่งไม่สำเร็จ',
  wait: (seconds: number) => `รออีก ${seconds} วินาทีแล้วกดส่งได้`,
  unsure: 'ยังไม่แน่ใจว่าส่งถึงครัวหรือยัง กดส่งอีกครั้งได้ ระบบจะไม่สั่งซ้ำ',
  tableBlocked: 'โต๊ะนี้สั่งผ่านลิงก์นี้ไม่ได้ กรุณาสแกน QR ที่โต๊ะอีกครั้ง หรือเรียกพนักงาน',
  sentTitle: 'ส่งออเดอร์แล้ว',
  sentBody: 'ครัวได้รับแล้ว ชำระเงินกับพนักงานเมื่อทานเสร็จ',
  sentTotal: 'ยอดที่ส่ง',
  orderMore: 'สั่งเพิ่ม',
  priceAdjusted: (total: number) => `ราคาปรับตามเมนูล่าสุด ยอดที่ส่งคือ ${total} บาท`,
} as const

/** T5.6: the bill page (/t/:token/bill) and the "ดูบิล" buttons. */
export const BILL_TEXT = {
  open: 'ดูบิล',
  title: (tableName: string) => `บิล${tableName}`,
  back: 'กลับไปหน้าเมนู',
  loading: 'กำลังโหลด…',
  failed: 'โหลดบิลไม่สำเร็จ แตะเพื่อลองใหม่',
  stale: 'ข้อมูลนี้อาจไม่ใช่ล่าสุด อัปเดตไม่สำเร็จ กดอัปเดตเพื่อลองใหม่',
  empty: 'ยังไม่มีรายการที่สั่ง',
  toMenu: 'ไปเลือกเมนู',
  round: (n: number, time: string) => (time === '' ? `รอบที่ ${n}` : `รอบที่ ${n} · ${time}`),
  refresh: 'อัปเดต',
  refreshing: 'กำลังอัปเดต…',
  updatedAt: (time: string) => `อัปเดตล่าสุด ${time}`,
  cancelled: 'ยกเลิกแล้ว',
  dineIn: 'ทานที่ร้าน',
  takeaway: 'ห่อกลับ',
  note: (text: string) => `หมายเหตุ: ${text}`,
  quantity: (n: number) => `× ${n}`,
  baht: (n: number) => `${n} บาท`,
  totalLabel: 'ยอดรวม',
  payNote: 'ชำระเงินกับพนักงานเมื่อทานเสร็จ',
  paid: (time: string) => (time === '' ? 'ชำระแล้ว' : `ชำระแล้ว · ${time}`),
  receipt: 'ดูใบเสร็จ',
} as const

/** T8.1: the receipt page (/r/:token). Design: docs/design/customer-ui.md ("ใบเสร็จ"). */
export const RECEIPT_TEXT = {
  heading: 'ใบเสร็จรับเงิน',
  loading: 'กำลังโหลด…',
  paidAt: (time: string) => `ชำระเมื่อ ${time}`,
  quantity: (n: number) => `× ${n}`,
  baht: (n: number) => `${n} บาท`,
  total: (n: number) => `ยอดรวม ${n} บาท`,
  noItems: 'ไม่มีรายการ',
  method: (m: 'cash' | 'transfer') => `วิธีชำระ: ${m === 'cash' ? 'เงินสด' : 'โอน'}`,
  notTaxInvoice: 'ใบเสร็จนี้ไม่ใช่ใบกำกับภาษี',
  notFound: 'ไม่พบใบเสร็จ',
  notFoundHint: 'กรุณาตรวจลิงก์ หรือสอบถามพนักงานที่ร้าน',
  failed: 'โหลดใบเสร็จไม่สำเร็จ กรุณาตรวจสอบอินเทอร์เน็ต',
  retry: 'ลองใหม่',
} as const
