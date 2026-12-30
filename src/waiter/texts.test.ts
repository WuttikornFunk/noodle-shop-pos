import { describe, expect, it } from 'vitest'
import { WAITER_TEXT as T } from './texts'

// T7.1: every Thai text of the waiter screen = docs/design/waiter-ui.md section 7.

describe('WAITER_TEXT (section 7 of the design)', () => {
  it('header and connection', () => {
    expect(T.title).toBe('เด็กเสิร์ฟ')
    expect(T.live).toBe('ออนไลน์')
    expect(T.offline).toBe('หลุด')
    expect(T.signOut).toBe('ออกจากระบบ')
  })

  it('table cards', () => {
    expect(T.tablesHeading(3)).toBe('โต๊ะที่เปิดบิล (3)')
    expect(T.noTables).toBe('ยังไม่มีโต๊ะที่เปิดบิล')
    expect(T.takeaway).toBe('ห่อกลับ')
    expect(T.baht(145)).toBe('145 บาท')
    expect(T.dishes(4)).toBe('4 ชิ้น')
    expect(T.cancelledCount(1)).toBe('ยกเลิก 1')
    expect(T.chipPending(1)).toBe('รอทำ 1')
    expect(T.chipCooking(2)).toBe('กำลังทำ 2')
    expect(T.chipDone(3)).toBe('เสร็จ 3')
    expect(T.cardTime('14:05', '14:32')).toBe('เปิดบิล 14:05 · สั่งล่าสุด 14:32')
    expect(T.cardTime('14:05', null)).toBe('เปิดบิล 14:05')
  })

  it('table page', () => {
    expect(T.back).toBe('‹ ทุกโต๊ะ')
    expect(T.openedAt('14:05')).toBe('เปิดบิล 14:05')
    expect(T.total(145)).toBe('ยอดรวม 145 บาท')
    expect(T.roundHeading(2, '14:32', T.sourceStaff)).toBe('รอบที่ 2 · สั่ง 14:32 · พนักงานสั่ง')
    expect(T.sourceCustomer).toBe('ลูกค้าสั่ง')
    expect(T.sourceStaff).toBe('พนักงานสั่ง')
    expect([T.pending, T.cooking, T.done]).toEqual(['รอทำ', 'กำลังทำ', 'เสร็จแล้ว'])
    expect(T.note).toBe('หมายเหตุ')
    expect(T.cancel).toBe('ยกเลิก')
    expect(T.cancelRound).toBe('ยกเลิกทั้งรอบ')
    expect(T.cancelledTag).toBe('ยกเลิก')
    expect(T.cancelledReason('สั่งผิด')).toBe('เหตุผล: สั่งผิด')
    expect(T.cancelledBy('เด็กเสิร์ฟ 1', '14:35')).toBe('โดย เด็กเสิร์ฟ 1 · 14:35')
    expect(T.afterCooking).toBe('ยกเลิกหลังครัวเริ่มทำ')
    // The tag on a round whose every dish is cancelled (one by one too): not the button's text.
    expect(T.roundCancelled).toBe('ยกเลิกครบทุกรายการ')
    expect(T.roundCancelled).not.toBe(T.cancelRound)
    expect(T.noBill).toBe('โต๊ะนี้ไม่มีบิลเปิดอยู่')
    expect(T.backToTables).toBe('กลับไปหน้าทุกโต๊ะ')
    expect(T.tableNotFound).toBe('ไม่พบโต๊ะนี้')
  })

  it('cancel dialog', () => {
    expect(T.dialogItem('กะเพราหมูสับ', 2)).toBe('ยกเลิก กะเพราหมูสับ × 2')
    expect(T.dialogRound(1, 3)).toBe('ยกเลิกทั้งรอบที่ 1 (3 รายการ)')
    expect(T.warnC2).toBe('ครัวเริ่มทำแล้ว จะบันทึกว่ายกเลิกหลังครัวเริ่มทำ')
    expect(T.reasonHeading).toBe('เหตุผล')
    expect(T.noteOptional).toBe('รายละเอียดเพิ่ม (ไม่บังคับ)')
    expect(T.noteRequired).toBe('ระบุเหตุผล (ต้องกรอก)')
    expect(T.noteCount(0)).toBe('0/100')
    expect(T.hintChoose).toBe('เลือกเหตุผลก่อน')
    expect(T.hintType).toBe('พิมพ์เหตุผลก่อน')
    expect(T.goBack).toBe('กลับ')
    expect(T.confirm).toBe('ยืนยันยกเลิก')
    expect(T.sending).toBe('กำลังยกเลิก…')
  })

  it('results', () => {
    expect(T.doneItem('ชาไทย')).toBe('ยกเลิกแล้ว: ชาไทย')
    expect(T.doneRound(2, 3)).toBe('ยกเลิกรอบที่ 2 แล้ว (3 รายการ)')
    expect(T.nowCancelled).toBe('รายการนี้ถูกยกเลิกแล้ว')
    expect(T.alreadyItem).toBe('รายการนี้ถูกยกเลิกไปแล้ว')
    expect(T.alreadyRound).toBe('รอบนี้ถูกยกเลิกครบแล้ว')
    expect(T.billClosed).toBe('บิลนี้ปิดหรือถูกยกเลิกแล้ว ยกเลิกรายการไม่ได้')
    expect(T.notFound).toBe('ไม่พบรายการนี้')
    expect(T.notAllowed).toBe('บัญชีนี้ยกเลิกรายการไม่ได้')
    expect(T.invalidReason).toBe('กรุณาเลือกหรือพิมพ์เหตุผล')
    expect(T.unsure).toBe('ไม่แน่ใจว่ายกเลิกสำเร็จหรือไม่')
    expect(T.unsureHint).toBe(
      'เน็ตอาจหลุดระหว่างส่ง กด "ตรวจสอบ" เพื่อดูรายการล่าสุด ถ้ายังไม่ขึ้นว่ายกเลิก กดยกเลิกใหม่ได้ ไม่ยกเลิกซ้ำ',
    )
    expect(T.check).toBe('ตรวจสอบ')
    expect(T.close).toBe('ปิด')
  })

  it('connection states', () => {
    expect(T.dropped).toBe('เชื่อมต่อหลุด กำลังเชื่อมต่อใหม่… ข้อมูลอาจไม่ใช่ล่าสุด')
    expect(T.lastUpdated('14:40')).toBe('ข้อมูลล่าสุด 14:40')
    expect(T.droppedNoCancel).toBe('เชื่อมต่อหลุด ยกเลิกไม่ได้ตอนนี้')
    expect(T.loading).toBe('กำลังโหลด…')
    expect(T.cannotConnect).toBe('ยังเชื่อมต่อไม่ได้')
    expect(T.cannotConnectHint).toBe('ตรวจสอบอินเทอร์เน็ตของเครื่องนี้ ระบบกำลังลองใหม่เอง')
    expect(T.retry).toBe('ลองใหม่')
  })

  it('T7.2: ordering for a table (section 9.8)', () => {
    // entries
    expect(T.orderMore).toBe('สั่งเพิ่ม')
    expect(T.orderFood).toBe('สั่งอาหาร')
    expect(T.freeHeading(3)).toBe('โต๊ะว่าง (3)')
    expect(T.freeAria('โต๊ะ 4')).toBe('สั่งอาหาร โต๊ะ 4')
    // the header of the order pages
    expect(T.orderBack('โต๊ะ 3')).toBe('‹ โต๊ะ 3')
    expect(T.orderTitle('โต๊ะ 3')).toBe('สั่งอาหาร · โต๊ะ 3')
    // the send button
    expect(T.sendToKitchen).toBe('ส่งเข้าครัว')
    expect(T.sendingOrder).toBe('กำลังส่ง…')
    expect(T.resend).toBe('ส่งอีกครั้ง')
    // after a send
    expect(T.sentDishes(3)).toBe('ส่งเข้าครัวแล้ว (3 ชิ้น)')
    expect(T.newBill).toBe(' · เปิดบิลใหม่')
    expect(T.priceAdjusted(155)).toBe('ราคาปรับตามเมนูล่าสุด ยอดรอบนี้ 155 บาท')
    expect(T.billReopened).toBe('บิลเดิมของโต๊ะนี้ปิดไปแล้ว ออเดอร์นี้อยู่ในบิลใหม่')
    expect(T.close).toBe('ปิด')
    // not sent
    expect(T.sendRefused).toBe('ส่งไม่สำเร็จ')
    expect(T.tableInactive).toBe('โต๊ะนี้ปิดใช้งานแล้ว สั่งไม่ได้')
    expect(T.tableNotFound).toBe('ไม่พบโต๊ะนี้')
    expect(T.orderNotAllowed).toBe('บัญชีนี้สั่งอาหารไม่ได้')
    expect(T.sendUnsure).toBe('ไม่แน่ใจว่าส่งถึงครัวหรือยัง')
    expect(T.sendUnsureHint).toBe('กด "ส่งอีกครั้ง" ได้ ระบบจะไม่สั่งซ้ำ ถ้าแก้ตะกร้าก่อนส่ง อาจได้ออเดอร์ซ้ำ')
    // cannot load: the section 5 texts
    expect(T.cannotConnect).toBe('ยังเชื่อมต่อไม่ได้')
    expect(T.retry).toBe('ลองใหม่')
    // the cart's line under the total (the customer's mentions paying)
    expect(T.cartHint).toBe('ส่งแล้วเข้าครัวทันที')
  })

  it('the reason buttons', () => {
    expect([T.reasonChangedMind, T.reasonWrongOrder, T.reasonOutOfStock, T.reasonOther]).toEqual([
      'ลูกค้าเปลี่ยนใจ',
      'สั่งผิด',
      'ของหมด',
      'อื่นๆ',
    ])
  })
})

