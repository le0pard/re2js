import { expect, describe, it } from 'vitest'
import { Machine } from '../Machine.js'
import { MachineInput } from '../MachineInput.js'
import { RE2 } from '../RE2.js'
import { RE2Flags } from '../RE2Flags.js'
import { RE2JS, RE2Set } from '../index.js'

describe('Machine Sparse Array Queue', () => {
  it('avoids allocating objects per thread, tracking paths by indices instead', () => {
    // Compile a regex large enough to give us plenty of instructions/PCs to test
    const re = RE2.compile('a{1,50}')
    const machine = Machine.fromRE2(re)
    machine.init(0)

    // Queues should be instantiated as TypedArrays instead of Object Lists
    expect(machine.q0).toBeDefined()
    expect(machine.q0.sparse).toBeInstanceOf(Int32Array)
    expect(machine.q0.densePcs).toBeInstanceOf(Int32Array)

    // Add a PC (simulate NFA branch state)
    const slot = machine.q0.add(5)
    expect(slot).toBe(0)
    expect(machine.q0.size).toBe(1)
    expect(machine.q0.contains(5)).toBe(true)

    // Add another PC
    const slot2 = machine.q0.add(10)
    expect(slot2).toBe(1)
    expect(machine.q0.size).toBe(2)
    expect(machine.q0.contains(10)).toBe(true)

    // Clearing just resets the size boundary in O(1) time
    machine.q0.clear()
    expect(machine.q0.size).toBe(0)
    expect(machine.q0.contains(5)).toBe(false)

    // Prove GC Optimization: The array wasn't zeroed out, preventing V8 memory churn!
    expect(machine.q0.densePcs[0]).toBe(5)
  })

  it('safely handles stale integers inside the sparse array mapping', () => {
    // Compile a regex large enough to cover PC index 42
    const re = RE2.compile('a{1,50}')
    const machine = Machine.fromRE2(re)
    machine.init(0)

    machine.q0.add(42)
    expect(machine.q0.contains(42)).toBe(true)

    machine.q0.clear()

    // The stale index pointer `0` still lives in sparse[42], but because
    // size is now 0, the boundary check inside `contains()` natively rejects it.
    expect(machine.q0.sparse[42]).toBe(0)
    expect(machine.q0.contains(42)).toBe(false)
  })
})

describe('Machine Memory Isolation', () => {
  it('Machine submatches() returns isolated memory', () => {
    const re = RE2.compile('(a)')

    // findAllIndex internally reuses the exact same Machine and matchcap TypedArray
    const results = re.findAllIndex('a a', -1)

    expect(results).not.toBeNull()
    expect(results.length).toBe(2)

    const firstMatch = results[0]
    const secondMatch = results[1]

    // If submatches() incorrectly uses a view (like .subarray), they will share underlying memory.
    expect(firstMatch).not.toEqual(secondMatch)

    // Double-check memory references: mutating one array should NOT mutate the other.
    const originalVal = secondMatch[0]
    firstMatch[0] = 999

    expect(secondMatch[0]).toBe(originalVal)
  })
})

it('Machine submatches() returns isolated memory', () => {
  const re = RE2.compile('(a)')

  // findAllIndex reuses the exact same Machine and matchcap array internally
  const results = re.findAllIndex('a a', -1)

  expect(results).not.toBeNull()
  expect(results.length).toBe(2)

  const firstMatch = results[0]
  const secondMatch = results[1]

  // If submatches() incorrectly uses a view (like .subarray), they will have identical values.
  expect(firstMatch).not.toEqual(secondMatch)

  // Double-check memory references: mutating one should NOT mutate the other
  const originalVal = secondMatch[0]
  firstMatch[0] = 999

  expect(secondMatch[0]).toBe(originalVal)
})

describe('Machine Typed Array Bounds (Structure of Arrays)', () => {
  it('handles massive capture group counts without memory corruption', () => {
    // Generate 50 capture groups: (a)(b)(c)...
    const pattern = Array.from({ length: 50 })
      .map(() => '(a)')
      .join('')
    const re = RE2.compile(pattern)
    const input = 'a'.repeat(50)

    const match = re.findSubmatch(input)

    expect(match).not.toBeNull()
    expect(match.length).toBe(51) // 1 full match + 50 capture groups

    // Verify the 50th capture group safely extracted its boundary
    expect(match[50]).toBe('a')
  })
})

