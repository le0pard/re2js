import { expect, describe, it } from 'vitest'
import { RE2 } from '../RE2.js'
import { Parser } from '../Parser.js'
import { RE2Flags } from '../RE2Flags.js'
import { RE2JS, RE2Set } from '../index.js'
import { RE2JSCompileException, RE2JSSyntaxException } from '../exceptions.js'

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
    // groups nest at most 250 deep (Parser.MAX_GROUP_DEPTH), whatever kind they are
    [`${'('.repeat(250)}a${')'.repeat(250)}`, null],
    [`${'('.repeat(251)}a${')'.repeat(251)}`, 'expression nests too deeply'],
    [`${'(?:'.repeat(250)}a${')'.repeat(250)}`, null],
    [`${'(?:'.repeat(251)}a${')'.repeat(251)}`, 'expression nests too deeply'],
    [`${'(?i:'.repeat(251)}a${')'.repeat(251)}`, 'expression nests too deeply'],
    [`${'('.repeat(250)}(?P<n>a)${')'.repeat(250)}`, 'expression nests too deeply'],
    // ... but any number of them may follow one another
    [`${'('.repeat(250)}a${')'.repeat(250)}`.repeat(20), null],
    // the height of the tree is limited as well: four levels per group here, 1000 in all,
    // and one more for the concatenation with x
    [`${'(a|b'.repeat(250)}c${')*'.repeat(250)}`, null],
    [`x${'(a|b'.repeat(250)}c${')*'.repeat(250)}`, 'expression nests too deeply'],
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

