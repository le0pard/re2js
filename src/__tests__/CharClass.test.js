import { expect, describe, it } from 'vitest'
import { RE2Flags } from '../RE2Flags.js'
import { PERL_GROUPS } from '../CharGroup.js'
import { CharClass } from '../CharClass.js'
import { Unicode } from '../Unicode.js'
import { UnicodeRangeTable } from '../UnicodeRangeTable.js'
import { Utils } from '../Utils.js'
import { codePoint } from '../__utils__/chars.js'
import { RE2JS } from '../index.js'
import { Parser } from '../Parser.js'
import { dumpRegexp } from '../__utils__/parser.js'

describe('.cleanClass', () => {
  const cases = [
    [[], []],
    [
      [10, 20, 10, 20, 10, 20],
      [10, 20]
    ],
    [
      [10, 20],
      [10, 20]
    ],
    [
      [10, 20, 20, 30],
      [10, 30]
    ],
    [
      [10, 20, 30, 40, 20, 30],
      [10, 40]
    ],
    [
      [0, 50, 20, 30],
      [0, 50]
    ],
    [
      [10, 11, 13, 14, 16, 17, 19, 20, 22, 23],
      [10, 11, 13, 14, 16, 17, 19, 20, 22, 23]
    ],
    [
      [13, 14, 10, 11, 22, 23, 19, 20, 16, 17],
      [10, 11, 13, 14, 16, 17, 19, 20, 22, 23]
    ],
    [
      [13, 14, 10, 11, 22, 23, 19, 20, 16, 17],
      [10, 11, 13, 14, 16, 17, 19, 20, 22, 23]
    ],
    [
      [13, 14, 10, 11, 22, 23, 19, 20, 16, 17, 5, 25],
      [5, 25]
    ],
    [
      [13, 14, 10, 11, 22, 23, 19, 20, 16, 17, 12, 21],
      [10, 23]
    ],
    [
      [0, Unicode.MAX_RUNE],
      [0, Unicode.MAX_RUNE]
    ],
    [
      [0, 50],
      [0, 50]
    ],
    [
      [50, Unicode.MAX_RUNE],
      [50, Unicode.MAX_RUNE]
    ]
  ]

  it.each(cases)('input %p, returns %p', (input, expected) => {
    expect(new CharClass(input).cleanClass().toArray()).toEqual(new Int32Array(expected))
  })
})

describe('.appendLiteral', () => {
  const cases = [
    [[], 'a', 0, ['a', 'a']],
    [['a', 'f'], 'a', 0, ['a', 'f']],
    [['b', 'f'], 'a', 0, ['a', 'f']],
    [['a', 'f'], 'g', 0, ['a', 'g']],
    [['a', 'f'], 'A', 0, ['a', 'f', 'A', 'A']],
    [[], 'a', RE2Flags.FOLD_CASE, ['a', 'a', 'A', 'A']],
    [['a', 'f'], 'a', RE2Flags.FOLD_CASE, ['a', 'f', 'A', 'A']],
    [['b', 'f'], 'a', RE2Flags.FOLD_CASE, ['a', 'f', 'A', 'A']],
    [['a', 'f'], 'g', RE2Flags.FOLD_CASE, ['a', 'g', 'G', 'G']],
    [['a', 'f'], 'A', RE2Flags.FOLD_CASE, ['a', 'f', 'A', 'A']],
    // ' ' is beneath the MIN-MAX_FOLD range.
    [['a', 'f'], ' ', 0, ['a', 'f', ' ', ' ']],
    [['a', 'f'], ' ', RE2Flags.FOLD_CASE, ['a', 'f', ' ', ' ']]
  ]

  it.each(cases)(
    'input %p, literal %p, flags %p, returns %p',
    (input, literal, flags, expected) => {
      expect(
        new CharClass(input.map(codePoint)).appendLiteral(codePoint(literal), flags).toArray()
      ).toEqual(new Int32Array(expected.map(codePoint)))
    }
  )
})

