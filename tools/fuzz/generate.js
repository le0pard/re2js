// Random patterns and inputs for the fuzzers. Inputs use only characters whose Unicode
// properties have been stable for many versions, so that results cannot differ because two
// engines ship different Unicode tables.

const LITERALS = ['a', 'b', 'c', 'ab', 'x', 'A', 'K', 'k', 's', 'S', '1', ' ', '-', '_']
LITERALS.push('é', 'É', 'β', '本', '😀', '\\n', '\\t', '\\.', '\\*', '\\\\', '\\x41')
LITERALS.push('\\x{1F600}', '\\101', '\\Qa.b\\E')

const CLASSES = ['.', '[ab]', '[^a]', '[a-c]', '[^\\n]', '[a-zA-Z_]', '[é本]', '[^ab😀]', '[a-]']
CLASSES.push('[]a]', '[^]a]', '[[:alpha:]]', '[[:^digit:]]', '[^[:space:]x]', '[\\d\\s]', '[^\\D]')
CLASSES.push(
  '\\d',
  '\\D',
  '\\w',
  '\\W',
  '\\s',
  '\\S',
  '\\pL',
  '\\PL',
  '\\p{Greek}',
  '\\pN',
  '\\p{Lu}'
)
CLASSES.push('\\P{Ll}', '\\p{^Greek}', '[^\\s\\S]')
// Classes whose parsing has had bugs of its own: a "[:" that names no POSIX class, the same
// table several times in one class, case folding of ranges and of tables
CLASSES.push('[[:a]', '[a[:b]', '[[:alpha:][:digit:]_]', '[[:alpha:][:a]', '[\\pL\\pN]')
CLASSES.push('[\\pL\\pL\\PL]', '[^\\pL\\d]', '(?i:[k-s])', '(?i:[B-\\x{1e942}])')
CLASSES.push('(?i:[\\x{100}-\\x{17f}])', '(?i:\\p{Lu})', '(?i:[^k])', '[\\x{10000}-\\x{10ffff}]')

// Groups that match nothing or may be left out. Where the match ends right after one, its
// submatches depend on what follows the match ($, \\b).
const GROUPS = [
  '()',
  '(|a)',
  '(a|)',
  '(?:(a)?)',
  '(a*)',
  '((a)|b)',
  '(a)$',
  '(a)\\b',
  '(a|ab)(c|bcd|)'
]

const ASSERTIONS = ['^', '$', '\\A', '\\z', '\\b', '\\B', '(?m:^)', '(?m:$)']

const FLAGS = ['(?:)', '(?i:a)', '(?i:k)', '(?i:s)', '(?i:é)', '(?s:.)', '(?U:a+)', '(?-s:.)']
FLAGS.push('(?i)', '(?m)', '(?s)', '(?U)')

const LOOKBEHINDS = ['(?<=a)', '(?<!a)', '(?<=ab)', '(?<!b)', '(?<=[ab]+)', '(?<=a.)', '(?<!\\w)']
LOOKBEHINDS.push('(?<=^a*)', '(?<=😀)', '(?<=\\b)', '(?<!(?:a|b)x)')

// Fragments that are often invalid, to compare which patterns are rejected
const JUNK = ['(', ')', '[', '{', '}', '{2}', '*', '\\', '\\8', '\\Z', '\\C', '(?P<n>', '(?<n']
JUNK.push('[z-a]', '\\p{Bogus}', '(?x)', 'x{2,1}', 'x{1001}', '(?i', '(?P=n)', '[[:foo:]]', '\\Q')
JUNK.push('{,2}', '**', '\\p{constructor}', '\\P{toString}') // names inherited by JS objects
JUNK.push('[[:]', '[[:a:]]', '[[:alpha:]', '[[:a][[:alpha:]]', '[a-\\pL]')

const REPEATS = ['*', '+', '?', '{2}', '{1,3}', '{0,2}', '{2,}', '{0}', '{1}', '{3,5}', '{0,1}']
const PATTERN_FLAGS = ['', '', '', '(?i)', '(?s)', '(?m)', '(?U)', '(?ims)']

