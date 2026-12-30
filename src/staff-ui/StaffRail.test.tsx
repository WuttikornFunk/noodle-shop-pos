import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { StaffRail } from './StaffRail'

const render = (displayName: string | null = 'พนักงาน 1') =>
  renderToString(
    <MemoryRouter>
      <StaffRail
        label="เมนูหลัก"
        items={[
          { to: '/a', label: 'หน้าหนึ่ง', icon: 'tables' },
          { to: '/b', label: 'หน้าสอง', icon: 'manager' },
        ]}
        current={1}
        currentKind="page"
        displayName={displayName}
        signOutLabel="ออกจากระบบ"
        onSignOut={() => {}}
        signingOut={false}
      />
    </MemoryRouter>,
  )

describe('StaffRail', () => {
  it('shows the links it was given, each with a drawn icon and its name', () => {
    const links = render().match(/<a [\s\S]*?<\/a>/g) ?? []
    expect(links.map((l) => /href="([^"]+)"/.exec(l)?.[1])).toEqual(['/a', '/b'])
    expect(links.map((l) => l.replace(/<[^>]+>/g, ''))).toEqual(['หน้าหนึ่ง', 'หน้าสอง'])
    for (const l of links) expect(l).toMatch(/<svg[^>]*aria-hidden="true"/)
  })

  it('marks the current link only', () => {
    const links = render().match(/<a [\s\S]*?<\/a>/g) ?? []
    expect(links.map((l) => /aria-current="(\w+)"/.exec(l)?.[1])).toEqual([undefined, 'page'])
  })

  it('has who is signed in, when known, and sign out', () => {
    expect(render()).toContain('พนักงาน 1')
    expect(render()).toMatch(/<button[^>]*>[\s\S]*ออกจากระบบ/)
    expect(render(null)).not.toContain('wv-user')
  })
})