describe('Sparse Queue Priority', () => {
  it('maintains leftmost-first priority (Greedy vs Lazy) when dropping duplicate PCs', () => {
    // Greedy: The first (a*) should consume everything
    const reGreedy = RE2.compile('(a*)(a*)')
    const match1 = reGreedy.findSubmatch('aaaa')
    expect(match1[1]).toBe('aaaa')
    expect(match1[2]).toBe('')

    // Lazy: The first (a*?) should consume nothing, leaving it for the second
    const reLazy = RE2.compile('(a*?)(a*)')
    const match2 = reLazy.findSubmatch('aaaa')
    expect(match2[1]).toBe('')
    expect(match2[2]).toBe('aaaa')
  })
})

describe('Machine.add() uses an explicit stack (no recursion depth limit)', () => {
  // An alternation of n branches compiles to a chain of n ALT instructions and n nested groups to
  // n CAPTURE instructions. The recursive add() overflowed the JS stack at a few thousand of
  // either when the search ran on the NFA (inputs beyond the bit-state backtracker's limit).
  const alternatives = (n) =>
    Array.from({ length: n }, (_, i) => String.fromCodePoint(0x1000 + i) + 'x')
  // The bit-state backtracker handles inputs up to 256 Ki bits / numInst characters, so a few
  // dozen characters already send these large programs to the NFA; small programs need more.
  const nfaInput = (tail, zs = 50) => 'z'.repeat(zs) + tail

  it('finds a match among 20,000 alternatives through the NFA', () => {
    const re = RE2JS.compile(alternatives(20000).join('|'))
    const m = re.matcher(nfaInput(String.fromCodePoint(0x1000 + 19999) + 'x'))
    expect(m.find()).toBe(true)
    expect(m.start()).toBe(50)
    expect(m.group()).toBe(String.fromCodePoint(0x1000 + 19999) + 'x')
    expect(m.find()).toBe(false)
  })

  it('keeps leftmost-first priority across a wide alternation', () => {
    // 'ab' is listed before 'abc', so it wins even though 'abc' is longer
    const re = RE2JS.compile(['ab', ...alternatives(5000), 'abc'].join('|'))
    const m = re.matcher(nfaInput('abc'))
    expect(m.find()).toBe(true)
    expect(m.group()).toBe('ab')
    const longestFirst = RE2JS.compile(['abc', ...alternatives(5000), 'ab'].join('|'))
    const m2 = longestFirst.matcher(nfaInput('abc'))
    expect(m2.find()).toBe(true)
    expect(m2.group()).toBe('abc')
  })

  it('evaluates a wide alternation inside an RE2Set that falls back to the NFA', () => {
    // A lookbehind makes the DFA decline the set, so it runs on Machine.matchSet; the ASCII 'k'
    // prefix gives the boundary something to hold against (RE2's \\b is ASCII-only).
    const set = new RE2Set(RE2Set.UNANCHORED, RE2JS.LOOKBEHINDS)
    set.add(`\\bk(?:${alternatives(20000).join('|')})`)
    set.add('(?<=never)never')
    set.compile()
    expect(set.dfa.failed).toBe(true)
    expect(set.match(`z z k${String.fromCodePoint(0x1000 + 19999)}x`)).toEqual([0])
    expect(set.match(`zk${String.fromCodePoint(0x1000 + 19999)}x`)).toEqual([])
  })

  it('extracts thousands of optional capture groups (each one is on the closure path)', () => {
    // Every CAPTURE of (a?)(a?)... is reached while following empty arrows from the start, so
    // the recursive add() went one frame deeper per group and overflowed at about 3,000.
    expect(RE2JS.compile('(a?)'.repeat(3000)).exec('aaa')).toHaveLength(3001)
    const m = RE2JS.compile('(a?)'.repeat(5000)).matcher('a')
    expect(m.find()).toBe(true)
    expect(m.group(1)).toBe('a')
    expect(m.group(2)).toBe('')
    expect(m.group(5000)).toBe('')
  })

  it('restores capture slots in the right order for nested groups through the NFA', () => {
    // as deep as groups may nest (Parser.MAX_GROUP_DEPTH)
    const re = RE2JS.compile('('.repeat(250) + 'a' + ')'.repeat(250))
    const m = re.matcher(nfaInput('a', 1000))
    expect(m.find()).toBe(true)
    expect(m.start()).toBe(1000)
    expect(m.group(1)).toBe('a')
    expect(m.group(250)).toBe('a')
    // a sibling group after a failed nested branch must not keep a stale position
    const re2 = RE2JS.compile('(?:(b)|(a))(c)?')
    const m2 = re2.matcher(nfaInput('a', 100000))
    expect(m2.find()).toBe(true)
    expect(m2.group(1)).toBeNull()
    expect(m2.group(2)).toBe('a')
    expect(m2.group(3)).toBeNull()
  })

  it('handles lookbehind instructions in the same loop', () => {
    const re = RE2JS.compile(`(?<=q)(?:${alternatives(5000).join('|')})`, RE2JS.LOOKBEHINDS)
    const m = re.matcher(nfaInput(`q${String.fromCodePoint(0x1000)}x`))
    expect(m.find()).toBe(true)
    expect(m.start()).toBe(51)
  })
})

