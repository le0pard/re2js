// Seeded cross-engine consistency tests.
//
// RE2JS has several matching engines (Pike VM, bit-state backtracker, one-pass, lazy DFA, the
// literal fast path) and picks one per call by program and input size. Each engine must give
// the same answer, on UTF-16 and UTF-8 input alike. These tests run random patterns and inputs
// from a fixed seed through every engine directly and compare them with the Pike VM, the
// reference implementation. A failure prints the pattern, input and engine to reproduce it.
import { expect, describe, it } from 'vitest'
import { RE2 } from '../RE2.js'
import { RE2Flags } from '../RE2Flags.js'
import { RE2JS } from '../index.js'
import { MachineInput } from '../MachineInput.js'
import { MatcherInput } from '../MatcherInput.js'
import { Backtracker } from '../Backtracker.js'
import { OnePass } from '../OnePass.js'
import { Utils } from '../Utils.js'
import { runEngines } from '../__utils__/engines.js'
import { RE2JSCompileException, RE2JSSyntaxException } from '../exceptions.js'

// Random patterns are often invalid and are skipped; any other error while compiling one (such
// as an internal TypeError) is a bug and must fail the test, not be skipped with them.
const skipInvalid = (e) => {
  if (!(e instanceof RE2JSSyntaxException || e instanceof RE2JSCompileException)) throw e
}

const makeRandom = (seed) => {
  let state = seed
  const next = () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
  return { next, pick: (items) => items[Math.floor(next() * items.length)] }
}

const makePatternGenerator = (random, atoms) => {
  // atom and sequence are mutually recursive, so they live on one object
  const gen = {
    atom(depth) {
      const r = random.next()
      if (r < 0.6 || depth > 2) return random.pick(atoms)
      if (r < 0.8) return `(?:${gen.sequence(depth + 1)})`
      return `(${gen.sequence(depth + 1)})`
    },
    quantify(s) {
      const r = random.next()
      if (r < 0.5) return s
      if (r < 0.6) return `${s}*`
      if (r < 0.7) return `${s}+`
      if (r < 0.8) return `${s}?`
      if (r < 0.85) return `${s}*?`
      if (r < 0.9) return `${s}??`
      if (r < 0.95) return `${s}{1,3}`
      return `${s}{2}`
    },
    sequence(depth) {
      const parts = []
      const n = 1 + Math.floor(random.next() * 3)
      for (let i = 0; i < n; i++) parts.push(gen.quantify(gen.atom(depth)))
      if (random.next() < 0.3) parts.push(`|${gen.quantify(gen.atom(depth))}`)
      return parts.join('')
    }
  }
  return () => gen.sequence(0)
}

const makeText = (random, pieces, maxLength) => {
  let s = ''
  const n = Math.floor(random.next() * maxLength)
  for (let i = 0; i < n; i++) s += random.pick(pieces)
  return s
}

const ATOMS = [
  'a',
  'b',
  'ab',
  '.',
  '(?s:.)',
  '[ab]',
  '[^a]',
  '[a-c]',
  'x',
  '\\b',
  '\\B',
  '^',
  '$',
  '(?m:^)',
  '(?m:$)',
  '\\A',
  '\\z',
  '(?i:A)',
  '(?i:k)',
  'é',
  '😀',
  '\\d',
  '\\w',
  '\\s',
  '\\pL',
  '[\\x{100}-\\x{2000}]',
  '[^\\s\\S]' // never matches: inside a group it must not leave a reachable FAIL
]
const TEXT_PIECES = ['a', 'b', 'c', 'x', 'A', 'K', 'K', ' ', '\n', 'é', '😀', '1', 'ā']

const expectSameAsNfa = (re, text, bytes, anchor) => {
  const results = runEngines(re, text, bytes, anchor)
  const reference = results.find(([name]) => name === 'utf8 nfa')[1]
  for (const [engine, have] of results) {
    const message = `${engine} /${re.toString()}/ longest=${re.longest} anchor=${anchor} on ${JSON.stringify(text ?? Array.from(bytes))}`
    if (typeof have === 'boolean') {
      expect(have, message).toBe(reference !== null)
    } else {
      expect(have, message).toEqual(reference)
    }
  }
}

