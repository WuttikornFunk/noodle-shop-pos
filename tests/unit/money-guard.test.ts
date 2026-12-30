/// <reference types="vite/client" />
// Point A guard (rule D3): the web code computes no
// money. Every file of src/ (tests and fixtures excepted) is parsed, and any
// + - * / % **, reduce, Math.* or toFixed whose operands carry a money name
// fails, unless it is listed in ALLOWED with its reason.
//
// It is a tripwire, not a proof: money moved into a variable with an
// unrelated name before the arithmetic is not seen.
//
// Red here? Do not just add an entry. The figure must come from the database
// (price_cart, bill_total, cash_change, ...); list it only after deciding
// that it is not a money computation.

import { parseAst } from 'vite'
import { describe, expect, it } from 'vitest'

/** file + the code exactly as flagged (spaces collapsed) + why it is fine. */
const ALLOWED: { file: string; code: string; why: string }[] = [
  {
    file: '/src/customer/menu-model.ts',
    code: 'Math.min(...onSale.map((v) => v.price))',
    why: 'Q3 (17 Dec 2026): picks the lowest price read from the menu for "เริ่ม … บาท"; no new figure',
  },
]

/** Words of an identifier (camelCase and snake_case split) that mean money. */
const MONEY_WORDS = new Set(
  [
    'price', 'prices', 'total', 'totals', 'subtotal', 'sum', 'amount', 'amounts', 'baht', 'satang', 'money',
    'cash', 'change', 'due', 'delta', 'short', 'discount', 'tax', 'vat', 'fee', 'tip', 'cost', 'balance',
  ],
)

const ARITHMETIC = new Set(['+', '-', '*', '/', '%', '**'])
const ASSIGNING = new Set(['+=', '-=', '*=', '/=', '%=', '**='])

type Node = { type: string; start: number; end: number; [key: string]: unknown }

function isNode(x: unknown): x is Node {
  return typeof x === 'object' && x !== null && typeof (x as { type?: unknown }).type === 'string'
}

function childrenOf(node: Node): Node[] {
  return Object.values(node).flatMap((v) => (Array.isArray(v) ? v.filter(isNode) : isNode(v) ? [v] : []))
}

function moneyName(node: Node): boolean {
  if (node.type === 'Identifier' || node.type === 'JSXIdentifier') {
    const words = String(node.name)
      .split(/_|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
      .map((w) => w.toLowerCase())
    if (words.some((w) => MONEY_WORDS.has(w))) return true
  }
  return childrenOf(node).some(moneyName)
}

/** The operands of a whole a + b + c chain. */
function plusOperands(node: Node): Node[] {
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    return [...plusOperands(node.left as Node), ...plusOperands(node.right as Node)]
  }
  return [node]
}

function isText(node: Node): boolean {
  return node.type === 'TemplateLiteral' || (node.type === 'Literal' && typeof node.value === 'string')
}

function isArithmeticCall(node: Node): boolean {
  if (node.type !== 'CallExpression') return false
  const callee = node.callee as Node
  if (callee.type !== 'MemberExpression') return false
  const object = callee.object as Node
  const method = (callee.property as Node).name
  if (object.type === 'Identifier' && object.name === 'Math') return true
  return method === 'reduce' || method === 'reduceRight' || method === 'toFixed'
}

/** The money computations in one file, as { line, code }. */
function moneyMath(code: string, lang: 'ts' | 'tsx'): { line: number; code: string }[] {
  const found: { line: number; code: string }[] = []
  const report = (node: Node) =>
    found.push({
      line: code.slice(0, node.start).split('\n').length,
      code: code.slice(node.start, node.end).replace(/\s+/g, ' '),
    })

  const visit = (node: Node) => {
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      // Judge the chain as one: with a piece of text anywhere in it, it is
      // joining text, not adding.
      const operands = plusOperands(node)
      if (!operands.some(isText) && operands.some(moneyName)) report(node)
      operands.forEach(visit)
      return
    }
    const computes =
      (node.type === 'BinaryExpression' && ARITHMETIC.has(String(node.operator))) ||
      (node.type === 'AssignmentExpression' && ASSIGNING.has(String(node.operator)) && !isText(node.right as Node)) ||
      isArithmeticCall(node)
    if (computes && moneyName(node)) report(node)
    childrenOf(node).forEach(visit)
  }

  visit(parseAst(code, { lang }) as unknown as Node)
  return found
}

const sources = Object.entries(
  import.meta.glob(['/src/**/*.{ts,tsx}', '!/src/**/*.test.{ts,tsx}', '!/src/**/fixture.ts'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>,
)

const found = sources.flatMap(([file, code]) =>
  moneyMath(code, file.endsWith('x') ? 'tsx' : 'ts').map((hit) => ({ file, ...hit })),
)

describe('src/ computes no money (rule D3)', () => {
  it('the scan sees the app', () => {
    expect(sources.length).toBeGreaterThan(100)
  })

  it('no money arithmetic outside the listed exceptions', () => {
    const unlisted = found
      .filter((hit) => !ALLOWED.some((a) => a.file === hit.file && a.code === hit.code))
      .map((hit) => `${hit.file}:${hit.line}  ${hit.code}`)
    expect(unlisted, 'money must be computed by the database (rule D3); see the top of this file').toEqual([])
  })

  it('every listed exception is still in the code, exactly once', () => {
    for (const a of ALLOWED) {
      expect(found.filter((hit) => hit.file === a.file && hit.code === a.code), `${a.file}: ${a.code}`).toHaveLength(1)
    }
  })
})

describe('the rule itself', () => {
  const hits = (code: string) => moneyMath(code, 'ts').length

  it.each([
    'const t = line.price * quantity',
    'const t = subtotal + delivery',
    'const change = received - billTotal',
    'let total = 0; total += line.lineTotal',
    'const t = lines.reduce((n, l) => n + l.line_total, 0)',
    'const t = Math.round(amount)',
    'const t = dueBaht.toFixed(2)',
    'const t = a.unitPrice % 5',
  ])('catches: %s', (code) => {
    expect(hits(code)).toBeGreaterThan(0)
  })

  it.each([
    'const n = quantity + 1',
    'const n = cart.reduce((n, l) => n + l.quantity, 0)',
    "const s = total + ' บาท'",
    "const s = tlv('00') + tlv('54', `${amountBaht}.00`) + tlv('58') + '6304'",
    'const s = `${price} บาท`',
    'const same = shownTotal !== orderTotal',
    'const t = Math.max(0, seconds)',
    'const later = changedAt + 1',
  ])('lets through: %s', (code) => {
    expect(hits(code)).toBe(0)
  })
})