describe('Machine capture slots grow with the threads actually queued', () => {
  it('does not allocate numInst x ncap integers up front', () => {
    const re = RE2JS.compile(`^${'(a)'.repeat(3000)}`)
    const m = re.matcher('a'.repeat(3000))
    expect(m.find()).toBe(true)
    expect(m.group(3000)).toBe('a')
    const re2 = re.re2()
    const machine = re2.machinePool[0]
    expect(machine).toBeDefined()
    const ncap = 2 * (1 + re2.numberOfCapturingGroups())
    const eager = re2.numberOfInstructions() * ncap // what used to be allocated per queue
    // One live thread per position for this program: a few slots suffice
    expect(machine.q0.denseCaps.length).toBeLessThan(eager / 10)
    expect(machine.q1.denseCaps.length).toBeLessThan(eager / 10)
  })

  it('grows when many threads are queued at once and keeps every capture', () => {
    const re = RE2JS.compile('(a?)'.repeat(300))
    const m = re.matcher('a'.repeat(5000))
    expect(m.find()).toBe(true)
    expect(m.group(1)).toBe('a')
    expect(m.group(300)).toBe('a')
    const machine = re.re2().machinePool[0]
    const ncap = 2 * 301
    expect(machine.q0.denseCaps.length % ncap).toBe(0)
    expect(machine.q0.denseCaps.length).toBeLessThanOrEqual(re.re2().numberOfInstructions() * ncap)
  })
})

// A queue holds every instruction that a position reaches, and only some of them are threads:
// the ones that wait for a character or report a match. Capture slots used to be laid out by
// queue entry, so 64 KB of nested groups took 23 GB for a search over 99 characters.
describe('Machine capture slots belong to threads, not to queue entries', () => {
  it('needs no more slots than there are threads, however many instructions are queued', () => {
    // four units of 250 nested groups: about 4,000 queued instructions for at most 5 threads
    const unit = `${'('.repeat(250)}a${')*'.repeat(250)}`
    const re = RE2JS.compile(unit.repeat(4))
    const m = re.matcher('a'.repeat(40))
    expect(m.find()).toBe(true)
    // the first unit takes every a; its innermost group holds the last one
    expect([m.start(250), m.end(250)]).toEqual([39, 40])
    expect([m.start(1000), m.end(1000)]).toEqual([-1, -1])
    const re2 = re.re2()
    expect(re2.numberOfInstructions()).toBeGreaterThan(4000)
    const ncap = 2 * (1 + re2.numberOfCapturingGroups())
    const machine = re2.machinePool[0]
    // the slots of 32 threads that a queue starts with were never outgrown
    expect(machine.q0.denseCaps.length).toBe(32 * ncap)
    expect(machine.q1.denseCaps.length).toBe(32 * ncap)
  })

  it('numbers the threads of a queue from 0 again after every position', () => {
    const re = RE2JS.compile(`${'(a)|'.repeat(600)}(b)`)
    const m = re.matcher('ab'.repeat(200))
    let found = 0
    while (m.find()) {
      // every match is the first alternative, or the last one
      expect(m.group(found % 2 === 0 ? 1 : 601), `match ${found}`).toBe(found % 2 === 0 ? 'a' : 'b')
      found++
    }
    expect(found).toBe(400)
    const re2 = re.re2()
    const ncap = 2 * (1 + re2.numberOfCapturingGroups())
    for (const machine of re2.machinePool) {
      // 601 threads at a position, whatever the number of positions
      expect(machine.q0.denseCaps.length).toBeLessThanOrEqual(2 * 602 * ncap)
    }
  })
})