describe('.appendFoldedRange', () => {
  const cases = [
    // Range is full: folding can't add more.
    [10, Unicode.MAX_FOLD + 20, [10, Unicode.MAX_FOLD + 20]],
    // Range is outside folding possibilities.
    [codePoint(' '), codePoint('&'), [' ', '&'].map(codePoint)],
    // [lo, MIN_FOLD - 1] needs no folding.  Only [...abc] suffix is folded.
    [codePoint(' '), codePoint('C'), [' ', 'C', 'a', 'c'].map(codePoint)],
    // [MAX_FOLD...] needs no folding
    [
      0x1e853,
      0x1e9e4,
      [
        0x1e944,
        0x1e9e4,
        0x1e853,
        0x1e920, // Adlam Capital Letter
        0x1e920,
        0x1e943 // Adlam Small Letter
      ]
    ]
  ]

  // The expected ranges are those of Go's tests, in the order in which Go's rune-by-rune loop
  // appends them. That order is not kept (see the next suite) and no caller depends on it: a
  // class is cleaned before it is used. So the ranges are compared once both are cleaned.
  it.each(cases)('lo %p, hi %p, returns %p', (lo, hi, expected) => {
    expect(new CharClass([]).appendFoldedRange(lo, hi).cleanClass().toArray()).toEqual(
      new CharClass(expected).cleanClass().toArray()
    )
  })
})

