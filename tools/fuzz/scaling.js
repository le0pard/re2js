// Cost fuzzer: the time to compile a pattern and to search with it must grow in proportion to
// the size of the pattern and of the text. The other fuzzers compare results, and a result
// that is right but takes the square of its input in time is invisible to them: a class that
// was searched again at every "[:", a case-folded range that was walked rune by rune, a pass
// for the groups of a match that started a thread at every position.
//
// For each case one piece is repeated to make four sizes of the same shape, each four times
// the one before, and every operation is timed at each size:
// - a random piece of a pattern, repeated in a random way (one after the other, as
//   alternatives, under a star, nested in groups, inside one character class), is compiled
//   and searched for in a text of one character;
// - a random pattern searches in a random piece of text repeated.
//
// A case fails when
// - an operation takes more than GROWTH_LIMIT times as long at two sizes in a row as at the
//   size before (in proportion it takes 4 times as long, with the square 16 times), or
// - compiling a pattern takes more than AMPLIFICATION_LIMIT times as long as compiling a
//   literal of the same length.
// Both compare two times measured in the same run, so they do not depend on the speed of the
// machine. A time that looks wrong is measured again (the fastest of three counts) before it
// fails, and times too short to compare do not count (FLOOR_MS and the like).
//
// What is left out, because it is not in proportion and is known (see "Cost of matching" in
// the README):
// - a pattern and a text that both grow: a search takes up to the size of the program times
//   the length of the text. That is why a growing pattern only gets one character to search:
//   in a longer text a larger pattern stays alive for more of it, until the text runs out;
// - the groups of a match when the pattern grows (every thread carries a copy of every group);
// - loops over all matches of a text.
// A single jump from one size to the next does not fail either: the lazy DFA gives way to the
// Pike VM when its cache is too small, and the bit-state backtracker when its table is.
import { RE2JS } from '../../src/index.js'
import { RE2JSCompileException, RE2JSSyntaxException } from '../../src/exceptions.js'
import { makeAtom, makeClassItem, makePattern, makeTextPiece } from './generate.js'

const GROWTH_LIMIT = 10
const AMPLIFICATION_LIMIT = 150
// Growth is judged over three sizes in a row: the largest must take FLOOR_MS, and the two
// before it long enough for their ratio to mean something
const FLOOR_MS = 50
const MIDDLE_FLOOR_MS = 1
const SMALL_FLOOR_MS = 0.1
const AMPLIFICATION_FLOOR_MS = 300
// A size is not measured once the size before it has taken this long
const BUDGET_MS = 1500

const PATTERN_SIZES = [2000, 8000, 32000, 128000]
const TEXT_SIZES = [5000, 20000, 80000, 320000]
const NESTING = 200 // groups nest 250 deep at most

const repeat = (s, length) => s.repeat(Math.max(1, Math.floor(length / Math.max(1, s.length))))

