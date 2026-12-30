import { describe, expect, it } from 'vitest'
import { formatCancelReason, NOTE_MAX, noteLabel, REASON_CHOICES, REASON_MAX, type ReasonChoice } from './cancel-reason'

// T7.1 (owner's 3ก, Q1): one text in cancel_reason, "label" or "label: text".
// The database refuses more than 120 characters (invalid_reason).

describe('REASON_CHOICES', () => {
  it('the four buttons, in order', () => {
    expect(REASON_CHOICES.map((c) => c.label)).toEqual(['ลูกค้าเปลี่ยนใจ', 'สั่งผิด', 'ของหมด', 'อื่นๆ'])
  })
})

describe('formatCancelReason (the table in docs/design/waiter-ui.md)', () => {
  it.each<[ReasonChoice, string, string]>([
    ['changed_mind', '', 'ลูกค้าเปลี่ยนใจ'],
    ['wrong_order', 'จะเอาเส้นเล็ก', 'สั่งผิด: จะเอาเส้นเล็ก'],
    ['out_of_stock', '', 'ของหมด'],
    ['other', 'ลูกค้ารอนานเกินไป', 'อื่นๆ: ลูกค้ารอนานเกินไป'],
  ])('%s + "%s" -> "%s"', (choice, note, reason) => {
    expect(formatCancelReason(choice, note)).toEqual({ ok: true, reason })
  })

  it('nothing chosen -> cannot confirm ("เลือกเหตุผลก่อน")', () => {
    expect(formatCancelReason(null, '')).toEqual({ ok: false, hint: 'choose' })
    expect(formatCancelReason(null, 'มีข้อความ')).toEqual({ ok: false, hint: 'choose' })
  })

  it('"อื่นๆ" without text -> cannot confirm ("พิมพ์เหตุผลก่อน")', () => {
    expect(formatCancelReason('other', '')).toEqual({ ok: false, hint: 'type' })
  })

  it('"อื่นๆ" with spaces only -> cannot confirm', () => {
    expect(formatCancelReason('other', '   ')).toEqual({ ok: false, hint: 'type' })
    expect(formatCancelReason('other', '\t \n')).toEqual({ ok: false, hint: 'type' })
  })

  it('spaces at both ends are trimmed; spaces only on a fixed label = the label alone', () => {
    expect(formatCancelReason('wrong_order', '  เส้นผิด  ')).toEqual({ ok: true, reason: 'สั่งผิด: เส้นผิด' })
    expect(formatCancelReason('changed_mind', '   ')).toEqual({ ok: true, reason: 'ลูกค้าเปลี่ยนใจ' })
  })

  it(`the typed text may be ${NOTE_MAX} characters, not more`, () => {
    expect(NOTE_MAX).toBe(100)
    expect(formatCancelReason('other', 'ก'.repeat(100))).toEqual({ ok: true, reason: `อื่นๆ: ${'ก'.repeat(100)}` })
    expect(formatCancelReason('other', 'ก'.repeat(101))).toEqual({ ok: false, hint: 'too_long' })
    // Counted after trimming.
    expect(formatCancelReason('other', `  ${'ก'.repeat(100)}  `)).toEqual({ ok: true, reason: `อื่นๆ: ${'ก'.repeat(100)}` })
  })

  it(`the longest reason the screen can build is within the database limit (${REASON_MAX})`, () => {
    expect(REASON_MAX).toBe(120)
    const longest = Math.max(
      ...REASON_CHOICES.map((c) => {
        const r = formatCancelReason(c.choice, 'ก'.repeat(NOTE_MAX))
        if (!r.ok) throw new Error('should be accepted')
        return r.reason.length
      }),
    )
    expect(longest).toBe(117) // "ลูกค้าเปลี่ยนใจ" (15) + ": " (2) + 100
    expect(longest).toBeLessThanOrEqual(REASON_MAX)
  })
})

describe('noteLabel', () => {
  it('optional for the fixed reasons, required for "อื่นๆ"', () => {
    expect(noteLabel(null)).toBe('รายละเอียดเพิ่ม (ไม่บังคับ)')
    expect(noteLabel('changed_mind')).toBe('รายละเอียดเพิ่ม (ไม่บังคับ)')
    expect(noteLabel('wrong_order')).toBe('รายละเอียดเพิ่ม (ไม่บังคับ)')
    expect(noteLabel('out_of_stock')).toBe('รายละเอียดเพิ่ม (ไม่บังคับ)')
    expect(noteLabel('other')).toBe('ระบุเหตุผล (ต้องกรอก)')
  })
})
