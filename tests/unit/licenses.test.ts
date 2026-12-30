// public/licenses.txt goes out with the site: the fonts and packages in it
// have licences that ask for their text to come along. Every package the site
// is built from (dependencies, and what they bring) has to be in the file,
// with the text of its own licence file.
//
// Red after adding or updating a package? Copy the text of the file named in
// the message into public/licenses.txt, with the package above it.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replaceAll('\r\n', '\n') : '')
const licenses = read('public/licenses.txt')
const listed = new Set([...licenses.matchAll(/^- (\S+) \(.+\)$/gm)].map((m) => m[1]))

type Lock = { packages: Record<string, { dev?: boolean; optional?: boolean; devOptional?: boolean; peer?: boolean }> }
const lock = JSON.parse(read('package-lock.json')) as Lock
const nameOf = (path: string) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
const shipped = Object.entries(lock.packages)
  .filter(([path, p]) => path !== '' && !p.dev && !p.optional && !p.devOptional && !p.peer)
  .map(([path]) => path)
const direct = Object.keys((JSON.parse(read('package.json')) as { dependencies: Record<string, string> }).dependencies)

describe('public/licenses.txt', () => {
  it.each(direct)('%s, a dependency of package.json, is listed', (name) => {
    expect(listed).toContain(name)
  })

  it('nothing is listed that the site is not built from', () => {
    expect([...listed].sort()).toEqual([...new Set(shipped.map(nameOf))].sort())
  })

  it.each(shipped)('%s: the whole text of its licence', (path) => {
    const files = readdirSync(path).filter((f) => /^licen[cs]e/i.test(f))
    expect(files, `${path} has a licence file`).not.toEqual([])
    for (const file of files) expect(licenses.includes(read(`${path}/${file}`).trim()), `${path}/${file}`).toBe(true)
  })

  it('the fonts: SIL OFL 1.1 with their copyright lines', () => {
    expect(licenses).toContain('SIL OPEN FONT LICENSE Version 1.1')
    expect(licenses).toMatch(/Copyright \d{4} The Kanit Project Authors/)
    expect(licenses).toMatch(/Copyright \d{4} The Sarabun Project Authors/)
  })
})