describe('T7.3: takeaway texts (section 10.8 of the design)', () => {
  it('the "ห่อกลับ" section of /waiter', () => {
    expect(T.takeawayHeading(2, 3)).toBe('ห่อกลับ · ว่าง 2 จาก 3')
    expect(T.openTakeaway).toBe('+ เปิดห่อกลับ')
    expect(T.openTakeawayAria).toBe('เปิดห่อกลับ')
    expect(T.takeawayFullHint(3)).toBe('ห่อกลับเต็มทั้ง 3 ช่อง เก็บเงินบิลห่อกลับที่รับของแล้วก่อน')
  })

  it('the name dialog', () => {
    expect(T.labelDialogTitle).toBe('เปิดห่อกลับ')
    expect(T.labelField).toBe('ชื่อหรือเลขคิว')
    expect(T.labelHint).toBe('เช่น คุณเอ หรือ คิว 12 · ไม่ต้องใส่เบอร์โทร')
    expect(T.labelCount(5)).toBe('5/20')
    expect(T.labelEmpty).toBe('พิมพ์ชื่อหรือเลขคิวก่อน')
    expect(T.chooseFood).toBe('เลือกอาหาร ›')
    expect(T.draftPending(3)).toBe('มีรายการค้าง 3 ชิ้น')
    expect(T.discardDraft).toBe('ทิ้งร่างแล้วเริ่มใหม่')
  })

  it('the order pages, the results and the table page', () => {
    expect(T.takeawayNewTitle('คุณเอ')).toBe('ห่อกลับใหม่ · คุณเอ')
    expect(T.editLabel).toBe('แก้ชื่อ')
    expect(T.takeawayOpened('ห่อกลับ 2', 'คุณเอ', 3)).toBe('เปิด ห่อกลับ 2 · คุณเอ แล้ว ส่งเข้าครัว (3 ชิ้น)')
    expect(T.takeawayFull).toBe('ห่อกลับเต็มทุกช่อง ยังเปิดใหม่ไม่ได้')
    expect(T.labelInvalid).toBe('ชื่อหรือเลขคิวไม่ถูกต้อง')
    expect(T.takeawayNeedsLabel).toBe('บิลห่อกลับนี้ปิดไปแล้ว ถ้าลูกค้าสั่งเพิ่ม ให้เปิดห่อกลับใหม่')
    expect(T.slotTitle('ห่อกลับ 2', 'คุณเอ')).toBe('ห่อกลับ 2 · คุณเอ')
    expect(T.slotFree).toBe('ช่องห่อกลับนี้ว่าง')
  })
})

