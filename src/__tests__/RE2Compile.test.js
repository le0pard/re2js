import { expect, describe, it } from 'vitest'
import { RE2 } from '../RE2.js'
import { Parser } from '../Parser.js'
import { RE2Flags } from '../RE2Flags.js'

describe('.compile', () => {
  const cases = [
    ['', null],
    ['.', null],
    ['^.$', null],
    ['a', null],
    ['a*', null],
    ['a+', null],
    ['a?', null],
    ['a|b', null],
    ['a*|b*', null],
    ['(a*|b)(c*|d)', null],
    ['[a-z]', null],
    ['[a-abc-c\\-\\]\\[]', null],
    ['[a-z]+', null],
    ['[abc]', null],
    ['[^1234]', null],
    ['[^\n]', null],
    ['..|.#|..', null],
    ['\\!\\\\', null],
    ['abc]', null], // Matches the closing bracket literall].
    ['a??', null],
    ['*', 'missing argument to repetition operator: `*`'],
    ['+', 'missing argument to repetition operator: `+`'],
    ['?', 'missing argument to repetition operator: `?`'],
    ['(abc', 'missing closing ): `(abc`'],
    ['abc)', 'unexpected ): `abc)`'],
    ['x[a-z', 'missing closing ]: `[a-z`'],
    ['[z-a]', 'invalid character class range: `z-a`'],
    ['abc\\', 'trailing backslash at end of expression'],
    ['a**', 'invalid nested repetition operator: `**`'],
    ['a*+', 'invalid nested repetition operator: `*+`'],
    ['\\x', 'invalid escape sequence: `\\x`'],
    ['\\p', 'invalid character class range: `\\p`'],
    ['\\p{', 'invalid character class range: `\\p{`'],
    ['((g{2,32}|q){1,32})', 'invalid repeat count: `{1,32}`'],
    ['((g{2,20}|q){1,20}){0,40}', 'invalid repeat count: `{0,40}`'],
    [`${[...new Array(1000)].map(() => '(xx?){1000}').join('')}`, 'expression too large'],
    [`${'('.repeat(1000)}a${')'.repeat(1000)}`, 'expression nests too deeply'],
    [`${'(?:'.repeat(999)}a${'|b)*'.repeat(999)}`, 'expression nests too deeply'],
    [`${'('.repeat(999)}a${')'.repeat(999)}`, null],
    // GHSA-frmr-2xh4-93x3: factoring a common prefix nests once per level, here once per dot
    [`${'.'.repeat(999)}x|${'.'.repeat(999)}y`, null],
    [`${'.'.repeat(1000)}x|${'.'.repeat(1000)}y`, 'expression nests too deeply'],
    [`${'.'.repeat(20000)}x|${'.'.repeat(20000)}y`, 'expression nests too deeply'],
    [
      Array.from({ length: 1100 }, (_, i) => `${'a'.repeat(i + 1)}b`).join('|'),
      'expression nests too deeply'
    ],
    ['(?<=a)b', 'invalid named capture: `(?<=a)b`'],
    ['(?<!a)b', 'invalid named capture: `(?<!a)b`']
  ]

  it.each(cases)('input %p compile raise error %p', (input, expected) => {
    const compile = () => {
      try {
        RE2.compile(input)
        expect(null).toEqual(expected)
      } catch (e) {
        expect(e.message).toEqual(`error parsing regexp: ${expected}`)
      }
    }

    compile()
  })
})

describe('.compile (Linear-Time Lookbehinds Enabled)', () => {
  const cases = [
    // Valid lookbehinds
    ['(?<=a)b', null],
    ['(?<!a)b', null],
    ['(?<=a)(?<!b)c', null],
    ['(?<=)a', null], // Empty lookbehind
    ['(?<=(?<=a)b)c', null], // Nested lookbehinds
    ['(?<=a+)', null], // Quantifiers inside lookbehinds

    // Malformed lookbehinds
    ['(?<=a', 'missing closing ): `(?<=a`'],
    ['(?<!a', 'missing closing ): `(?<!a`'],
    ['a(?<=b', 'missing closing ): `a(?<=b`'],

    // Attempting to quantify a lookbehind directly is actually valid in RE2.
    // It safely treats it like a zero-width assertion (e.g. ^+) and prevents
    // infinite loops by dropping redundant execution threads at the same string index!
    ['(?<=a)+', null],
    ['(?<!a)*', null]
  ]

  it.each(cases)('input %p compile raise error %p', (input, expected) => {
    const compile = () => {
      try {
        // Compile directly using internal flags to force lookbehinds ON
        RE2.compileImpl(input, RE2Flags.PERL | RE2Flags.LOOKBEHIND, false)
        expect(null).toEqual(expected)
      } catch (e) {
        expect(e.message).toEqual(`error parsing regexp: ${expected}`)
      }
    }

    compile()
  })
})

describe('factored alternations at the nesting limit', () => {
  it('compiles and matches a pattern that factors into 999 nested concatenations', () => {
    const re = RE2.compile(`${'.'.repeat(999)}x|${'.'.repeat(999)}y`)
    expect(re.match(`${'a'.repeat(999)}x`)).toBe(true)
    expect(re.match(`${'a'.repeat(999)}y`)).toBe(true)
    expect(re.match(`${'a'.repeat(999)}z`)).toBe(false)
    expect(re.match(`${'a'.repeat(998)}x`)).toBe(false)
  })

  it('compiles and matches alternatives that share ever longer literal prefixes', () => {
    const re = RE2.compile(
      `^(?:${Array.from({ length: 400 }, (_, i) => `${'a'.repeat(i + 1)}b`).join('|')})$`
    )
    expect(re.match('ab')).toBe(true)
    expect(re.match(`${'a'.repeat(400)}b`)).toBe(true)
    expect(re.match(`${'a'.repeat(401)}b`)).toBe(false)
    expect(re.match('b')).toBe(false)
  })
})

describe('program size budget', () => {
  it('allows about 1.4 million instructions, following Go maxSize with the JS instruction size', () => {
    expect(Parser.MAX_SIZE).toBe(Math.floor((128 << 20) / 96))
    expect(() => Parser.parse('x{1000}'.repeat(1398), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse('x{1000}'.repeat(1399), RE2Flags.PERL)).toThrow(
      'expression too large'
    )
  })
})