// A random pattern. |lookbehinds| adds captureless lookbehinds (an re2js extension), |junk|
// adds fragments that are often invalid.
export const makePattern = (random, { lookbehinds = false, junk = false } = {}) => {
  // One in twenty has many groups, one in twenty is a sequence anchored at the start
  if (random.chance(0.05)) return makeManyGroups(random, { lookbehinds })
  if (random.chance(0.05)) return makeAnchoredSequence(random)
  let names = 0
  const atom = (depth) => {
    const r = random.next()
    if (junk && r < 0.03) return random.pick(JUNK)
    if (lookbehinds && r < 0.1) return random.pick(LOOKBEHINDS)
    if (r < 0.6 || depth > 2) {
      return random.pick(
        random.pick([
          LITERALS,
          LITERALS,
          LITERALS,
          CLASSES,
          CLASSES,
          CLASSES,
          ASSERTIONS,
          FLAGS,
          GROUPS
        ])
      )
    }
    if (r < 0.72) return `(?:${sequence(depth + 1)})`
    if (r < 0.88) return `(${sequence(depth + 1)})`
    // Names are unique except, rarely, a repeated one
    const name = names > 0 && random.chance(0.05) ? `n${random.int(names)}` : `n${names++}`
    const open = random.chance(0.5) ? `(?P<${name}>` : `(?<${name}>`
    return `${open}${sequence(depth + 1)})`
  }
  const quantify = (s) => {
    if (random.chance(0.55)) return s
    return s + random.pick(REPEATS) + (random.chance(0.25) ? '?' : '')
  }
  const sequence = (depth) => {
    let s = ''
    for (let n = 1 + random.int(3); n > 0; n--) s += quantify(atom(depth))
    return random.chance(0.3) ? `${s}|${quantify(atom(depth))}` : s
  }
  // A fifth are anchored at the start (often at both ends), which the one-pass engine needs
  const body = random.chance(0.2)
    ? `^(?:${sequence(0)})${random.chance(0.6) ? '$' : ''}`
    : sequence(0)
  return random.pick(PATTERN_FLAGS) + body
}

// A sequence of groups anchored at the start, with no alternative and no repetition, that ends
// in an assertion: a one-pass program whose match can end before the text does, so that what
// the assertion sees depends on the character after the match.
export const makeAnchoredSequence = (random) => {
  const simple = [
    'a',
    'b',
    'ab',
    'x',
    'K',
    '1',
    ' ',
    '-',
    'é',
    '😀',
    '\\d',
    '\\w',
    '\\s',
    '[ab]',
    '[^a]',
    '.'
  ]
  let s = random.pick(['^', '^', '\\A', '(?m)^', '(?i)^'])
  for (let n = random.int(4); n > 0; n--) {
    const piece = random.pick(simple)
    s += random.chance(0.6) ? `(${piece})` : piece
  }
  const end = random.pick(['\\b', '\\B', '$', '(?m:$)', '\\z', '()', ''])
  return s + (random.chance(0.5) ? `(${end})` : end)
}

// A pattern of 17 to 60 groups, one after the other or as alternatives. More than 15 groups
// are more than 32 capture slots, which the Pike VM copies in another way (Machine.copyCaps),
// and many threads with slots of their own.
export const makeManyGroups = (random, { lookbehinds = false } = {}) => {
  const piece = () => {
    const r = random.next()
    const inner =
      lookbehinds && r < 0.1
        ? random.pick(LOOKBEHINDS) + random.pick(LITERALS)
        : random.pick(random.pick([LITERALS, LITERALS, CLASSES, ASSERTIONS]))
    const group = random.chance(0.15) ? `((${inner})|b)` : `(${inner})`
    return random.chance(0.5) ? group : group + random.pick(['?', '*', '+', '{0,2}', '??'])
  }
  const pieces = Array.from({ length: 17 + random.int(44) }, piece)
  const body = random.chance(0.5) ? pieces.join('') : pieces.join('|')
  return random.pick(PATTERN_FLAGS) + (random.chance(0.3) ? `(?:${body})*` : body)
}

// One small piece of a pattern, for the fuzzer that repeats a piece to make large patterns
export const makeAtom = (random, { lookbehinds = false } = {}) => {
  if (lookbehinds && random.chance(0.15)) return random.pick(LOOKBEHINDS)
  const lists = [LITERALS, LITERALS, CLASSES, CLASSES, ASSERTIONS, FLAGS, GROUPS]
  const atom = random.pick(random.pick(lists))
  // "(?i)" and the like would stand before a repetition operator
  if (random.chance(0.6) || /^\(\?[a-zA-Z]+\)$/.test(atom)) return atom
  return atom + random.pick(REPEATS)
}

// What can stand inside a character class
const CLASS_ITEMS = [
  'a',
  'k',
  'é',
  '😀',
  '-',
  '\\]',
  'a-z',
  '0-9',
  '\\d',
  '\\W',
  '\\s',
  '\\pL',
  '\\PL'
]
CLASS_ITEMS.push('\\p{Greek}', '\\pN', '\\p{Lu}', '[:alpha:]', '[:^digit:]', '[:a', '[', ':')
CLASS_ITEMS.push(
  '\\x{100}-\\x{17f}',
  'B-\\x{1e942}',
  '\\x{10000}-\\x{10ffff}',
  '\\x{0}-\\x{10ffff}'
)

export const makeClassItem = (random) => random.pick(CLASS_ITEMS)

export const makeTextPiece = (random) => random.pick(TEXT_PIECES)

const TEXT_PIECES = ['a', 'b', 'c', 'x', 'A', 'K', 'k', 's', 'S', ' ', '_', '1', '-', '.', '\n']
TEXT_PIECES.push('\t', 'é', 'É', 'β', '本', '😀', 'ab', 'K', 'ſ')
const LONE_SURROGATES = ['\ud800', '\udc00']

// Usually short inputs; with probability |long|, thousands of pieces, which the bit-state
// backtracker cannot take, so the Pike VM and the lazy DFA run instead.
const pieceCount = (random, long) =>
  random.chance(long) ? 1000 + random.int(3000) : random.int(14)