// T7.4 part 2: docs/design/waiter-ui.md 11.6
describe('WAITER_TEXT: the bill page (11.6)', () => {
  it('round heading of a staff round', () => {
    expect(T.sourceStaffBy('เด็กเสิร์ฟ 1')).toBe('พนักงานสั่ง · เด็กเสิร์ฟ 1')
    expect(T.roundHeading(2, '14:32', T.sourceStaffBy('เด็กเสิร์ฟ 1'))).toBe('รอบที่ 2 · สั่ง 14:32 · พนักงานสั่ง · เด็กเสิร์ฟ 1')
  })

  it('the voided-payment box', () => {
    expect(T.voidedHeading).toBe('การรับเงินที่ถูกยกเลิก')
    expect(T.voidedTag).toBe('ยกเลิกการรับเงิน')
    expect(T.payCash(145, 200, 55)).toBe('เงินสด 145 บาท · รับ 200 · ทอน 55')
    expect(T.payTransfer(145)).toBe('โอน 145 บาท')
    expect(T.receivedBy('เด็กเสิร์ฟ 1', '15:10')).toBe('รับเงินโดย เด็กเสิร์ฟ 1 · 15:10')
    expect(T.voidedBy('ผู้จัดการ 1', '15:20')).toBe('ยกเลิกโดย ผู้จัดการ 1 · 15:20')
    expect(T.reopened(205)).toBe('บิลนี้กลับมาเปิดแล้ว ต้องเก็บเงินใหม่ · ยอดรวมตอนนี้ 205 บาท')
  })
})

