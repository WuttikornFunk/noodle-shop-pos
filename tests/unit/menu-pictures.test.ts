// Every picture a migration gives to a dish is a file of the web app: the page
// shows /menu/{image_path}, and a missing file would be a broken picture.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const MIGRATIONS = 'supabase/migrations'

/** The .webp names in a migration, without its comments. */
function pictures(file: string): string[] {
  const sql = readFileSync(`${MIGRATIONS}/${file}`, 'utf8').replace(/--.*$/gm, '')
  return [...sql.matchAll(/'([a-z0-9-]+\.webp)'/g)].map((m) => m[1])
}

const byFile = readdirSync(MIGRATIONS).map((file) => [file, pictures(file)] as const)
const set = byFile.filter(([, names]) => names.length > 0)

describe('the pictures set by the migrations', () => {
  it('are found: 6 of T5.2 and 12 more, no name twice', () => {
    expect(set.map(([file, names]) => [file.replace(/^\d+_/, ''), names.length])).toEqual([
      ['menu_images.sql', 6],
      ['menu_pictures.sql', 12],
    ])
    const names = set.flatMap(([, n]) => n)
    expect(new Set(names).size).toBe(names.length)
  })
  it.each(set.flatMap(([, names]) => names))('%s is in public/menu', (name) => {
    expect(existsSync(`public/menu/${name}`)).toBe(true)
  })
})
