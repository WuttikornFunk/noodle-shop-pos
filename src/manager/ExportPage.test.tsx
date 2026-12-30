// T9.4 part 3: the export screen for a given state (renderToString: no DOM, no
// effects). The behaviour is in export-controller.test.ts, the real browser in
// tests/e2e/manager-export.e2e.ts.
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { ExportState } from './export-controller'
import { exportFixture } from './export/fixture'
import { parseExportAnswer, type ExportAnswer } from './export/parse'
import { ExportScreen } from './ExportPage'

vi.mock('../lib/supabase', () => ({ supabase: {} }))

function answerOf(change: (raw: ReturnType<typeof exportFixture>) => void = () => {}): ExportAnswer {
  const raw = exportFixture()
  change(raw)
  const answer = parseExportAnswer(raw)
  if (!answer) throw new Error('fixture')
  return answer
}

function render(state: Partial<ExportState> = {}): string {
  const full: ExportState = {
    phase: 'ready',
    day: '2026-03-10',
    today: '2026-03-10',
    answer: answerOf(),
    downloadFailed: null,
    ...state,
  }
  return renderToString(
    <MemoryRouter>
      <ExportScreen state={full} onSelect={() => {}} onReload={() => {}} onDownload={() => {}} />
    </MemoryRouter>,
  ).replace(/<!-- -->/g, '')
}

/** The opening tag of the download button of a set. */
function button(html: string, name: string): string {
  const tag = html.match(/<button[^>]*>/g)?.find((t) => t.includes(`aria-label="ดาวน์โหลด ${name}"`))
  if (!tag) throw new Error(`no button for ${name}`)
  return tag
}

describe('the export screen', () => {
  it('a day picker from 2020-01-01 to today, a reload button, the four sets with counts', () => {
    const html = render()
    expect(html).toContain('type="date"')
    expect(html).toContain('min="2020-01-01"')
    expect(html).toContain('max="2026-03-10"')
    expect(html).toContain('value="2026-03-10"')
    expect(html).toContain('โหลดใหม่')
    for (const name of ['บิล', 'รายการในออเดอร์', 'การจ่ายเงิน', 'รายการยกเลิก']) expect(html).toContain(name)
    expect(html).toContain('1 แถว')
  })

  it('an empty set has its button off and says "ไม่มีรายการ"', () => {
    const html = render()
    expect(button(html, 'บิล')).not.toContain('disabled')
    expect(button(html, 'รายการในออเดอร์')).toContain('disabled')
    expect(html).toContain('ไม่มีรายการ')
  })

  it('a day with nothing says so', () => {
    const empty = answerOf((r) => {
      r.files[0].row_count = 0
      r.files[0].csv = `${r.files[0].csv.split('\r\n')[0]}\r\n`
    })
    expect(render({ answer: empty })).toContain('ไม่มีข้อมูลของวันที่เลือก')
    expect(render()).not.toContain('ไม่มีข้อมูลของวันที่เลือก')
  })

  it('no csv text is anywhere in the page', () => {
    const answer = answerOf()
    const html = render({ answer })
    for (const file of answer.files) {
      for (const line of file.csv.split('\r\n').filter((l) => l !== '')) expect(html).not.toContain(line.slice(0, 20))
    }
    expect(html).not.toContain('noodle-shop-2026')
  })

  it('open bills: warned for today only', () => {
    const text = 'ยังมีบิลเปิดอยู่ 2 บิล (เก่าสุดเปิดเมื่อ 9 มี.ค. 19:05 น.) บิลที่ยังไม่ปิดไม่อยู่ในไฟล์ ปิดบิลก่อนส่งออก'
    expect(render()).toContain(text)
    const past = answerOf((r) => (r.server_now = '2026-03-11T05:00:00+00:00'))
    expect(render({ answer: past, today: '2026-03-11' })).not.toContain('ยังมีบิลเปิดอยู่')
  })

  it('voided_earlier: one line and one button for each day', () => {
    const html = render()
    expect(html).toContain('มีการยกเลิกการรับเงินของวัน 8 มี.ค. 2569 (1 รายการ) ไฟล์ของวัน 8 มี.ค. 2569 ที่ส่งออกไปแล้วล้าสมัย')
    expect(html).toContain('(2 รายการ)')
    expect(html).toContain('ดูวัน 8 มี.ค. 2569')
    expect(html).toContain('ดูวัน 9 มี.ค. 2569')
    expect(render({ answer: answerOf((r) => (r.voided_earlier = [])) })).not.toContain('ยกเลิกการรับเงิน')
  })

  it('a download that failed is told on the screen', () => {
    expect(render()).not.toContain('ดาวน์โหลดไม่สำเร็จ')
    expect(render({ downloadFailed: 'bills' })).toContain('ดาวน์โหลดไม่สำเร็จ')
  })

  it('loading, unsure (with retry), invalid day, not allowed: no download button', () => {
    const loading = render({ phase: 'loading', answer: null })
    expect(loading).toContain('กำลังโหลด…')
    const unsure = render({ phase: 'unsure', answer: null })
    expect(unsure).toContain('ยังดึงข้อมูลไม่ได้')
    expect(unsure).toContain('ลองอีกครั้ง')
    const invalid = render({ phase: 'invalid_day', day: '2019-01-01', answer: null })
    expect(invalid).toContain('วันที่นี้เลือกไม่ได้')
    expect(invalid).toContain('type="date"')
    const refused = render({ phase: 'not_allowed', answer: null })
    expect(refused).toContain('บัญชีนี้ไม่มีสิทธิ์แล้ว')
    expect(refused).not.toContain('type="date"')
    for (const html of [loading, unsure, invalid, refused]) expect(html).not.toContain('aria-label="ดาวน์โหลด')
  })
})