// When a match has been found, its submatches are found by going over the match once more with
// all capture slots. Go and re2j do that with an unanchored search from the start of the match:
// every position starts another thread, each with a copy of all the slots, so n groups over a
// match of n characters cost n cubed (2,000 groups: 7 s). RE2 goes over the match alone,
// anchored; so does RE2.submatches.
describe('the submatches of a match are found in the match alone', () => {
  // What the engines do while fn runs: the NFA searches (where each starts, how it is anchored,
  // where its input ends), the threads the NFA queues, and the characters that are read
  const work = (fn) => {
    const inputProto = Object.getPrototypeOf(MachineInput.fromUTF16(''))
    const { match, add } = Machine.prototype
    const { step } = inputProto
    const seen = { searches: [], adds: 0, steps: 0 }
    Machine.prototype.match = function (input, pos, anchor, lbState) {
      seen.searches.push([pos, anchor, input.endPos()])
      return match.call(this, input, pos, anchor, lbState)
    }
    Machine.prototype.add = function (...args) {
      seen.adds++
      return add.apply(this, args)
    }
    inputProto.step = function (pos) {
      seen.steps++
      return step.call(this, pos)
    }
    try {
      fn()
    } finally {
      Object.assign(Machine.prototype, { match, add })
      inputProto.step = step
    }
    return seen
  }

  it('runs one thread over a match that one path matches', () => {
    for (const n of [300, 600]) {
      const re = RE2JS.compile('(a)'.repeat(n))
      const m = re.matcher(`${'a'.repeat(n)}!`)
      expect(m.find()).toBe(true)
      const seen = work(() => expect(m.group(n)).toBe('a'))
      expect(seen.searches).toEqual([[0, RE2Flags.ANCHOR_POS, n]])
      // one thread to start with, and one after each character
      expect(seen.adds).toBe(n + 1)
    }
  })

  it('starts where the match starts, also after the start of the input', () => {
    const n = 300
    const re = RE2JS.compile('(a)'.repeat(n))
    const m = re.matcher(`${'b'.repeat(1000)}${'a'.repeat(n)}${'b'.repeat(1000)}`)
    expect(m.find()).toBe(true)
    const seen = work(() => expect([m.start(n), m.end(n)]).toEqual([1000 + n - 1, 1000 + n]))
    expect(seen.searches).toEqual([[1000, RE2Flags.ANCHOR_POS, 1000 + n]])
    expect(seen.adds).toBe(n + 1)
  })

  it('does not read past the end of the match', () => {
    // (a*)b runs to the end of the input before (a) is taken; the submatches need one character
    for (const input of ['a'.repeat(5000), new TextEncoder().encode('a'.repeat(5000))]) {
      const m = RE2JS.compile('(a*)b|(a)').matcher(input)
      expect(m.find()).toBe(true)
      const seen = work(() => expect([m.start(1), m.start(2), m.end(2)]).toEqual([-1, 0, 1]))
      expect(seen.steps).toBeLessThan(10)
    }
  })

  it('still drops the threads that a match makes pointless', () => {
    // Every alternative matches anywhere. The first one wins as soon as it has matched and
    // the other 300 are dropped; a search that also had to end where the input ends would
    // carry them all to the end.
    const re = RE2JS.compile(`${'.*(a)*|'.repeat(300)}z`)
    const text = 'a'.repeat(200)
    const m = re.matcher(text)
    expect(m.find()).toBe(true)
    const seen = work(() =>
      expect([m.group(0), m.group(1), m.group(300)]).toEqual([text, null, null])
    )
    expect(seen.searches).toEqual([[0, RE2Flags.ANCHOR_POS, 200]])
    expect(seen.adds).toBeLessThan(4 * text.length)
  })

  it('searches again as it did for a match that had to be all of the text', () => {
    // (a)... matches a prefix; only the second alternative matches everything
    const re = RE2JS.compile(`${'(a)'.repeat(300)}|(${'a'.repeat(300)}b)`)
    const m = re.matcher(`${'a'.repeat(300)}b`)
    expect(m.matches()).toBe(true)
    const seen = work(() => expect([m.start(300), m.start(301), m.end(301)]).toEqual([-1, 0, 301]))
    expect(seen.searches).toEqual([[0, RE2Flags.ANCHOR_BOTH, 301]])
    // and the first alternative is what lookingAt() finds
    const prefix = re.matcher(`${'a'.repeat(300)}b`)
    expect(prefix.lookingAt()).toBe(true)
    expect([prefix.start(300), prefix.end(300), prefix.start(301)]).toEqual([299, 300, -1])
  })

  it('goes over each match once in a loop over all matches', () => {
    const re = RE2JS.compile('(a)(b)?')
    const text = 'ab a '.repeat(2000)
    const seen = work(() => expect(Array.from(re.matchAll(text))).toHaveLength(4000))
    // the search and the submatches each read the text once, with a rune of lookahead
    expect(seen.steps).toBeLessThan(6 * text.length)
  })
})

