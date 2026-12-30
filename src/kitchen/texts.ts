// T6.1: every Thai text of the kitchen screen. Design: docs/design/kitchen-ui.md.

export const KITCHEN_TEXT = {
  title: 'ครัว',
  start: 'เริ่มรับออเดอร์',
  startHint: 'แตะหนึ่งครั้งเพื่อเปิดเสียงแจ้งออเดอร์ใหม่ และให้จอไม่ดับ',
  connecting: 'กำลังโหลดออเดอร์…',
  cannotConnect: 'ยังเชื่อมต่อไม่ได้',
  cannotConnectHint: 'ตรวจสอบอินเทอร์เน็ตของเครื่องนี้ ระบบกำลังลองใหม่เอง',
  retry: 'ลองใหม่',
  dropped: 'เชื่อมต่อหลุด กำลังเชื่อมต่อใหม่… ออเดอร์ใหม่อาจยังไม่ขึ้น',
  lastUpdated: (clock: string) => `ข้อมูลล่าสุด ${clock}`,
  empty: 'ยังไม่มีออเดอร์',
  live: 'ออนไลน์',
  offline: 'หลุด',
  signOut: 'ออกจากระบบ',
  pending: 'รอทำ',
  cooking: 'กำลังทำ',
  takeaway: 'ห่อกลับ',
  cancelled: 'ยกเลิก',
  note: 'หมายเหตุ',
  orderedAt: (clock: string) => `สั่ง ${clock}`,
  /** "รอ 59 นาที", "รอ 1 ชม.", "รอ 1 ชม. 5 นาที" */
  waiting: (minutes: number) => {
    if (minutes < 60) return `รอ ${minutes} นาที`
    const rest = minutes % 60
    return `รอ ${Math.floor(minutes / 60)} ชม.${rest > 0 ? ` ${rest} นาที` : ''}`
  },
  orderCount: (n: number) => `${n} ออเดอร์`,
  lateCount: (n: number) => `รอนาน ${n} ออเดอร์`,
  // T6.2
  tabBoard: (n: number) => `กำลังทำอยู่ (${n})`,
  tabDone: 'เสร็จแล้ววันนี้',
  startCooking: 'เริ่มทำ',
  markDone: 'เสร็จ',
  reopen: 'ย้อนกลับไปกำลังทำ',
  undo: 'เลิกทำ',
  undoText: (tableName: string) => `เสร็จ ${tableName}`,
  doneAt: (clock: string) => `เสร็จ ${clock}`,
  doneEmpty: 'ยังไม่มีออเดอร์ที่เสร็จวันนี้',
  doneLoading: 'กำลังโหลด…',
  statusChanged: 'ออเดอร์นี้มีเครื่องอื่นเปลี่ยนไปแล้ว',
  statusBillCancelled: 'บิลนี้ถูกยกเลิกแล้ว',
  statusFailed: 'เปลี่ยนสถานะไม่สำเร็จ ลองอีกครั้ง',
  dismiss: 'ปิด',
} as const

/** "รอ N นาที" turns red from this many minutes. */
export const LONG_WAIT_MINUTES = 15