// GHSA-9f37-r769-8qmh. Go and re2j fold a range by appending every rune of it, one by one; a
// class such as (?i)[B-\x{1e942}] then costs 125,000 steps for six characters of pattern, and
// a few KB of them took seconds to parse. appendFoldedRange now appends the range once and
// then only the folds of the runes in it that have any.
describe('.appendFoldedRange does not walk the range', () => {
  // Go's loop (regexp/syntax appendFoldedRange), kept here as the reference
  const bruteForce = (lo, hi) => {
    const cc = new CharClass([])
    if (lo <= Unicode.MIN_FOLD && hi >= Unicode.MAX_FOLD) return cc.appendRange(lo, hi)
    if (hi < Unicode.MIN_FOLD || lo > Unicode.MAX_FOLD) return cc.appendRange(lo, hi)
    if (lo < Unicode.MIN_FOLD) {
      cc.appendRange(lo, Unicode.MIN_FOLD - 1)
      lo = Unicode.MIN_FOLD
    }
    if (hi > Unicode.MAX_FOLD) {
      cc.appendRange(Unicode.MAX_FOLD + 1, hi)
      hi = Unicode.MAX_FOLD
    }
    for (let c = lo; c <= hi; c++) {
      cc.appendRange(c, c)
      for (let f = Unicode.simpleFold(c); f !== c; f = Unicode.simpleFold(f)) {
        cc.appendRange(f, f)
      }
    }
    return cc
  }
  const cleaned = (cc) => Array.from(cc.cleanClass().toArray())
  const folded = (lo, hi) => new CharClass([]).appendFoldedRange(lo, hi)

  // The number of appendRange calls that fn makes
  const appendRangeCalls = (fn) => {
    const original = CharClass.prototype.appendRange
    let calls = 0
    CharClass.prototype.appendRange = function (lo, hi) {
      calls++
      return original.call(this, lo, hi)
    }
    try {
      fn()
    } finally {
      CharClass.prototype.appendRange = original
    }
    return calls
  }

  it('appends for a single rune exactly what the loop appends, in the same order', () => {
    // what appendLiteral relies on; every rune up to past the last one that folds
    let different = 0
    for (let r = 0; r <= Unicode.MAX_FOLD + 0x20; r++) {
      const want = bruteForce(r, r).toArray()
      const have = folded(r, r).toArray()
      if (want.length !== have.length || want.some((v, i) => v !== have[i])) different++
    }
    expect(different).toBe(0)
  })

  it('gives the same class as the loop at the edges of the folding interval', () => {
    const points = [0, 0x40, 0x41, 0x42, 0x4b, 0x5a, 0x5b, 0x60, 0x61, 0x6b, 0x7a, 0x7b, 0x7f]
    points.push(0x80, 0xb5, 0x17f, 0x1c4, 0x1c5, 0x1c6, 0x390, 0x3a9, 0x3c9, 0x212a, 0x212b)
    points.push(0xa7ff, 0xffff, 0x10400, 0x1e900, 0x1e921, 0x1e922, 0x1e942, 0x1e943, 0x1e944)
    points.push(0x1e9e4, Unicode.MAX_RUNE)
    // The loop for lo-hi goes on from where the loop for lo and the hi before it stopped, so
    // one walk over the folding interval serves every hi (the points are in ascending order)
    for (const lo of points) {
      const walk = new CharClass([])
      let next = Math.max(lo, Unicode.MIN_FOLD)
      for (const hi of points) {
        if (lo > hi) continue
        for (; next <= Math.min(hi, Unicode.MAX_FOLD); next++) {
          walk.appendRange(next, next)
          for (let f = Unicode.simpleFold(next); f !== next; f = Unicode.simpleFold(f)) {
            walk.appendRange(f, f)
          }
        }
        // the parts of lo-hi outside the folding interval are appended as they are
        const want = new CharClass(cleaned(walk))
        if (lo < Unicode.MIN_FOLD) want.appendRange(lo, Math.min(hi, Unicode.MIN_FOLD - 1))
        if (hi > Unicode.MAX_FOLD) want.appendRange(Math.max(lo, Unicode.MAX_FOLD + 1), hi)
        expect(cleaned(folded(lo, hi)), `${lo.toString(16)}-${hi.toString(16)}`).toEqual(
          cleaned(want)
        )
      }
    }
  })

  it('gives the same class as the loop for random ranges', () => {
    // A fixed seed: the test is the same on every run and machine
    let seed = 20261223
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0
      let t = seed
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    // [number of ranges, largest width]: the loop is slow on wide ranges, so few of those
    for (const [count, width] of [
      [3000, 40],
      [400, 3000],
      [40, 0x1f000]
    ]) {
      for (let i = 0; i < count; i++) {
        const lo = Math.floor(random() * 0x1f000)
        const hi = Math.min(lo + Math.floor(random() * width), Unicode.MAX_RUNE)
        expect(cleaned(folded(lo, hi)), `${lo.toString(16)}-${hi.toString(16)}`).toEqual(
          cleaned(bruteForce(lo, hi))
        )
      }
    }
  })

  it('costs the runes of the range that have a fold, not its width', () => {
    const { runes, partners } = Unicode.foldOrbits()
    // 125,000 runes wide, all but A and U+1E943 of the folding interval
    const wide = appendRangeCalls(() => folded(0x42, 0x1e942))
    expect(wide).toBeLessThanOrEqual(1 + partners.length)
    // almost every fold lies inside the range; only A and U+1E943 are appended
    expect(wide).toBe(3)

    // no rune of these ranges folds: one call each, whatever the width
    expect(appendRangeCalls(() => folded(0x3400, 0x9fff))).toBe(1)
    expect(appendRangeCalls(() => folded(0x20000, 0x2ffff))).toBe(1)

    // the capitals only: every fold lies outside the range
    expect(appendRangeCalls(() => folded(0x41, 0x5a))).toBe(1 + 26 + 2) // a-z, Kelvin, long s
    expect(runes.length).toBeLessThan(4000)
  })

  it('parses the reported patterns in a number of steps that follows their length', () => {
    const hi = String.fromCodePoint(0x1e942)
    const one = appendRangeCalls(() => RE2JS.compile(`(?i)[B-${hi}]`))
    const many = appendRangeCalls(() => RE2JS.compile(`(?i)[${`B-${hi}`.repeat(2500)}]`))
    // the loop made 125,000 calls per range
    expect(one).toBeLessThan(50)
    expect(many).toBeLessThanOrEqual(2500 * one)

    const separate = appendRangeCalls(() => RE2JS.compile(`(?i)${`[B-${hi}]`.repeat(2500)}`))
    expect(separate).toBeLessThanOrEqual(2500 * one)
  })

  it('still builds the class the reported patterns mean', () => {
    const hi = String.fromCodePoint(0x1e942)
    for (const pattern of [`(?i)[B-${hi}]`, `(?i)[${`B-${hi}`.repeat(300)}]`]) {
      const re = RE2JS.compile(pattern)
      // A and U+1E943 are the folds of a and U+1E921, so the class is the whole interval
      expect(re.programSize()).toBe(3)
      for (const text of ['A', 'a', 'B', 'z', 'é', 'K', hi, String.fromCodePoint(0x1e943)]) {
        expect(re.matches(text), text).toBe(true)
      }
      for (const text of ['@', '0', ' ', String.fromCodePoint(0x1e944), '']) {
        expect(re.matches(text), text).toBe(false)
      }
    }
    // a negated class and the flag instead of (?i)
    expect(RE2JS.compile(`(?i)[^B-${hi}]`).matches('a')).toBe(false)
    expect(RE2JS.compile(`(?i)[^B-${hi}]`).matches('@')).toBe(true)
    expect(RE2JS.compile(`[b-${hi}]`, RE2JS.CASE_INSENSITIVE).matches('B')).toBe(true)
    expect(RE2JS.compile(`[b-${hi}]`).matches('B')).toBe(false)
  })
})