describe('every engine agrees with the Pike VM', () => {
  it.each([1, 2, 3, 4])('random patterns and inputs (seed %i)', (seed) => {
    const random = makeRandom(seed)
    const generate = makePatternGenerator(random, ATOMS)
    for (let i = 0; i < 120; i++) {
      // Every third pattern is anchored, which makes many of them one-pass programs
      const pattern = i % 3 === 0 ? `^(?:${generate()})` : generate()
      for (const longest of [false, true]) {
        let re
        try {
          re = RE2.compileImpl(pattern, RE2Flags.PERL, longest)
        } catch (e) {
          skipInvalid(e)
          continue
        }
        for (let k = 0; k < 3; k++) {
          const text = makeText(random, TEXT_PIECES, 12)
          const bytes = Utils.stringToUtf8ByteArray(text)
          for (const anchor of [RE2Flags.UNANCHORED, RE2Flags.ANCHOR_START, RE2Flags.ANCHOR_BOTH]) {
            expectSameAsNfa(re, text, bytes, anchor)
          }
        }
      }
    }
  })

  it('on invalid UTF-8 input', () => {
    const random = makeRandom(7)
    const generate = makePatternGenerator(random, [...ATOMS, '\\x{FFFD}', '[\\x{80}-\\x{10FFFF}]'])
    const byteRuns = [
      [0x61],
      [0x62],
      [0x0a],
      [0xc3, 0xa9],
      [0xf0, 0x9f, 0x98, 0x80],
      [0xe0, 0x80, 0x8a],
      [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
      [0xc3],
      [0x80],
      [0xff],
      [0xe2, 0x82],
      [0xf0, 0x9f],
      [0x5f],
      [0x20]
    ]
    for (let i = 0; i < 400; i++) {
      let re
      try {
        re = RE2.compile(generate())
      } catch (e) {
        skipInvalid(e)
        continue
      }
      for (let k = 0; k < 3; k++) {
        const bytes = []
        const n = Math.floor(random.next() * 8)
        for (let j = 0; j < n; j++) bytes.push(...random.pick(byteRuns))
        for (const anchor of [RE2Flags.UNANCHORED, RE2Flags.ANCHOR_START, RE2Flags.ANCHOR_BOTH]) {
          expectSameAsNfa(re, null, Uint8Array.from(bytes), anchor)
        }
      }
    }
  })

  it('on every short input around invalid UTF-8, for each empty-width assertion', () => {
    // Exhaustive over inputs of up to three byte runs, as RE2's exhaustive tests are: the
    // assertions look at the character before the position, which must decode exactly as the
    // DFA decodes it while scanning (Go: utf8.DecodeLastRune).
    const runs = [[0x61], [0x0a], [0x20], [0xc3, 0xa9], [0xc3], [0xf0, 0x9f], [0x80], [0xff]]
    const inputs = [[]]
    for (let length = 1; length <= 3; length++) {
      for (const prefix of inputs.filter((b) => b.length === length - 1)) {
        for (let r = 0; r < runs.length; r++) inputs.push([...prefix, r])
      }
    }
    // The same over UTF-16 strings, with lone surrogates
    const pieces = ['a', '\n', ' ', 'é', '😀', '\ud800', '\udc00', '\ufffd']
    const patterns = ['\\b', '\\B', '(?m)^', '(?m)$', '\\b$', '\\B$', '(?m)^a', '.\\b', '\\B.']
    for (const pattern of patterns) {
      const re = RE2.compile(pattern)
      for (const input of inputs) {
        const bytes = Uint8Array.from(input.flatMap((r) => runs[r]))
        const text = input.map((r) => pieces[r]).join('')
        for (const anchor of [RE2Flags.UNANCHORED, RE2Flags.ANCHOR_START, RE2Flags.ANCHOR_BOTH]) {
          expectSameAsNfa(re, null, bytes, anchor)
          expectSameAsNfa(re, text, Utils.stringToUtf8ByteArray(text), anchor)
        }
      }
    }
  })

  it('on inputs around the bit-state backtracker size limit', () => {
    // Programs with many pending branches: deep backtracking stacks in the backtracker
    for (const pattern of ['(a?){100}', '(?:a|ab)*c', '((a|b)*?)(b+)$', '(a*)(a*)(a*)x|(a+)$']) {
      const re = RE2.compile(pattern)
      const limit = Backtracker.maxBitStateLen(re.prog)
      for (const length of [100, limit, limit + 1]) {
        const text = 'ab'.repeat(Math.ceil(length / 2)).slice(0, length)
        expectSameAsNfa(re, text, Utils.stringToUtf8ByteArray(text), RE2Flags.UNANCHORED)
      }
    }
  })
})

describe('lookbehind state carried across repeated matches', () => {
  it('matches like a stateless scan from the start of the input', () => {
    const random = makeRandom(11)
    const generate = makePatternGenerator(random, ['a', 'b', 'x', '.', '[ab]', '\\b', 'é'])
    const lookbehinds = ['(?<=a)', '(?<!a)', '(?<=x.*)', '(?<!b[ab])', '(?<=é|b)']
    for (let i = 0; i < 150; i++) {
      const pattern = random.pick(lookbehinds) + generate()
      let re
      try {
        re = RE2JS.compile(pattern, RE2JS.LOOKBEHINDS)
      } catch (e) {
        skipInvalid(e)
        continue
      }
      const re2 = re.re2()
      for (let k = 0; k < 3; k++) {
        const text = makeText(random, ['a', 'b', 'x', ' ', 'é'], 24)
        const viaMatcher = Array.from(re.matchAll(text), (m) => [m.index, m.index + m[0].length])
        // Stateless: every search rescans the lookbehinds from the start of the input
        const stateless = []
        const input = MachineInput.fromUTF16(text)
        let pos = 0
        while (pos <= text.length) {
          const found = re2.doExecuteNFA(input, pos, RE2Flags.UNANCHORED, 2, null)
          if (found === null) break
          stateless.push([found[0], found[1]])
          pos = found[1] > found[0] ? found[1] : found[1] + 1
        }
        expect(viaMatcher, `/${pattern}/ on ${JSON.stringify(text)}`).toEqual(stateless)
      }
    }
  })
})

describe('the prefilter never changes a result', () => {
  it('matches the same with and without the prefilter', () => {
    const random = makeRandom(13)
    const generate = makePatternGenerator(random, [
      'ab',
      'abc',
      'b',
      'ca',
      'é',
      '😀x',
      'xyz',
      '.',
      '[ab]',
      '\\d',
      'q'
    ])
    let withPrefilter = 0
    for (let i = 0; i < 400; i++) {
      let re
      try {
        re = RE2JS.compile(generate())
      } catch (e) {
        skipInvalid(e)
        continue
      }
      const re2 = re.re2()
      if (re2.prefilter === null) continue
      withPrefilter++
      for (let k = 0; k < 3; k++) {
        const text = makeText(random, ['a', 'b', 'c', 'x', 'y', 'z', 'q', 'é', '😀', '1', ' '], 30)
        const run = () => [
          re.test(text),
          re.test(Utils.stringToUtf8ByteArray(text)),
          Array.from(re.matchAll(text), (m) => [m.index, m[0]])
        ]
        const have = run()
        const saved = re2.prefilter
        re2.prefilter = null
        const want = run()
        re2.prefilter = saved
        expect(have, `/${re.pattern()}/ on ${JSON.stringify(text)}`).toEqual(want)
      }
    }
    expect(withPrefilter).toBeGreaterThan(20)
  })
})

// RE2.submatches goes over a match that a search has found: anchored at its start
// (RE2Flags.ANCHOR_POS), in an input that stops at its end. Go searches once with every
// capture slot. Both must find the same submatches, in every engine that the dispatcher can
// pick for it.
describe('the submatches of a located match are those of one search with every slot', () => {
  const check = (re, text, bytes, withState) => {
    const ncap = re.prog.numCap
    const encodings = [
      ['utf16', text.length, (end, contextEnd) => MachineInput.fromUTF16(text, 0, end, contextEnd)],
      ['utf8', bytes.length, (end, contextEnd) => MachineInput.fromUTF8(bytes, 0, end, contextEnd)]
    ]
    let checked = 0
    for (const [encoding, length, input] of encodings) {
      // as in a Matcher: one state for an input, which the search that locates the match has
      // used before the submatches are asked for
      const lbState = withState ? re.createLookbehindState() : null
      for (const [anchor, from] of [
        [RE2Flags.UNANCHORED, 0],
        [RE2Flags.UNANCHORED, Math.min(1, length)],
        [RE2Flags.UNANCHORED, length],
        [RE2Flags.ANCHOR_START, 0],
        [RE2Flags.ANCHOR_BOTH, 0]
      ]) {
        const want = re.doExecuteNFA(input(length, length), from, anchor, ncap)
        if (want === null) continue
        checked++
        const [start, end] = want
        if (withState) {
          expect(re.doExecuteNFA(input(length, length), from, anchor, 2, lbState)).toEqual([
            start,
            end
          ])
        }
        const message = `${encoding} /${re.toString()}/ longest=${re.longest} anchor=${anchor} from=${from} on ${JSON.stringify(text)}`
        const span = () => input(end, length)
        // a search that had to match to the end of the text is done again as it was
        const at = anchor === RE2Flags.ANCHOR_BOTH ? anchor : RE2Flags.ANCHOR_POS
        expect(re.doExecuteNFA(span(), start, at, ncap, lbState), `nfa ${message}`).toEqual(want)
        if (re.prog.numLb === 0 && Backtracker.shouldBacktrack(re.prog)) {
          expect(
            Backtracker.execute(re, span(), start, at, ncap),
            `backtracker ${message}`
          ).toEqual(want)
        }
        if (re.onepass !== null && start === 0) {
          // a one-pass match begins at position 0
          expect(OnePass.execute(re, span(), 0, at, ncap), `onepass ${message}`).toEqual(want)
        }
        const matcherInput =
          encoding === 'utf16' ? MatcherInput.utf16(text) : MatcherInput.utf8(bytes)
        expect(
          re.submatches(matcherInput, start, end, length, anchor, ncap / 2, lbState),
          `dispatcher ${message}`
        ).toEqual(want)
      }
    }
    return checked
  }

  it.each([21, 22, 23])('random patterns and inputs (seed %i)', (seed) => {
    const random = makeRandom(seed)
    const generate = makePatternGenerator(random, ATOMS)
    let checked = 0
    for (let i = 0; i < 150; i++) {
      // Every third pattern is anchored, which makes many of them one-pass programs
      const pattern = i % 3 === 0 ? `^(?:${generate()})` : generate()
      for (const longest of [false, true]) {
        let re
        try {
          re = RE2.compileImpl(pattern, RE2Flags.PERL, longest)
        } catch (e) {
          skipInvalid(e)
          continue
        }
        for (let k = 0; k < 3; k++) {
          const text = makeText(random, TEXT_PIECES, 12)
          checked += check(re, text, Utils.stringToUtf8ByteArray(text), false)
        }
      }
    }
    expect(checked).toBeGreaterThan(1000)
  })

  it('with lookbehinds, with and without a carried state', () => {
    const random = makeRandom(24)
    const generate = makePatternGenerator(random, ['a', 'b', 'x', '.', '[ab]', '\\b', '$', 'é'])
    const lookbehinds = ['(?<=a)', '(?<!a)', '(?<=x.*)', '(?<!b[ab])', '(?<=é|b)', '']
    let checked = 0
    for (let i = 0; i < 200; i++) {
      const pattern = random.pick(lookbehinds) + generate() + random.pick(lookbehinds)
      let re
      try {
        re = RE2JS.compile(pattern, RE2JS.LOOKBEHINDS).re2()
      } catch (e) {
        skipInvalid(e)
        continue
      }
      for (let k = 0; k < 3; k++) {
        const text = makeText(random, ['a', 'b', 'x', ' ', 'é'], 16)
        const bytes = Utils.stringToUtf8ByteArray(text)
        checked += check(re, text, bytes, false)
        checked += check(re, text, bytes, true)
      }
    }
    expect(checked).toBeGreaterThan(1000)
  })
})
