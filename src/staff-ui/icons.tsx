// The drawn icons of the staff menus (StaffRail, ManagerBar).

const ICONS = {
  tables: 'M4 9h16M6 9l-1 10M18 9l1 10M9 14h6',
  kitchen: 'M7 13a4 4 0 1 1 1.5-7.7 4 4 0 0 1 7 0A4 4 0 1 1 17 13v7H7zM7 17h10',
  menu: 'M4 12h16a8 8 0 0 1-16 0zM9 8c0-2 2-2 2-4M14 8c0-2 2-2 2-4',
  report: 'M5 20V11M12 20V4M19 20v-6M3 20h18',
  export: 'M12 4v11M8 11l4 4 4-4M5 20h14',
  manager: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  signOut: 'M10 4H5v16h5M10 12h10M16 8l4 4-4 4',
} as const

type IconName = keyof typeof ICONS
export type RailIcon = Exclude<IconName, 'signOut' | 'more'>

export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" focusable="false">
      <path
        d={ICONS[name]}
        fill="none"
        stroke="currentColor"
        strokeWidth={name === 'more' ? 4 : 2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