describe('.appendClass', () => {
  const cases = [
    [[], ['a', 'z'].map(codePoint), ['a', 'z'].map(codePoint)],
    [['a', 'f'].map(codePoint), ['c', 't'].map(codePoint), ['a', 't'].map(codePoint)],
    [['c', 't'].map(codePoint), ['a', 'f'].map(codePoint), ['a', 't'].map(codePoint)]
  ]

  it.each(cases)('input %p, append %p, returns %p', (input, append, expected) => {
    expect(new CharClass(input).appendClass(append).toArray()).toEqual(new Int32Array(expected))
  })
})

describe('.appendNegatedClass', () => {
  it('return expected runes', () => {
    expect(
      new CharClass(['d', 'e'].map(codePoint))
        .appendNegatedClass(['b', 'f'].map(codePoint))
        .toArray()
    ).toEqual(
      new Int32Array([
        codePoint('d'),
        codePoint('e'),
        0,
        codePoint('a'),
        codePoint('g'),
        Unicode.MAX_RUNE
      ])
    )
  })
})

describe('.appendFoldedClass', () => {
  // 0x17F is an old English long s (looks like an f) and folds to s.
  const s = String.fromCharCode(0x17f)
  // 0x212A is the Kelvin symbol and folds to k.
  const k = String.fromCharCode(0x212a)
  const cases = [
    [[], ['a', 'z'].map(codePoint), Utils.stringToRunes(`akAK${k}${k}lsLS${s}${s}tzTZ`)],
    [
      ['a', 'f'].map(codePoint),
      ['c', 't'].map(codePoint),
      Utils.stringToRunes(`akCK${k}${k}lsLS${s}${s}ttTT`)
    ],
    [
      ['c', 't'].map(codePoint),
      ['a', 'f'].map(codePoint),
      ['c', 't', 'a', 'f', 'A', 'F'].map(codePoint)
    ]
  ]

  // As above: Go's expected ranges, compared once both sides are cleaned
  it.each(cases)('input %p, append %p, returns %p', (input, append, expected) => {
    expect(new CharClass(input).appendFoldedClass(append).cleanClass().toArray()).toEqual(
      new CharClass(Array.from(expected)).cleanClass().toArray()
    )
  })
})

