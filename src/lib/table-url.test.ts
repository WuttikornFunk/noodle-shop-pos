import { describe, expect, it } from 'vitest'
import { buildTableUrl } from './table-url'

// Made-up tokens in the right shape (32 lower-case hex characters). Real
// tokens come only from the database and are never written in a file.
const TOKEN = '0123456789abcdef0123456789abcdef'
const LONG_TOKEN = `${TOKEN}${TOKEN}`

describe('buildTableUrl', () => {
  it('builds {base}/t/{token}', () => {
    expect(buildTableUrl('https://shop.example', TOKEN)).toBe(`https://shop.example/t/${TOKEN}`)
  })

  it('accepts http:// (local development)', () => {
    expect(buildTableUrl('http://localhost:5173', TOKEN)).toBe(`http://localhost:5173/t/${TOKEN}`)
  })

  it('removes one trailing slash from the base', () => {
    expect(buildTableUrl('https://shop.example/', TOKEN)).toBe(`https://shop.example/t/${TOKEN}`)
  })

  it('removes several trailing slashes from the base', () => {
    expect(buildTableUrl('https://shop.example///', TOKEN)).toBe(`https://shop.example/t/${TOKEN}`)
  })

  it('keeps a path in the base', () => {
    expect(buildTableUrl('https://shop.example/pos/', TOKEN)).toBe(`https://shop.example/pos/t/${TOKEN}`)
  })

  it('accepts a token longer than 32 characters', () => {
    expect(buildTableUrl('https://shop.example', LONG_TOKEN)).toBe(`https://shop.example/t/${LONG_TOKEN}`)
  })

  it.each([
    ['no scheme', 'shop.example'],
    ['ftp scheme', 'ftp://shop.example'],
    ['javascript: scheme', 'javascript:alert(1)'],
    ['protocol-relative', '//shop.example'],
    ['empty', ''],
    ['scheme only', 'https://'],
    ['leading space', ' https://shop.example'],
    ['query string', 'https://shop.example/?a=1'],
    ['fragment', 'https://shop.example/#top'],
  ])('throws for a base URL with %s', (_label, base) => {
    expect(() => buildTableUrl(base, TOKEN)).toThrow()
  })

  it.each([
    ['empty', ''],
    ['31 characters', TOKEN.slice(1)],
    ['upper case', TOKEN.toUpperCase()],
    ['a non-hex letter', `${TOKEN.slice(1)}g`],
    ['spaces around it', ` ${TOKEN} `],
    ['a slash', `${TOKEN.slice(1)}/`],
    ['a path trick', `../${TOKEN}`],
  ])('throws for a token with %s', (_label, token) => {
    expect(() => buildTableUrl('https://shop.example', token)).toThrow()
  })

  it('does not put the token in the error message', () => {
    const badToken = `${TOKEN}X`
    let message = ''
    try {
      buildTableUrl('https://shop.example', badToken)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).not.toBe('')
    expect(message).not.toContain(TOKEN)
  })
})