// The compiler counts the instructions it emits and stops at the budget (RE2: max_ninst_).
// The parser's limit is an estimate made while parsing, and the parser does not measure at all
// while it judges a regexp small; the compiler's count is what the program really takes.
describe('compiler instruction budget', () => {
  // Runs fn with the program size limit lowered to max
  const withMaxSize = (max, fn) => {
    const saved = Parser.MAX_SIZE
    Parser.MAX_SIZE = max
    try {
      fn()
    } finally {
      Parser.MAX_SIZE = saved
    }
  }
  const compileError = (pattern, flags = RE2Flags.PERL) => {
    try {
      RE2.compileImpl(pattern, flags, false)
    } catch (e) {
      return e
    }
    return null
  }

  it('compiles every regexp that is within the parser limit', () => {
    // MAX_SIZE is for the instructions of the regexp; the fail and the match instruction that
    // every program has come on top (Compiler.FIXED_INSTS).
    withMaxSize(50, () => {
      expect(RE2.compile('a'.repeat(49)).prog.numInst()).toBe(51)
      expect(RE2.compile('a'.repeat(50)).prog.numInst()).toBe(52)
      expect(compileError('a'.repeat(51))).toBeInstanceOf(RE2JSSyntaxException)
    })
  })

  it('compiles a regexp that is exactly at the real parser limit', () => {
    // 1398 * 1000 + 101 = 1,398,101 instructions by the estimate, which is exact here
    const pattern = (last) => `${'a{1000}'.repeat(1398)}a{${last}}`
    expect(RE2.compile(pattern(101)).prog.numInst()).toBe(Parser.MAX_SIZE + 2)
    expect(compileError(pattern(102))).toBeInstanceOf(RE2JSSyntaxException)
  })

  it('stops a program that the parser did not measure', () => {
    withMaxSize(1000, () => {
      // (a*) is three regexps and four instructions. The parser starts to measure at 1000
      // regexps; 251 groups stay below that.
      expect(() => Parser.parse('(a*)'.repeat(251), RE2Flags.PERL)).not.toThrow()
      // 1000 instructions of the regexp, and the two fixed ones
      expect(RE2.compile('(a*)'.repeat(250)).prog.numInst()).toBe(1002)
      const error = compileError('(a*)'.repeat(251))
      expect(error).toBeInstanceOf(RE2JSCompileException)
      expect(error.message).toEqual(
        'expression too large: the program needs more than 1000 instructions'
      )
      expect(compileError('(a*)'.repeat(300))).toBeInstanceOf(RE2JSCompileException)
    })
  })

  it('stops such a program at the real limit', () => {
    // 1385 regexps, so the parser does not measure; ((a*)*)* is counted as 11 instructions
    // by the size estimate and repeated 230,000 times: about 1.8 times MAX_SIZE
    const pattern = `b(?:${'((a*)*)*'.repeat(230)}){0,1000}`
    expect(() => Parser.parse(pattern, RE2Flags.PERL)).not.toThrow()
    const error = compileError(pattern)
    expect(error).toBeInstanceOf(RE2JSCompileException)
    expect(error.message).toContain(Parser.ERR_LARGE)
    expect(() => RE2JS.compile(pattern)).toThrow(RE2JSCompileException)
  })

  it('applies to the combined program of a set', () => {
    withMaxSize(1000, () => {
      const fits = new RE2Set()
      for (let i = 0; i < 3; i++) fits.add('x{300}')
      fits.compile()
      expect(fits.match('x'.repeat(300))).toEqual([0, 1, 2])

      const tooLarge = new RE2Set()
      for (let i = 0; i < 4; i++) tooLarge.add('x{300}')
      expect(() => tooLarge.compile()).toThrow(RE2JSCompileException)
      expect(() => tooLarge.compile()).toThrow(Parser.ERR_LARGE)
    })
  })

  it('never emits more than the parser estimates, plus the two instructions every program has', () => {
    // A fixed seed: the test is the same on every run and machine
    let seed = 20261221
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0
      let t = seed
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const pick = (list) => list[Math.floor(random() * list.length)]
    const atoms = ['a', 'ab', '.', '[ab]', '\\d', '\\pL', '(?i:abc)', 'a*', 'a+', 'a?', 'a{2,5}']
    atoms.push('a{0,3}', 'a{3,}', 'a{0}', '^', '$', '\\b', '(a)', '(ab)*', '(?:)', '(?:a|b)')
    atoms.push('(?<=a)', '(?<!ab)', '(?<=a|bc)', '(?:a*)*', '(a|b)+', '(?:a?){3}', '[^a]')
    const sequence = (depth) => {
      let s = ''
      for (let n = Math.floor(random() * 6); n > 0; n--) {
        s +=
          depth > 0 && random() < 0.2
            ? `${pick(['(?:', '(', '(?<='])}${alternation(depth - 1)})${pick(['', '*', '?', '{2}'])}`
            : pick(atoms)
      }
      return s
    }
    const alternation = (depth) => {
      const parts = []
      for (let n = 1 + Math.floor(random() * 4); n > 0; n--) parts.push(sequence(depth))
      return parts.join('|')
    }

    const flags = RE2Flags.PERL | RE2Flags.LOOKBEHIND
    let compiled = 0
    for (let i = 0; i < 3000; i++) {
      const pattern = alternation(3)
      let re
      try {
        re = Parser.parse(pattern, flags)
      } catch (e) {
        // an invalid pattern, for example a capture inside a lookbehind
        expect(e).toBeInstanceOf(RE2JSSyntaxException)
        continue
      }
      const estimate = new Parser('', flags).calcSize(re)
      const emitted = RE2.compileImpl(pattern, flags, false).prog.numInst()
      compiled++
      expect(emitted, pattern).toBeLessThanOrEqual(estimate + 2)
    }
    expect(compiled).toBeGreaterThan(1500)
  })

  it('estimates a lookbehind at what the compiler emits for it', () => {
    const flags = RE2Flags.PERL | RE2Flags.LOOKBEHIND
    // (?<=a) is five instructions: LB_WRITE, the non-greedy .* (two), a and LB_CHECK
    expect(RE2.compileImpl('(?<=a)', flags, false).prog.numInst()).toBe(5 + 2)
    expect(new Parser('', flags).calcSize(Parser.parse('(?<=a)', flags))).toBe(5)
    // 2000 + n * 1000 * 5 instructions against a limit of 1,398,101
    const pattern = (n) => `y{1000}y{1000}${'(?:(?<=a)){1000}'.repeat(n)}`
    expect(() => Parser.parse(pattern(279), flags)).not.toThrow()
    expect(() => Parser.parse(pattern(280), flags)).toThrow(Parser.ERR_LARGE)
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