describe('.negateClass', () => {
  const cases = [
    [[], [codePoint('\0'), Unicode.MAX_RUNE]],
    [
      ['A', 'Z'].map(codePoint),
      [codePoint('\0'), codePoint('@'), codePoint('['), Unicode.MAX_RUNE]
    ],
    [
      ['A', 'Z', 'a', 'z'].map(codePoint),
      [
        codePoint('\0'),
        codePoint('@'),
        codePoint('['),
        codePoint('`'),
        codePoint('{'),
        Unicode.MAX_RUNE
      ]
    ]
  ]

  it.each(cases)('input %p, returns %p', (input, expected) => {
    expect(new CharClass(input).negateClass().toArray()).toEqual(new Int32Array(expected))
  })
})

describe('.appendTable', () => {
  const cases = [
    [
      [],
      new UnicodeRangeTable(
        new Uint32Array([codePoint('a'), codePoint('z'), 1, codePoint('A'), codePoint('M'), 4])
      ),
      ['a', 'z', 'A', 'A', 'E', 'E', 'I', 'I', 'M', 'M'].map(codePoint)
    ],
    [
      [],
      new UnicodeRangeTable(new Uint32Array([codePoint('Ā'), codePoint('Į'), 2])),
      Utils.stringToRunes('ĀĀĂĂĄĄĆĆĈĈĊĊČČĎĎĐĐĒĒĔĔĖĖĘĘĚĚĜĜĞĞĠĠĢĢĤĤĦĦĨĨĪĪĬĬĮĮ')
    ],
    [
      [],
      new UnicodeRangeTable(new Uint32Array([codePoint('Ā') + 1, codePoint('Į') + 1, 2])),
      Utils.stringToRunes('āāăăąąććĉĉċċččďďđđēēĕĕėėęęěěĝĝğğġġģģĥĥħħĩĩīīĭĭįį')
    ]
  ]

  it.each(cases)('input %p, table %p, returns %p', (input, table, expected) => {
    expect(new CharClass(input).appendTable(table).toArray()).toEqual(new Int32Array(expected))
  })
})

describe('.appendNegatedTable', () => {
  it('return expected runes', () => {
    expect(
      new CharClass([])
        .appendNegatedTable(
          new UnicodeRangeTable(new Uint32Array([codePoint('b'), codePoint('f'), 1]))
        )
        .toArray()
    ).toEqual(new Int32Array([0, codePoint('a'), codePoint('g'), Unicode.MAX_RUNE]))
  })
})

describe('.appendGroup', () => {
  const cases = [
    [[], PERL_GROUPS.get('\\d'), ['0', '9'].map(codePoint)],
    [[], PERL_GROUPS.get('\\D'), [0, codePoint('/'), codePoint(':'), Unicode.MAX_RUNE]]
  ]

  it.each(cases)('input %p, group %p, returns %p', (input, group, expected) => {
    expect(new CharClass(input).appendGroup(group, false).toArray()).toEqual(
      new Int32Array(expected)
    )
  })
})

describe('.toString', () => {
  it('return correct string', () => {
    expect(new CharClass([10, 10, 12, 20]).toString()).toEqual('[0xa 0xc-0x14]')
    expect(new CharClass([10, 20, 30, 40]).toString()).toEqual('[0xa-0x14 0x1e-0x28]')
  })
})

