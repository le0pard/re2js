// Self-consistency fuzzer: the matching engines must agree with each other. No other
// implementation is needed, so it covers re2js-only features (lookbehinds) too.
//
// For each random pattern (with lookbehinds in a quarter of them, leftmost-longest in a fifth):
// - every engine (bit-state backtracker, one-pass, lazy DFA, public API) gives the Pike VM's
//   answer for every anchoring, on a string (with unpaired surrogates) and on raw bytes (with
//   invalid UTF-8);
// - the lazy DFA under tiny memory budgets, which force cache resets and give-ups mid-search,
//   gives the Pike VM's answer or declines;
// - an input that starts and ends inside a buffer matches like that slice on its own;
// - the public API (Matcher, exec), which finds a match first and its groups in a second pass
//   over the match alone (RE2.submatches), gives the groups of one Pike VM search with every
//   capture slot, and that second pass queues no more threads than the search did; a loop
//   over all matches finds the same matches with and without the prefilter.
import { RE2JS } from '../../src/index.js'
import { Machine } from '../../src/Machine.js'
import { RE2 } from '../../src/RE2.js'
import { RE2Flags } from '../../src/RE2Flags.js'
import { DFA } from '../../src/DFA.js'
import { MachineInput } from '../../src/MachineInput.js'
import { Backtracker } from '../../src/Backtracker.js'
import { OnePass } from '../../src/OnePass.js'
import { Utils } from '../../src/Utils.js'
import { RE2JSCompileException, RE2JSSyntaxException } from '../../src/exceptions.js'
import { runEngines } from '../../src/__utils__/engines.js'
import { makeBytes, makePattern, makeText } from './generate.js'

const ANCHORS = [RE2Flags.UNANCHORED, RE2Flags.ANCHOR_START, RE2Flags.ANCHOR_BOTH]
const DFA_BUDGETS = [4000, 1200]

const compile = (c) => {
  const flags = RE2Flags.PERL | (c.lookbehinds ? RE2Flags.LOOKBEHIND : 0)
  try {
    return RE2.compileImpl(c.pattern, flags, c.longest)
  } catch (e) {
    if (e instanceof RE2JSSyntaxException || e instanceof RE2JSCompileException) return null
    throw e
  }
}

// Every engine against the Pike VM on |text| (null for bytes only) and |bytes|
const enginesAgree = (re, text, bytes, anchor) => {
  const results = runEngines(re, text, bytes, anchor)
  const reference = results.find(([name]) => name === 'utf8 nfa')[1]
  for (const [engine, have] of results) {
    const same =
      typeof have === 'boolean'
        ? have === (reference !== null)
        : JSON.stringify(have) === JSON.stringify(reference)
    if (!same) {
      return `${engine} gives ${JSON.stringify(have)}, the Pike VM ${JSON.stringify(reference)} (anchor ${anchor})`
    }
  }
  return null
}

// The engines run directly on one MachineInput, for the slice check
const runOn = (re, makeInput, anchor) => {
  const ncap = 2 * (1 + re.numSubexp)
  const results = [['nfa', re.doExecuteNFA(makeInput(), 0, anchor, ncap)]]
  const input = makeInput()
  if (re.prog.numLb === 0 && input.endPos() <= Backtracker.maxBitStateLen(re.prog)) {
    results.push(['backtracker', Backtracker.execute(re, input, 0, anchor, ncap)])
  }
  if (re.onepass !== null) {
    results.push(['onepass', OnePass.execute(re, makeInput(), 0, anchor, ncap)])
  }
  results.push(['dfa', re.dfa.match(makeInput(), 0, anchor)])
  return results
}

// The UTF-16 offsets of the code point boundaries of |text|
const boundaries = (text) => {
  const offsets = [0]
  for (const c of text) offsets.push(offsets[offsets.length - 1] + c.length)
  return offsets
}

// The positions of every group of the current match of |m|
const groupsOf = (m) => {
  const out = []
  for (let i = 0; i <= m.groupCount(); i++) out.push(m.start(i), m.end(i))
  return out
}

// The number of threads and other instructions the Pike VM queues while fn runs
const queued = (fn) => {
  const { add } = Machine.prototype
  let count = 0
  Machine.prototype.add = function (...args) {
    count++
    return add.apply(this, args)
  }
  try {
    fn()
  } finally {
    Machine.prototype.add = add
  }
  return count
}