// The ways a piece is repeated into a pattern of about |n| characters
const SHAPES = {
  concat: (u, n) => repeat(u, n),
  alternatives: (u, n) => `${repeat(`${u}|`, n)}z`,
  stars: (u, n) => repeat(`(?:${u})*`, n),
  'alternatives under a star': (u, n) => `(?:${repeat(`${u}|`, n)}z)*y`,
  'nested stars': (u, n) => repeat(`${`(?:${u}`.repeat(NESTING)}${')*'.repeat(NESTING)}`, n),
  'nested groups': (u, n) => repeat(`${`(${u}`.repeat(NESTING)}${')'.repeat(NESTING)}`, n),
  'nested alternatives': (u, n) => repeat(`${`(?:${u}|`.repeat(NESTING)}${')'.repeat(NESTING)}`, n),
  'groups in a row': (u, n) => repeat(`(${u})`, n),
  'one group around all': (u, n) => `(${repeat(u, n)})+`
}
const SHAPE_NAMES = Object.keys(SHAPES)
const CLASS_SHAPES = ['[', '[^', '(?i)[', '(?i)[^']

const ONE_CHARACTER = 'a'

const build = (c, size) => {
  if (c.kind === 'text') return { pattern: c.pattern, text: repeat(c.piece, size) }
  const pattern =
    c.shape === 'class' ? `${c.open}${repeat(c.unit, size)}]` : SHAPES[c.shape](c.unit, size)
  return { pattern: c.prefix + pattern, text: ONE_CHARACTER }
}

const flagsOf = (c) =>
  (c.lookbehinds ? RE2JS.LOOKBEHINDS : 0) | (c.longest ? RE2JS.LONGEST_MATCH : 0)

const timeOf = (fn) => {
  const start = performance.now()
  fn()
  return performance.now() - start
}
const fastestOf = (fn) => Math.min(timeOf(fn), timeOf(fn), timeOf(fn))

// The operations on a compiled pattern that are timed, by kind of case. None of them finds the
// groups of a match of a pattern that grows, and none loops over all matches.
const OPERATIONS = {
  test: (re, text) => re.test(text),
  matches: (re, text) => re.matches(text),
  find: (re, text) => {
    const m = re.matcher(text)
    return m.find() ? m.start() : -1
  },
  groups: (re, text) => re.exec(text)
}
const TIMED = { pattern: ['test', 'matches', 'find'], text: ['test', 'matches', 'find', 'groups'] }

// The times of every operation at one size, or null when the pattern is rejected there. With
// |careful| each is the fastest of three.
const measure = (c, size, careful) => {
  const { pattern, text } = build(c, size)
  const time = careful ? fastestOf : timeOf
  const times = {}
  let re = null
  try {
    times.compile = time(() => {
      re = RE2JS.compile(pattern, flagsOf(c))
    })
  } catch (e) {
    if (e instanceof RE2JSSyntaxException || e instanceof RE2JSCompileException) return null
    throw e
  }
  for (const op of TIMED[c.kind]) {
    times[op] = time(() => OPERATIONS[op](re, text))
  }
  return { times, length: pattern.length }
}

// The time to compile a literal of |length| characters, the fastest of three, measured once
const literalTimes = new Map()
const literalTime = (length) => {
  const rounded = 2 ** Math.round(Math.log2(length))
  if (!literalTimes.has(rounded)) {
    literalTimes.set(
      rounded,
      fastestOf(() => RE2JS.compile('a'.repeat(rounded)))
    )
  }
  return (literalTimes.get(rounded) * length) / rounded
}

const ms = (t) => `${t.toFixed(t < 10 ? 2 : 0)} ms`

export const scalingFuzzer = {
  name: 'scaling',
  fields: ['unit', 'pattern', 'piece'],

  generate(random) {
    const lookbehinds = random.chance(0.2)
    const longest = random.chance(0.15)
    if (random.chance(0.3)) {
      let piece = ''
      for (let n = 1 + random.int(3); n > 0; n--) piece += makeTextPiece(random)
      return {
        kind: 'text',
        pattern: makePattern(random, { lookbehinds }),
        piece,
        lookbehinds,
        longest
      }
    }
    const prefix = random.pick(['', '', '', '(?i)', '(?s)', '(?U)'])
    if (random.chance(0.2)) {
      let unit = ''
      for (let n = 1 + random.int(2); n > 0; n--) unit += makeClassItem(random)
      return {
        kind: 'pattern',
        shape: 'class',
        open: random.pick(CLASS_SHAPES),
        unit,
        prefix,
        lookbehinds: false,
        longest
      }
    }
    let unit = ''
    for (let n = 1 + random.int(2); n > 0; n--) unit += makeAtom(random, { lookbehinds })
    return {
      kind: 'pattern',
      shape: random.pick(SHAPE_NAMES),
      unit,
      prefix,
      lookbehinds,
      longest
    }
  },

  check(c) {
    if (c.kind === 'text' ? !c.piece || !c.pattern : !c.unit) return null // a shrink emptied it
    const sizes = c.kind === 'text' ? TEXT_SIZES : PATTERN_SIZES
    const operations = c.kind === 'text' ? TIMED.text : ['compile', ...TIMED.pattern]

    // One quick measurement at each size, until the pattern is rejected or the budget is spent
    const quick = []
    for (const size of sizes) {
      const measured = measure(c, size, false)
      if (measured === null) break
      quick.push(measured)
      if (Object.values(measured.times).some((t) => t > BUDGET_MS)) break
    }

    // Compiling costs out of proportion to the length of the pattern
    if (c.kind === 'pattern') {
      for (let i = 0; i < quick.length; i++) {
        const limit = (length) => AMPLIFICATION_LIMIT * literalTime(length)
        if (
          quick[i].times.compile < AMPLIFICATION_FLOOR_MS ||
          quick[i].times.compile < limit(quick[i].length)
        ) {
          continue
        }
        const again = measure(c, sizes[i], true)
        if (
          again !== null &&
          again.times.compile >= AMPLIFICATION_FLOOR_MS &&
          again.times.compile >= limit(again.length)
        ) {
          return `compiling ${again.length} characters takes ${ms(again.times.compile)}, a literal of that length ${ms(literalTime(again.length))}`
        }
      }
    }

    // Growth faster than the size, at two sizes in a row
    const grows = ([small, middle, large]) =>
      large >= FLOOR_MS &&
      middle >= MIDDLE_FLOOR_MS &&
      small >= SMALL_FLOOR_MS &&
      large > GROWTH_LIMIT * middle &&
      middle > GROWTH_LIMIT * small
    for (const op of operations) {
      for (let i = 2; i < quick.length; i++) {
        if (!grows([i - 2, i - 1, i].map((k) => quick[k].times[op]))) continue
        const careful = [i - 2, i - 1, i].map((k) => measure(c, sizes[k], true))
        if (careful.some((m) => m === null)) continue
        const times = careful.map((m) => m.times[op])
        if (grows(times)) {
          return `${op} takes ${times.map(ms).join(', ')} at sizes ${sizes[i - 2]}, ${sizes[i - 1]} and ${sizes[i]}: more than ${GROWTH_LIMIT} times as long for 4 times the size, twice in a row`
        }
      }
    }
    return null
  }
}