describe('CharClass.sortRanges and cleanClass on large or adversarial input', () => {
  it('sorts by lo ascending and hi descending before merging', () => {
    const cc = new CharClass([5, 9, 5, 20, 1, 3, 30, 30, 21, 25])
    expect(Array.from(cc.cleanClass().toArray())).toEqual([1, 3, 5, 25, 30, 30])
  })

  it('cleans a large class given in reverse order', () => {
    const r = []
    for (let i = 20000; i >= 0; i--) {
      r.push(2 * i, 2 * i)
    }
    const out = new CharClass(r).cleanClass().toArray()
    expect(out.length).toBe(2 * 20001)
    expect(out[0]).toBe(0)
    expect(out[1]).toBe(0)
    expect(out[out.length - 2]).toBe(40000)
  })

  it('cleans a large class given in pseudo-random order with duplicates and overlaps', () => {
    let seed = 7
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff)
    const r = []
    for (let i = 0; i < 30000; i++) {
      const lo = next() % 100000
      r.push(lo, lo + (next() % 3))
    }
    const out = new CharClass(r).cleanClass().toArray()
    // Result is sorted, non-overlapping and non-abutting
    for (let i = 2; i < out.length; i += 2) {
      expect(out[i]).toBeGreaterThan(out[i - 1] + 1)
    }
    // and covers exactly the input runes
    const covered = new Set()
    for (let i = 0; i < r.length; i += 2) {
      for (let c = r[i]; c <= r[i + 1]; c++) {
        covered.add(c)
      }
    }
    let total = 0
    for (let i = 0; i < out.length; i += 2) {
      total += out[i + 1] - out[i] + 1
    }
    expect(total).toBe(covered.size)
  })

  it('compiles a 30,000-rune character class written in adversarial order', () => {
    // Every rune distinct and non-adjacent, so nothing coalesces while appending.
    let s = ''
    for (let i = 30000; i > 0; i--) {
      s += String.fromCodePoint(0x4e00 + 2 * ((i * 7919) % 30000))
    }
    const re = RE2JS.compile(`[${s}]`)
    expect(re.test(String.fromCodePoint(0x4e00))).toBe(true)
    expect(re.test(String.fromCodePoint(0x4e01))).toBe(false)
  })

  it('toGrowableArray() returns the backing array without copying and keeps it appendable', () => {
    const backing = [1, 2]
    const cc = new CharClass(backing)
    cc.appendRange(5, 6)
    const grown = cc.toGrowableArray()
    expect(grown).toBe(backing)
    expect(grown).toEqual([1, 2, 5, 6])
    expect(Array.from(new CharClass(grown).appendRange(9, 9).toArray())).toEqual([1, 2, 5, 6, 9, 9])
  })
})