// The public API against one Pike VM search with every capture slot, on a string or on bytes.
// |fractions| choose the positions that searches start from.
const publicApiAgrees = (re, pattern, input, makeInput, spanInput, length, fractions) => {
  const api = RE2JS.initTest(pattern, 0, re)
  // Every group of the pattern, also one that the program has no instruction for: (){0}
  const ncap = 2 * (1 + re.numSubexp)
  const reference = (pos, anchor) => re.doExecuteNFA(makeInput(), pos, anchor, ncap)
  const same = (have, want) => JSON.stringify(have) === JSON.stringify(want)

  // Every match of a loop: its groups are those of a search that starts where it starts
  let m = api.matcher(input)
  let first = null
  for (let n = 0; n < 40 && m.find(); n++) {
    const have = groupsOf(m)
    const want = reference(have[0], RE2Flags.UNANCHORED)
    if (!same(have, want)) {
      return `match ${n} of a find() loop has groups ${JSON.stringify(have)}, a Pike VM search from ${have[0]} ${JSON.stringify(want)}`
    }
    first ??= have
  }

  // The prefilter keeps what it has found from one search of a loop to the next
  // (PrefilterState); the loop must find what it finds without the prefilter
  if (re.prefilter !== null) {
    const spans = () => {
      const all = []
      const loop = api.matcher(input)
      for (let n = 0; n < 200 && loop.find(); n++) all.push(loop.start(), loop.end())
      return all
    }
    const have = spans()
    const prefilter = re.prefilter
    re.prefilter = null
    let want
    try {
      want = spans()
    } finally {
      re.prefilter = prefilter
    }
    if (!same(have, want)) {
      return `a find() loop gives the matches ${JSON.stringify(have)}, without the prefilter ${JSON.stringify(want)}`
    }
  }

  // A search from a given position
  for (const fraction of [0, 1, ...fractions]) {
    const from = Math.min(length, Math.floor(fraction * (length + 1)))
    m = api.matcher(input)
    const have = m.find(from) ? groupsOf(m) : null
    const want = reference(from, RE2Flags.UNANCHORED)
    if (!same(have, want)) {
      return `find(${from}) has groups ${JSON.stringify(have)}, a Pike VM search ${JSON.stringify(want)}`
    }
  }

  // The whole input, and its beginning
  for (const [name, anchor] of [
    ['matches', RE2Flags.ANCHOR_BOTH],
    ['lookingAt', RE2Flags.ANCHOR_START]
  ]) {
    m = api.matcher(input)
    const have = m[name]() ? groupsOf(m) : null
    const want = reference(0, anchor)
    if (!same(have, want)) {
      return `${name}() has groups ${JSON.stringify(have)}, an anchored Pike VM search ${JSON.stringify(want)}`
    }
  }

  // exec() is the first match
  const found = api.exec(input)
  if (found === null ? first !== null : first === null || found.index !== first[0]) {
    return `exec() gives ${found === null ? null : found.index}, the first match of a loop ${first === null ? null : first[0]}`
  }

  // The second pass, run on the Pike VM: the same groups, and nothing queued that a search
  // of the same text from the same position does not queue (the search also starts threads
  // at the later positions, and drops those that a match makes pointless)
  if (first !== null) {
    const [start, end] = first
    const search = queued(() => re.doExecuteNFA(spanInput(end), start, RE2Flags.UNANCHORED, 2))
    let have = null
    const pass = queued(() => {
      have = re.doExecuteNFA(spanInput(end), start, RE2Flags.ANCHOR_POS, ncap)
    })
    if (!same(have, first)) {
      return `the Pike VM over the match alone has groups ${JSON.stringify(have)}, the match ${JSON.stringify(first)}`
    }
    if (pass > search) {
      return `the pass for the groups of the match at [${start}, ${end}) queues ${pass} instructions, the search for it ${search}`
    }
  }
  return null
}

export const enginesFuzzer = {
  name: 'engines',
  fields: ['pattern', 'text', 'bytes'],

  generate(random) {
    const lookbehinds = random.chance(0.25)
    return {
      pattern: makePattern(random, { lookbehinds }),
      lookbehinds,
      longest: random.chance(0.2),
      text: makeText(random, { loneSurrogates: true }),
      bytes: makeBytes(random),
      // The DFA start position and the slice, as fractions of the text
      dfaStart: random.next(),
      slice: [random.next(), random.next()]
    }
  },

  check(c) {
    const re = compile(c)
    if (re === null) return null

    const text = c.text
    const textBytes = Utils.stringToUtf8ByteArray(text)
    for (const anchor of ANCHORS) {
      const failure = enginesAgree(re, text, textBytes, anchor)
      if (failure !== null) return `${failure}, on the string`
    }
    const bytes = Uint8Array.from(c.bytes)
    for (const anchor of ANCHORS) {
      const failure = enginesAgree(re, null, bytes, anchor)
      if (failure !== null) return `${failure}, on the bytes`
    }

    const offsets = boundaries(text)
    const pos = offsets[Math.floor(c.dfaStart * offsets.length)]
    for (const budget of DFA_BUDGETS) {
      for (const anchor of ANCHORS) {
        const want = re.doExecuteNFA(MachineInput.fromUTF16(text), pos, anchor, 0) !== null
        const have = new DFA(re.prog, budget).match(MachineInput.fromUTF16(text), pos, anchor)
        if (have !== null && have !== want) {
          return `a DFA with a ${budget}-byte budget gives ${have} from position ${pos}, the Pike VM ${want} (anchor ${anchor})`
        }
      }
    }

    const start = offsets[Math.floor(c.slice[0] * offsets.length)]
    const later = offsets.filter((o) => o >= start)
    const end = later[Math.floor(c.slice[1] * later.length)]
    const part = text.slice(start, end)
    for (const anchor of ANCHORS) {
      const want = runOn(re, () => MachineInput.fromUTF16(part), anchor)
      const have = runOn(re, () => MachineInput.fromUTF16(text, start, end), anchor)
      if (JSON.stringify(have) !== JSON.stringify(want)) {
        return `the slice [${start}, ${end}) gives ${JSON.stringify(have)}, the same text alone ${JSON.stringify(want)} (anchor ${anchor})`
      }
    }

    const fractions = [c.dfaStart, ...c.slice]
    const onString = publicApiAgrees(
      re,
      c.pattern,
      text,
      () => MachineInput.fromUTF16(text),
      (to) => MachineInput.fromUTF16(text, 0, to, text.length),
      text.length,
      fractions
    )
    if (onString !== null) return `${onString}, on the string`
    const onBytes = publicApiAgrees(
      re,
      c.pattern,
      bytes,
      () => MachineInput.fromUTF8(bytes),
      (to) => MachineInput.fromUTF8(bytes, 0, to, bytes.length),
      bytes.length,
      fractions
    )
    if (onBytes !== null) return `${onBytes}, on the bytes`
    return null
  }
}
