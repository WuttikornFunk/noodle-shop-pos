import type { PlaceholderIcon as Kind } from './menu-model'

// Line icons for a dish with no photo. Decorative: the card's name says
// what it is.
export function PlaceholderIcon({ kind }: { kind: Kind }) {
  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {kind === 'bowl' && (
        <>
          <path d="M8 30h48a24 22 0 0 1-48 0z" />
          <path d="M22 52h20" />
          <path d="M40 8 28 28M48 10 34 28" />
          <path d="M20 22c0-4 4-4 4-8M30 20c0-3 3-3 3-6" />
        </>
      )}
      {kind === 'plate' && (
        <>
          <ellipse cx="32" cy="38" rx="26" ry="12" />
          <ellipse cx="32" cy="36" rx="15" ry="6" />
          <path d="M24 30c0-6 4-10 8-10s8 4 8 10" />
          <path d="M26 12c0 3 3 3 3 6M36 10c0 3 3 3 3 6" />
        </>
      )}
      {kind === 'glass' && (
        <>
          <path d="M18 14h28l-4 42H22z" />
          <path d="M20 26h24" />
          <path d="M38 6l-4 20" />
          <circle cx="28" cy="38" r="2" />
          <circle cx="36" cy="44" r="2" />
        </>
      )}
    </svg>
  )
}