// A class is built as a list that is sorted and merged by cleanClass(). Cleaned only once, at
// the end, the list of [\pL\pL\pL...] held every range of \pL once per mention: 2.9 GB for a
// pattern of 180 KB, and an "Invalid array length" RangeError at twice that, for a class that
// compiles to a single instruction. The list is now cleaned whenever it has doubled.
describe('a class is cleaned while it grows', () => {
  const LETTERS = Parser.parse('\\pL', RE2Flags.PERL).runes // 684 ranges
  const MIN = CharClass.MIN_CLEAN_LENGTH

  // Runs fn and returns the longest a class list got, and how often a list was cleaned
  const watch = (fn) => {
    const { appendRange, cleanClass } = CharClass.prototype
    const seen = { longest: 0, cleaned: 0 }
    CharClass.prototype.appendRange = function (lo, hi) {
      appendRange.call(this, lo, hi)
      if (this.len > seen.longest) seen.longest = this.len
      return this
    }
    CharClass.prototype.cleanClass = function () {
      seen.cleaned++
      return cleanClass.call(this)
    }
    try {
      fn()
    } finally {
      Object.assign(CharClass.prototype, { appendRange, cleanClass })
    }
    return seen
  }

  it('starts at 4096 entries, more than a single item of a class appends', () => {
    expect(MIN).toBe(4096)
    expect(LETTERS).toHaveLength(1368)
    // a class of ordinary size is cleaned once, when it is complete
    const seen = watch(() => Parser.parse('(?i)[\\p{Lu}\\d_a-z-]', RE2Flags.PERL))
    expect(seen.longest).toBeLessThan(MIN)
  })

  it('holds at most twice the ranges of its set, however often they are appended', () => {
    const cc = new CharClass([])
    const seen = watch(() => {
      for (let i = 0; i < 3000; i++) cc.appendClass(LETTERS)
    })
    expect(seen.longest).toBeLessThanOrEqual(Math.max(MIN, 2 * LETTERS.length))
    expect(cc.cleanClass().toArray()).toEqual(LETTERS)
  })

  it('cleans a class of distinct ranges a logarithmic number of times', () => {
    // 200,000 ranges that never merge: the list doubles from 4096 to 400,000 entries
    for (const order of ['ascending', 'descending']) {
      const cc = new CharClass([])
      const seen = watch(() => {
        for (let i = 0; i < 200000; i++) {
          const c = 2 * (order === 'ascending' ? i : 199999 - i)
          cc.appendRange(c, c)
        }
      })
      expect(seen.cleaned, order).toBeLessThanOrEqual(8)
      expect(cc.cleanClass().toArray(), order).toHaveLength(400000)
    }
  })

  it('does not clean on every append when cleaning frees little', () => {
    // 1500 ranges that stay, then the first one again 50,000 times: each cleaning brings the
    // list back to 3000 entries, and the next one is due at 6000, not at the next append
    const cc = new CharClass([])
    for (let i = 0; i < 1500; i++) cc.appendRange(4 * i, 4 * i)
    const seen = watch(() => {
      for (let i = 0; i < 50000; i++) cc.appendRange(0, 0)
    })
    expect(seen.longest).toBeLessThanOrEqual(6000)
    expect(seen.cleaned).toBeLessThanOrEqual(50000 / 1000)
    expect(cc.cleanClass().toArray()).toHaveLength(3000)
  })

  it('goes on where it was over an array that toGrowableArray() handed out', () => {
    // what Parser.mergeCharClass does for every alternative: a new builder over the same array
    let runes = new CharClass([]).appendClass(LETTERS).toGrowableArray()
    let longest = 0
    for (let i = 0; i < 3000; i++) {
      runes = new CharClass(runes).appendClass(LETTERS).toGrowableArray()
      if (runes.length > longest) longest = runes.length
    }
    expect(longest).toBeLessThanOrEqual(Math.max(MIN, 2 * LETTERS.length))
    expect(new CharClass(runes).cleanClass().toArray()).toEqual(LETTERS)
  })

  it.each([
    ['[\\pL\\pL...]', '[\\pL]', (n) => `[${'\\pL'.repeat(n)}]`],
    ['(?i)[\\pL\\pL...]', '(?i)[\\pL]', (n) => `(?i)[${'\\pL'.repeat(n)}]`],
    ['[^\\pL\\pL...]', '[^\\pL]', (n) => `[^${'\\pL'.repeat(n)}]`],
    ['[\\PL\\PL...]', '[\\PL]', (n) => `[${'\\PL'.repeat(n)}]`],
    ['[\\pL\\pN\\pL\\pN...]', '[\\pL\\pN]', (n) => `[${'\\pL\\pN'.repeat(n / 2)}]`],
    ['\\pL|\\pL|...', '\\pL', (n) => Array.from({ length: n }, () => '\\pL').join('|')],
    // after the common x is factored out, the classes that are left are merged one by one
    [
      'x\\pL|x\\pN|x\\pL|x\\pN|...',
      'x[\\pL\\pN]',
      (n) => `${'x\\pL|x\\pN|'.repeat(n / 2 - 1)}x\\pL|x\\pN`
    ],
    ['(?i)\\p{Lu}|\\p{Lu}|...', '(?i)\\p{Lu}', (n) => `(?i)${'\\p{Lu}|'.repeat(n - 1)}\\p{Lu}`]
  ])('parses %s within a bounded list, into the class of %s', (_name, once, repeated) => {
    let re = null
    const seen = watch(() => {
      re = Parser.parse(repeated(3000), RE2Flags.PERL)
    })
    expect(seen.longest).toBeLessThanOrEqual(MIN)
    expect(dumpRegexp(re)).toEqual(dumpRegexp(Parser.parse(once, RE2Flags.PERL)))
  })

  it('compiles a class of 5,000 Unicode tables and matches with it', () => {
    const re = RE2JS.compile(`^[${'\\pL'.repeat(5000)}]+$`)
    expect(re.programSize()).toBe(RE2JS.compile('^[\\pL]+$').programSize())
    expect(re.matches('héllo')).toBe(true)
    expect(re.matches('hello1')).toBe(false)
  })
})