// A random string; |loneSurrogates| mixes in unpaired surrogates (invalid UTF-16)
export const makeText = (random, { loneSurrogates = false, long = 0.05 } = {}) => {
  const pieces = loneSurrogates ? [...TEXT_PIECES, ...LONE_SURROGATES] : TEXT_PIECES
  let s = ''
  for (let n = pieceCount(random, long); n > 0; n--) s += random.pick(pieces)
  return s
}

const encoder = new TextEncoder()
const BYTE_PIECES = TEXT_PIECES.map((s) => Array.from(encoder.encode(s)))
// Invalid UTF-8: a stray byte, a lone lead byte, a continuation byte, an encoded surrogate, a
// truncated 4-byte sequence, an overlong newline, a value above U+10FFFF
BYTE_PIECES.push([0xff], [0xc3], [0x80], [0xed, 0xa0, 0x80], [0xf0, 0x9f], [0xe0, 0x80, 0x8a])
BYTE_PIECES.push([0xf4, 0x90, 0x80, 0x80])

// A random byte array, usually not valid UTF-8
export const makeBytes = (random, { long = 0.05 } = {}) => {
  const bytes = []
  for (let n = pieceCount(random, long); n > 0; n--) bytes.push(...random.pick(BYTE_PIECES))
  return bytes
}

// JavaScript (u-mode) syntax whose meaning RE2 shares once translated by translateRegExp
const JS_ATOMS = ['a', 'b', 'ab', 'x', 'é', '本', '😀', '-', ' ', '\\n', '\\t', '.', '[ab]', '[^a]']
JS_ATOMS.push('[a-c]', '[😀é]', '\\w', '\\W', '\\d', '\\D', '\\s', '\\S', '\\b', '\\B', '^', '$')
JS_ATOMS.push('\\p{L}', '\\P{L}', '\\p{Lu}', '\\x41', '\\u0042', '\\u{1F600}', '\\0', '\\cJ', '\\/')
JS_ATOMS.push('\\.', '[\\b]', '[^]', '[]', '(?:)')
// What translateRegExp rewrites to keep the JavaScript meaning: white space, a surrogate pair
JS_ATOMS.push(
  '[\\s,]',
  '[^\\s]',
  '[\\S]',
  '[^a\\S]',
  '\\uD83D\\uDE00',
  '[\\uD83D\\uDE00-\\uD83D\\uDE4F]'
)
const JS_LOOKBEHINDS = [
  '(?<=a)',
  '(?<!a)',
  '(?<=ab)',
  '(?<!b)',
  '(?<=[ab]+)',
  '(?<=a.)',
  '(?<!\\w)'
]
JS_LOOKBEHINDS.push('(?<=^a*)', '(?<=😀)', '(?<=\\b)', '(?<!(?:a|b)x)', '(?<=a|bc)', '(?<!\\d{2})')

// A random JavaScript regular expression source, with lookbehinds in some places
export const makeJsPattern = (random) => {
  let names = 0
  const atom = (depth) => {
    const r = random.next()
    if (r < 0.15) return random.pick(JS_LOOKBEHINDS)
    if (r < 0.6 || depth > 2) return random.pick(JS_ATOMS)
    if (r < 0.75) return `(?:${sequence(depth + 1)})`
    if (r < 0.9) return `(${sequence(depth + 1)})`
    return `(?<g${names++}>${sequence(depth + 1)})`
  }
  const quantify = (s) => {
    if (random.chance(0.55)) return s
    return (
      s + random.pick(['*', '+', '?', '{2}', '{0,2}', '{1,3}']) + (random.chance(0.25) ? '?' : '')
    )
  }
  const sequence = (depth) => {
    let s = ''
    for (let n = 1 + random.int(3); n > 0; n--) s += quantify(atom(depth))
    return random.chance(0.3) ? `${s}|${quantify(atom(depth))}` : s
  }
  return sequence(0)
}

// Inputs without the characters JavaScript and RE2 classify differently: the Kelvin sign and long
// s (\w and \b under the i flag). The white space that only JavaScript's \s matches is here, as
// translateRegExp rewrites \s.
const JS_TEXT_PIECES = ['a', 'b', 'ab', 'x', 'A', 'B', 'é', 'É', '本', '😀', ' ', '-', '\n', '\t']
JS_TEXT_PIECES.push('1', '2', '/', '\0', '\v', '\xa0', '\u{3000}', '\u{feff}')
// The line terminators that only JavaScript has: translateRegExp rewrites "." for them, but with
// the m flag "^" and "$" still differ there
const JS_LINE_TERMINATORS = ['\r', '\r\n', '\u{2028}', '\u{2029}']

export const makeJsText = (random, { lineTerminators = false } = {}) => {
  const pieces = lineTerminators ? [...JS_TEXT_PIECES, ...JS_LINE_TERMINATORS] : JS_TEXT_PIECES
  let s = ''
  for (let n = random.int(12); n > 0; n--) s += random.pick(pieces)
  return s
}
