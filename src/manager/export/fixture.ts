// T9.4 part 2: a valid raw answer of manager_export_day, for the tests of the
// export code (and the later screen's tests). Fake data only; the header
// lines are the ones the database writes (33_manager_export_test.sql).

export const EXPORT_DAY = '2026-03-10'

export const EXPORT_HEADERS = {
  bills: 'รหัสบิล,โต๊ะ,ประเภทโต๊ะ,สถานะ,เปิดบิล,ปิดบิล,ยอดบิล (บาท),ยกเลิกโดย,เหตุผลที่ยกเลิก',
  items:
    'รหัสบิล,รหัสออเดอร์,รหัสรายการ,เวลาสั่ง,ช่องทางสั่ง,ผู้สั่ง,โต๊ะ,ทานที่ร้าน/ห่อกลับ,เมนู,แบบ,ตัวเลือก,หมายเหตุ,จำนวน,ราคาต่อหน่วย (บาท),ยอดรายการ (บาท),สถานะรายการ,สถานะครัว',
  payments:
    'รหัสการจ่าย,รหัสบิล,โต๊ะ,วิธี,ยอดที่ต้องจ่าย (บาท),รับมา (บาท),ทอน (บาท),ผู้รับเงิน,เวลารับเงิน,สถานะ,เวลา void,ผู้ void,เหตุผล void',
  cancellations:
    'รหัสรายการ,รหัสบิล,รหัสออเดอร์,โต๊ะ,เมนู,แบบ,จำนวน,มูลค่า (บาท),เวลายกเลิก,ผู้ยกเลิก,เหตุผล,ยกเลิกหลังครัวเริ่มทำ',
} as const

export const EXPORT_KEYS = ['bills', 'items', 'payments', 'cancellations'] as const

/** One bill row whose table name has a quote and a new line inside the quotes. */
export const BILL_ROW = '7,"โต๊ะ ""A""\nบรรทัดสอง","dine_in","paid",2026-03-10 12:00:00,2026-03-10 12:30:00,130,,'

export function exportFixture(day: string = EXPORT_DAY): {
  day: string
  server_now: string
  files: { key: string; filename: string; row_count: number; csv: string }[]
  open_bills: { count: number; oldest_opened_at: string | null }
  voided_earlier: { day: string; count: number }[]
} {
  return {
    day,
    server_now: '2026-03-10T12:34:56.789+00:00',
    files: EXPORT_KEYS.map((key) => ({
      key,
      filename: `noodle-shop-${day}-${key}.csv`,
      row_count: key === 'bills' ? 1 : 0,
      csv: `${EXPORT_HEADERS[key]}\r\n${key === 'bills' ? `${BILL_ROW}\r\n` : ''}`,
    })),
    open_bills: { count: 2, oldest_opened_at: '2026-03-09 19:05:00' },
    voided_earlier: [{ day: '2026-03-08', count: 1 }, { day: '2026-03-09', count: 2 }],
  }
}
