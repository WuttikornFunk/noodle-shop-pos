import { describe, expect, it } from 'vitest'
import { classifyLinkResult, parseReceiptLink, receiptUrl } from './receipt-link'
import { WAITER_TEXT as T } from './texts'

// T8.1 / T7.7 part 2: waiter_get_receipt_link, the link the waiter shows.

const TOKEN = '0123456789abcdef0123456789abcdef'

describe('parseReceiptLink: exactly {token: 32 lower-case hex}', () => {
  it('a good answer', () => {
    expect(parseReceiptLink({ token: TOKEN })).toBe(TOKEN)
  })
  it.each<[string, unknown]>([
    ['null', null],
    ['a string', TOKEN],
    ['an array', [TOKEN]],
    ['no token', {}],
    ['token null', { token: null }],
    ['token a number', { token: 5 }],
    ['token too short', { token: TOKEN.slice(1) }],
    ['token upper case', { token: TOKEN.toUpperCase() }],
    ['token not hex', { token: 'z'.repeat(32) }],
    ['an extra key', { token: TOKEN, bill_id: 1 }],
  ])('is not an answer: %s', (_name, data) => {
    expect(parseReceiptLink(data)).toBeNull()
  })
})

describe('receiptUrl', () => {
  it('origin + /r/ + token, nothing else', () => {
    expect(receiptUrl('https://shop.example', TOKEN)).toBe(`https://shop.example/r/${TOKEN}`)
    expect(receiptUrl('http://localhost:5180', TOKEN)).toBe(`http://localhost:5180/r/${TOKEN}`)
  })
})

describe('classifyLinkResult', () => {
  it('a token', () => {
    expect(classifyLinkResult({ data: { token: TOKEN }, error: null })).toEqual({ kind: 'ok', token: TOKEN })
  })
  it('the reasons the database gives', () => {
    expect(classifyLinkResult({ data: null, error: { code: 'P0001', message: 'bill_not_found' } })).toEqual({ kind: 'notFound' })
    expect(classifyLinkResult({ data: null, error: { code: 'P0001', message: 'staff_not_allowed' } })).toEqual({ kind: 'notAllowed' })
  })
  it('any other error and a garbled answer are failures; the error is not kept', () => {
    expect(classifyLinkResult({ data: null, error: { code: '500', message: 'boom' } })).toEqual({ kind: 'failed' })
    expect(classifyLinkResult({ data: null, error: { code: '42501', message: 'bill_not_found' } })).toEqual({ kind: 'failed' })
    expect(classifyLinkResult({ data: null, error: new Error('network') })).toEqual({ kind: 'failed' })
    expect(classifyLinkResult({ data: { token: 'x' }, error: null })).toEqual({ kind: 'failed' })
    expect(classifyLinkResult({ data: undefined, error: null })).toEqual({ kind: 'failed' })
  })
})

describe('WAITER_TEXT: the receipt button and sheet', () => {
  it('texts', () => {
    expect(T.receiptButton).toBe('ใบเสร็จของลูกค้า')
    expect(T.receiptCreating).toBe('กำลังสร้างลิงก์…')
    expect(T.receiptLoadFailed).toBe('สร้างลิงก์ไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วกดลองใหม่')
    expect(T.receiptScanHint).toBe('ให้ลูกค้าสแกนด้วยกล้องมือถือ')
    expect(T.receiptQrLabel).toBe('QR ใบเสร็จ')
    expect(T.receiptCopy).toBe('คัดลอกลิงก์')
    expect(T.receiptCopied).toBe('คัดลอกแล้ว')
    expect(T.receiptCopyFailed).toBe('คัดลอกไม่ได้ ให้ลูกค้าสแกน QR แทน')
    expect(T.receiptNone).toBe('บิลนี้ยังไม่มีใบเสร็จที่ใช้ได้')
    expect(T.receiptNotAllowed).toBe('บัญชีนี้ดูใบเสร็จไม่ได้')
    expect(T.receiptNetwork).toBe('เปิดใบเสร็จไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วกดลองใหม่')
  })
  it('the QR label carries no link and no token', () => {
    expect(T.receiptQrLabel).not.toMatch(/\/r\/|[0-9a-f]{32}/)
  })
})