// T7.5 part 2: docs/design/waiter-ui.md 12.7
describe('WAITER_TEXT: cash payment (12.7)', () => {
  it('the button on the table page', () => {
    expect(T.payButton(205)).toBe('เก็บเงิน 205 บาท')
    expect(T.payDropped).toBe('เชื่อมต่อหลุด เก็บเงินไม่ได้ตอนนี้')
  })

  it('the cash sheet', () => {
    expect(T.cashTitle('โต๊ะ 2')).toBe('เก็บเงินสด · โต๊ะ 2')
    expect(T.amountDue).toBe('ยอดที่ต้องรับ')
    expect(T.cashReceived).toBe('รับเงินมา')
    expect(T.bahtUnit).toBe('บาท')
    expect(T.exact).toBe('พอดี')
    expect(T.changeHeading).toBe('เงินทอน')
    expect(T.calculating).toBe('กำลังคำนวณ…')
    expect(T.short(105)).toBe('เงินที่รับน้อยกว่ายอด ยังขาด 105 บาท')
    expect(T.goBack).toBe('กลับ')
    expect(T.confirmPay(500)).toBe('ยืนยันรับเงิน 500 บาท')
    expect(T.confirmPayEmpty).toBe('ยืนยันรับเงิน')
    expect(T.saving).toBe('กำลังบันทึก…')
    expect(T.previewFailed).toBe('คำนวณเงินทอนไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วกดลองใหม่')
  })

  it('results', () => {
    expect(T.totalChanged(230)).toBe('ยอดเปลี่ยนเป็น 230 บาท (มีรายการเพิ่มหรือยกเลิก) ตรวจเงินทอนใหม่แล้วยืนยันอีกครั้ง')
    expect(T.payNotAllowed).toBe('บัญชีนี้รับเงินไม่ได้')
  })

  it('unsure', () => {
    expect(T.payUnsure).toBe('ไม่แน่ใจว่ารับเงินสำเร็จหรือไม่')
    expect(T.payUnsureHint).toBe('กด "ตรวจสอบ" ก่อน อย่ารับเงินซ้ำ')
    expect(T.check).toBe('ตรวจสอบ')
    expect(T.checkedOpen).toBe('ยังไม่ได้รับเงิน กดยืนยันได้อีกครั้ง')
    expect(T.checkedCancelled).toBe('บิลนี้ถูกยกเลิกแล้ว ไม่ต้องรับเงิน')
  })

  it('the bill page', () => {
    expect(T.billPaid).toBe('ชำระแล้ว')
    expect(T.billOpen).toBe('ยังไม่ได้ชำระ')
    expect(T.closedAt('15:10')).toBe('ปิดบิล 15:10')
    expect(T.paidBar).toBe('รับเงินแล้ว')
    expect(T.billCancelled).toBe('บิลถูกยกเลิก')
    expect(T.goPay).toBe('ไปหน้าโต๊ะเพื่อเก็บเงิน')
    expect(T.billNotFound).toBe('ไม่พบบิลนี้')
    expect(T.backToTables).toBe('กลับไปหน้าทุกโต๊ะ')
  })
})

// T7.5 fix: who received the money (12.4-12.5)
describe('WAITER_TEXT: received by us / by someone else', () => {
  it('the bar after "ตรวจสอบ" for our own payment, the orange box for another person', () => {
    expect(T.paidCheckedMine).toBe('รับเงินแล้ว (คำตอบหายระหว่างส่ง แต่บันทึกสำเร็จ)')
    expect(T.paidByOtherAlert('ผู้จัดการ 1', '15:10')).toBe('ผู้จัดการ 1 รับเงินโต๊ะนี้ไปแล้ว · 15:10 ไม่ต้องรับหรือทอนเงินซ้ำ')
  })

  it('the old "บิลนี้รับเงินแล้ว โดย …" text is gone', () => {
    expect(Object.hasOwn(T, 'paidByOther')).toBe(false)
  })
})