// Every thread that is queued gets a copy of all the capture slots. One by one, that copy was
// where a search for the submatches of many groups spent its time: 2,000 optional groups over
// 2,000 characters took 7 s. Many slots are now copied in one piece (Machine.copyCaps).
describe('Machine copies the capture slots of a thread in one piece when there are many', () => {
  // An alternative that never matches here and makes the program too large for the
  // backtracker, so that the NFA does the work
  const viaNfa = (pattern) => `${pattern}|q{600}`

  // The copies in one piece that are made while fn runs: how many of each length
  const copies = (fn) => {
    const typedArray = Object.getPrototypeOf(Int32Array.prototype)
    const { set } = typedArray
    const seen = new Map()
    typedArray.set = function (source, offset) {
      seen.set(source.length, (seen.get(source.length) ?? 0) + 1)
      return set.call(this, source, offset)
    }
    try {
      fn()
    } finally {
      typedArray.set = set
    }
    return seen
  }

  // (a?) g times and (b)?, over g - 3 times a and one b
  const pattern = (g) => viaNfa(`${'(a?)'.repeat(g)}(b)?`)
  const expected = (g) => {
    const out = [[0, g - 2]]
    for (let i = 1; i <= g; i++) out.push(i <= g - 3 ? [i - 1, i] : [g - 3, g - 3])
    out.push([g - 3, g - 2])
    return out
  }
  const groups = (m) => {
    const out = []
    for (let i = 0; i <= m.groupCount(); i++) out.push([m.start(i), m.end(i)])
    return out
  }

  it('has the limit at 32 slots', () => {
    expect(Machine.MAX_LOOP_COPY).toBe(32)
  })

  it.each([4, 14, 15, 16, 40, 300])('finds every one of %i groups', (g) => {
    // 14 groups and the match are 32 slots with (b), the last count that is copied one by one
    for (const text of [
      `${'a'.repeat(g - 3)}b`,
      new TextEncoder().encode(`${'a'.repeat(g - 3)}b`)
    ]) {
      const m = RE2JS.compile(pattern(g)).matcher(text)
      expect(m.find()).toBe(true)
      expect(groups(m)).toEqual(expected(g))
    }
    // and with leftmost-longest matching, which copies the slots of every better match
    const longest = RE2JS.compile(pattern(g), RE2JS.LONGEST_MATCH).matcher(`${'a'.repeat(g - 3)}b`)
    expect(longest.find()).toBe(true)
    expect(groups(longest)).toEqual(expected(g))
  })

  it('copies in one piece from 33 slots on, and one by one below', () => {
    for (const [g, inOnePiece] of [
      [14, false],
      [15, true],
      [300, true]
    ]) {
      const ncap = 2 * (g + 2) // the groups, (b) and the match
      const re = RE2JS.compile(pattern(g))
      const m = re.matcher(`${'a'.repeat(g - 3)}b`)
      expect(m.find()).toBe(true)
      const seen = copies(() => expect(m.end(g + 1)).toBe(g - 2))
      // a thread for every group that may still take the next a, at every a
      expect((seen.get(ncap) ?? 0) > 0, `${g} groups`).toBe(inOnePiece)
      if (inOnePiece) {
        expect(seen.get(ncap)).toBeGreaterThan(g)
      }
    }
  })

  it('copies nothing of that length when no submatches are asked for', () => {
    const re = RE2JS.compile(pattern(300))
    const text = `${'a'.repeat(297)}b`
    const seen = copies(() => {
      expect(re.test(text)).toBe(true)
      const m = re.matcher(text)
      expect(m.find()).toBe(true)
      expect(m.end()).toBe(298)
    })
    expect(seen.get(2 * 302)).toBe(undefined)
  })
})
