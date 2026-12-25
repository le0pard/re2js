import { expect, describe, it } from 'vitest'
import { RE2Flags } from '../RE2Flags.js'
import { RE2JSSyntaxException } from '../exceptions.js'
import { Parser } from '../Parser.js'
import { RE2JS } from '../index.js'
import { Regexp } from '../Regexp.js'
import { Unicode } from '../Unicode.js'
import { dumpRegexp, mkCharClass } from '../__utils__/parser.js'
import { isUpper } from '../__utils__/unicode.js'

describe('.parse', () => {
  const cases = [
    ['a', 'lit{a}'],
    ['a.', 'cat{lit{a}dot{}}'],
    ['a.b', 'cat{lit{a}dot{}lit{b}}'],
    ['ab', 'str{ab}'],
    ['a.b.c', 'cat{lit{a}dot{}lit{b}dot{}lit{c}}'],
    ['abc', 'str{abc}'],
    ['a|^', 'alt{lit{a}bol{}}'],
    ['a|b', 'cc{0x61-0x62}'],
    ['(a)', 'cap{lit{a}}'],
    ['(a)|b', 'alt{cap{lit{a}}lit{b}}'],
    ['a*', 'star{lit{a}}'],
    ['a+', 'plus{lit{a}}'],
    ['a?', 'que{lit{a}}'],
    ['a{2}', 'rep{2,2 lit{a}}'],
    ['a{2,3}', 'rep{2,3 lit{a}}'],
    ['a{2,}', 'rep{2,-1 lit{a}}'],
    ['a*?', 'nstar{lit{a}}'],
    ['a+?', 'nplus{lit{a}}'],
    ['a??', 'nque{lit{a}}'],
    ['a{2}?', 'nrep{2,2 lit{a}}'],
    ['a{2,3}?', 'nrep{2,3 lit{a}}'],
    ['a{2,}?', 'nrep{2,-1 lit{a}}'],
    // Malformed { } are treated as literals.
    ['x{1001', 'str{x{1001}'],
    ['x{9876543210', 'str{x{9876543210}'],
    ['x{9876543210,', 'str{x{9876543210,}'],
    ['x{2,1', 'str{x{2,1}'],
    ['x{1,9876543210', 'str{x{1,9876543210}'],
    // A literal { is not a repetition operator, so one may follow it (as in Go)
    ['{+', 'plus{lit{{}}'],
    ['a{{2}', 'cat{lit{a}rep{2,2 lit{{}}}'],
    ['x{*?', 'cat{lit{x}nstar{lit{{}}}'],
    ['{{0}', 'rep{0,0 lit{{}}'],
    ['', 'emp{}'],
    ['|', 'emp{}'], // alt{emp{}emp{}} but got factored
    ['|x|', 'alt{emp{}lit{x}emp{}}'],
    ['.', 'dot{}'],
    ['^', 'bol{}'],
    ['$', 'eol{}'],
    ['\\|', 'lit{|}'],
    ['\\(', 'lit{(}'],
    ['\\)', 'lit{)}'],
    ['\\*', 'lit{*}'],
    ['\\+', 'lit{+}'],
    ['\\?', 'lit{?}'],
    ['{', 'lit{{}'],
    ['}', 'lit{}}'],
    ['\\.', 'lit{.}'],
    ['\\^', 'lit{^}'],
    ['\\$', 'lit{$}'],
    ['\\\\', 'lit{\\}'],
    ['[ace]', 'cc{0x61 0x63 0x65}'],
    ['[abc]', 'cc{0x61-0x63}'],
    ['[a-z]', 'cc{0x61-0x7a}'],
    ['[a]', 'lit{a}'],
    ['\\-', 'lit{-}'],
    ['-', 'lit{-}'],
    ['\\_', 'lit{_}'],
    ['abc', 'str{abc}'],
    ['abc|def', 'alt{str{abc}str{def}}'],
    ['abc|def|ghi', 'alt{str{abc}str{def}str{ghi}}'],

    // Posix and Perl extensions
    ['[[:lower:]]', 'cc{0x61-0x7a}'],
    ['[a-z]', 'cc{0x61-0x7a}'],
    ['[^[:lower:]]', 'cc{0x0-0x60 0x7b-0x10ffff}'],
    ['[[:^lower:]]', 'cc{0x0-0x60 0x7b-0x10ffff}'],
    ['(?i)[[:lower:]]', 'cc{0x41-0x5a 0x61-0x7a 0x17f 0x212a}'],
    ['(?i)[a-z]', 'cc{0x41-0x5a 0x61-0x7a 0x17f 0x212a}'],
    ['(?i)[^[:lower:]]', 'cc{0x0-0x40 0x5b-0x60 0x7b-0x17e 0x180-0x2129 0x212b-0x10ffff}'],
    ['(?i)[[:^lower:]]', 'cc{0x0-0x40 0x5b-0x60 0x7b-0x17e 0x180-0x2129 0x212b-0x10ffff}'],
    ['\\d', 'cc{0x30-0x39}'],
    ['\\D', 'cc{0x0-0x2f 0x3a-0x10ffff}'],
    ['\\s', 'cc{0x9-0xa 0xc-0xd 0x20}'],
    ['\\S', 'cc{0x0-0x8 0xb 0xe-0x1f 0x21-0x10ffff}'],
    ['\\w', 'cc{0x30-0x39 0x41-0x5a 0x5f 0x61-0x7a}'],
    ['\\W', 'cc{0x0-0x2f 0x3a-0x40 0x5b-0x5e 0x60 0x7b-0x10ffff}'],
    ['(?i)\\w', 'cc{0x30-0x39 0x41-0x5a 0x5f 0x61-0x7a 0x17f 0x212a}'],
    ['(?i)\\W', 'cc{0x0-0x2f 0x3a-0x40 0x5b-0x5e 0x60 0x7b-0x17e 0x180-0x2129 0x212b-0x10ffff}'],
    ['[^\\\\]', 'cc{0x0-0x5b 0x5d-0x10ffff}'],
    //  ["\\C", "byte{}"],  // probably never

    // Unicode, negatives, and a double negative.
    ['\\p{Ascii}', 'cc{0x0-0x7f}'],
    ['\\P{Ascii}', 'cc{0x80-0x10ffff}'],
    ['\\p{^Ascii}', 'cc{0x80-0x10ffff}'],
    ['\\P{^Ascii}', 'cc{0x0-0x7f}'],
    ['\\p{Braille}', 'cc{0x2800-0x28ff}'],
    ['\\P{Braille}', 'cc{0x0-0x27ff 0x2900-0x10ffff}'],
    ['\\p{^Braille}', 'cc{0x0-0x27ff 0x2900-0x10ffff}'],
    ['\\P{^Braille}', 'cc{0x2800-0x28ff}'],
    ['\\pZ', 'cc{0x20 0xa0 0x1680 0x2000-0x200a 0x2028-0x2029 0x202f 0x205f 0x3000}'],
    ['[\\p{Braille}]', 'cc{0x2800-0x28ff}'],
    ['[\\P{Braille}]', 'cc{0x0-0x27ff 0x2900-0x10ffff}'],
    ['[\\p{^Braille}]', 'cc{0x0-0x27ff 0x2900-0x10ffff}'],
    ['[\\P{^Braille}]', 'cc{0x2800-0x28ff}'],
    ['[\\pZ]', 'cc{0x20 0xa0 0x1680 0x2000-0x200a 0x2028-0x2029 0x202f 0x205f 0x3000}'],
    ['\\p{Lu}', mkCharClass((r) => isUpper(r))],
    ['[\\p{Lu}]', mkCharClass((r) => isUpper(r))],
    [
      '(?i)[\\p{Lu}]',
      mkCharClass((r) => {
        if (isUpper(r)) {
          return true
        }

        for (let c = Unicode.simpleFold(r); c !== r; c = Unicode.simpleFold(c)) {
          if (isUpper(c)) {
            return true
          }
        }
        return false
      })
    ],
    ['\\p{Any}', 'dot{}'],
    ['\\p{^Any}', 'cc{}'],

    // Hex, octal.
    ['[\\012-\\234]\\141', 'cat{cc{0xa-0x9c}lit{a}}'],
    ['[\\x{41}-\\x7a]\\x61', 'cat{cc{0x41-0x7a}lit{a}}'],

    // More interesting regular expressions.
    ['a{,2}', 'str{a{,2}}'],
    ['\\.\\^\\$\\\\', 'str{.^$\\}'],
    ['[a-zABC]', 'cc{0x41-0x43 0x61-0x7a}'],
    ['[^a]', 'cc{0x0-0x60 0x62-0x10ffff}'],
    ['[α-ε☺]', 'cc{0x3b1-0x3b5 0x263a}'], // utf-8
    ['a*{', 'cat{star{lit{a}}lit{{}}'],

    // Test precedences
    ['(?:ab)*', 'star{str{ab}}'],
    ['(ab)*', 'star{cap{str{ab}}}'],
    ['ab|cd', 'alt{str{ab}str{cd}}'],
    ['a(b|c)d', 'cat{lit{a}cap{cc{0x62-0x63}}lit{d}}'],

    // Test flattening.
    ['(?:a)', 'lit{a}'],
    ['(?:ab)(?:cd)', 'str{abcd}'],
    ['(?:a+b+)(?:c+d+)', 'cat{plus{lit{a}}plus{lit{b}}plus{lit{c}}plus{lit{d}}}'],
    ['(?:a+|b+)|(?:c+|d+)', 'alt{plus{lit{a}}plus{lit{b}}plus{lit{c}}plus{lit{d}}}'],
    ['(?:a|b)|(?:c|d)', 'cc{0x61-0x64}'],
    ['a|.', 'dot{}'],
    ['.|a', 'dot{}'],
    ['(?:[abc]|A|Z|hello|world)', 'alt{cc{0x41 0x5a 0x61-0x63}str{hello}str{world}}'],
    ['(?:[abc]|A|Z)', 'cc{0x41 0x5a 0x61-0x63}'],

    // Test Perl quoted literals
    ['\\Q+|*?{[\\E', 'str{+|*?{[}'],
    ['\\Q+\\E+', 'plus{lit{+}}'],
    ['\\Qab\\E+', 'cat{lit{a}plus{lit{b}}}'],
    ['\\Q\\\\E', 'lit{\\}'],
    ['\\Q\\\\\\E', 'str{\\\\}'],

    // Test Perl \A and \z
    ['(?m)^', 'bol{}'],
    ['(?m)$', 'eol{}'],
    ['(?-m)^', 'bot{}'],
    ['(?-m)$', 'eot{}'],
    ['(?m)\\A', 'bot{}'],
    ['(?m)\\z', 'eot{\\z}'],
    ['(?-m)\\A', 'bot{}'],
    ['(?-m)\\z', 'eot{\\z}'],

    // Test named captures
    ['(?P<name>a)', 'cap{name:lit{a}}'],
    ['(?<name>a)', 'cap{name:lit{a}}'],
    ['(?P<baz>f{0,10})(?P<bag>b{0,10})', 'cat{cap{baz:rep{0,10 lit{f}}}cap{bag:rep{0,10 lit{b}}}}'],
    ['(?<baz>f{0,10})(?<bag>b{0,10})', 'cat{cap{baz:rep{0,10 lit{f}}}cap{bag:rep{0,10 lit{b}}}}'],

    // Case-folded literals
    ['[Aa]', 'litfold{A}'],
    ['[\\x{100}\\x{101}]', 'litfold{Ā}'],
    ['[Δδ]', 'litfold{Δ}'],

    // Strings
    ['abcde', 'str{abcde}'],
    ['[Aa][Bb]cd', 'cat{strfold{AB}str{cd}}'],

    // Factoring.
    [
      'abc|abd|aef|bcx|bcy',
      'alt{cat{lit{a}alt{cat{lit{b}cc{0x63-0x64}}str{ef}}}cat{str{bc}cc{0x78-0x79}}}'
    ],
    [
      'ax+y|ax+z|ay+w',
      'cat{lit{a}alt{cat{plus{lit{x}}lit{y}}cat{plus{lit{x}}lit{z}}cat{plus{lit{y}}lit{w}}}}'
    ],

    // Bug fixes.

    ['(?:.)', 'dot{}'],
    ['(?:x|(?:xa))', 'cat{lit{x}alt{emp{}lit{a}}}'],
    ['(?:.|(?:.a))', 'cat{dot{}alt{emp{}lit{a}}}'],
    ['(?:A(?:A|a))', 'cat{lit{A}litfold{A}}'],
    ['(?:A|a)', 'litfold{A}'],
    ['A|(?:A|a)', 'litfold{A}'],
    ['(?s).', 'dot{}'],
    ['(?-s).', 'dnl{}'],
    ['(?:(?:^).)', 'cat{bol{}dot{}}'],
    ['(?-s)(?:(?:^).)', 'cat{bol{}dnl{}}'],
    ['[\\x00-\\x{10FFFF}]', 'dot{}'],
    ['[^\\x00-\\x{10FFFF}]', 'cc{}'],
    ['(?:[a][a-])', 'cat{lit{a}cc{0x2d 0x61}}'],
    ['[\\s\\S]a', 'cat{cc{0x0-0x10ffff}lit{a}}'],
    // A case-sensitive and a case-folded literal are not a common prefix (Regexp.equals
    // compares FoldCase, as Go's Regexp.Equal does).
    ['(?:A\\d|(?i:a))', 'alt{cat{lit{A}cc{0x30-0x39}}litfold{A}}'],
    ['(?:(?i:a)\\d|A)', 'alt{cat{litfold{A}cc{0x30-0x39}}lit{A}}'],
    ['(?:A|(?i:a)b)', 'alt{lit{A}cat{litfold{A}lit{b}}}'],
    ['(?:[Aa]x|(?i:a)y)', 'cat{litfold{A}cc{0x78-0x79}}'],

    // RE2 prefix_tests
    ['abc|abd', 'cat{str{ab}cc{0x63-0x64}}'],
    ['a(?:b)c|abd', 'cat{str{ab}cc{0x63-0x64}}'],
    [
      'abc|abd|aef|bcx|bcy',
      'alt{cat{lit{a}alt{cat{lit{b}cc{0x63-0x64}}str{ef}}}cat{str{bc}cc{0x78-0x79}}}'
    ],
    ['abc|x|abd', 'alt{str{abc}lit{x}str{abd}}'],
    ['(?i)abc|ABD', 'cat{strfold{AB}cc{0x43-0x44 0x63-0x64}}'],
    ['[ab]c|[ab]d', 'cat{cc{0x61-0x62}cc{0x63-0x64}}'],
    ['.c|.d', 'cat{dot{}cc{0x63-0x64}}'],
    ['x{2}|x{2}[0-9]', 'cat{rep{2,2 lit{x}}alt{emp{}cc{0x30-0x39}}}'],
    ['x{2}y|x{2}[0-9]y', 'cat{rep{2,2 lit{x}}alt{lit{y}cat{cc{0x30-0x39}lit{y}}}}'],
    ['a.*?c|a.*?b', 'cat{lit{a}alt{cat{nstar{dot{}}lit{c}}cat{nstar{dot{}}lit{b}}}}'],
    // RE2 issue 467 (fixed there in December 2023): a case-folded literal merged into a class
    // that already holds the rune must still add the other case. These four factor alike.
    ['0A|0[aA]', 'cat{lit{0}cc{0x41 0x61}}'],
    ['0a|0[aA]', 'cat{lit{0}cc{0x41 0x61}}'],
    ['0[aA]|0A', 'cat{lit{0}cc{0x41 0x61}}'],
    ['0[aA]|0a', 'cat{lit{0}cc{0x41 0x61}}'],

    // Valid repetitions
    ['((((((((((x{2}){2}){2}){2}){2}){2}){2}){2}){2}))', null],
    ['((((((((((x{1}){2}){2}){2}){2}){2}){2}){2}){2}){2})', null],

    // Valid nesting (Go has 999 here; groups nest at most Parser.MAX_GROUP_DEPTH deep)
    [
      `${[...new Array(250)].map(() => '(').join('')}${[...new Array(250)].map(() => ')').join('')}`,
      null
    ],
    [
      `${[...new Array(250)].map(() => '(?:').join('')}${[...new Array(250)].map(() => ')*').join('')}`,
      null
    ],
    [`(${[...new Array(12345)].map(() => '|').join('')})`, 'cap{emp{}}'] // not nested at all
  ]

  const flags = RE2Flags.MATCH_NL | RE2Flags.PERL_X | RE2Flags.UNICODE_GROUPS

  it.each(cases)('input %p returns %p', (input, expected) => {
    const re = Parser.parse(input, flags)
    let parsedRe = null
    expect(() => (parsedRe = dumpRegexp(re))).not.toThrow()
    if (expected !== null) {
      expect(parsedRe).toEqual(expected)
    }
  })
})

describe('fold cases', () => {
  const cases = [
    ['AbCdE', 'strfold{ABCDE}'],
    ['[Aa]', 'litfold{A}'],
    ['a', 'litfold{A}'],
    // 0x17F is an old English long s (looks like an f) and folds to s.
    // 0x212A is the Kelvin symbol and folds to k.
    ['A[F-g]', 'cat{litfold{A}cc{0x41-0x7a 0x17f 0x212a}}'], // [Aa][A-z...]
    ['[[:upper:]]', 'cc{0x41-0x5a 0x61-0x7a 0x17f 0x212a}'],
    ['[[:lower:]]', 'cc{0x41-0x5a 0x61-0x7a 0x17f 0x212a}']
  ]

  it.each(cases)('input %p expected %p', (input, expected) => {
    const re = Parser.parse(input, RE2Flags.FOLD_CASE)
    expect(dumpRegexp(re)).toEqual(expected)
  })
})

describe('literal cases', () => {
  const cases = [['(|)^$.[*+?]{5,10},\\', 'str{(|)^$.[*+?]{5,10},\\}']]

  it.each(cases)('input %p expected %p', (input, expected) => {
    const re = Parser.parse(input, RE2Flags.LITERAL)
    expect(dumpRegexp(re)).toEqual(expected)
  })
})

describe('match new line cases', () => {
  const cases = [
    ['.', 'dot{}'],
    ['\n', 'lit{\n}'],
    ['[^a]', 'cc{0x0-0x60 0x62-0x10ffff}'],
    ['[a\\n]', 'cc{0xa 0x61}']
  ]

  it.each(cases)('input %p expected %p', (input, expected) => {
    const re = Parser.parse(input, RE2Flags.MATCH_NL)
    expect(dumpRegexp(re)).toEqual(expected)
  })
})

describe('no match new line cases', () => {
  const cases = [
    ['.', 'dnl{}'],
    ['\n', 'lit{\n}'],
    ['[^a]', 'cc{0x0-0x9 0xb-0x60 0x62-0x10ffff}'],
    ['[a\\n]', 'cc{0xa 0x61}']
  ]

  it.each(cases)('input %p expected %p', (input, expected) => {
    const re = Parser.parse(input, 0)
    expect(dumpRegexp(re)).toEqual(expected)
  })
})

describe('invalid regexp cases', () => {
  // Go's invalidRegexps (regexp/syntax/parse_test.go), in its order. Its four invalid UTF-8
  // patterns ("\xff", "[\xff]", ...) have no counterpart: a JS pattern is a UTF-16 string.
  it.each([
    ['('],
    [')'],
    ['(a'],
    ['a)'],
    ['(a))'],
    ['(a|b|'],
    ['a|b|)'],
    ['(a|b|))'],
    ['(a|b'],
    ['a|b)'],
    ['(a|b))'],
    ['[a-z'],
    ['([a-z)'],
    ['[a-z)'],
    ['([a-z]))'],
    ['x{1001}'],
    ['x{9876543210}'],
    ['x{2,1}'],
    ['x{1,9876543210}'],
    ['(?P<name>a'],
    ['(?P<name>'],
    ['(?P<name'],
    ['(?P<x y>a)'],
    ['(?P<>a)'],
    ['(?<name>a'],
    ['(?<name>'],
    ['(?<name'],
    ['(?<x y>a)'],
    ['(?<>a)'],
    ['[a-Z]'],
    ['(?i)[a-Z]'],
    ['\\Q\\E*'],
    ['a{100000}'],
    ['a{100000,}'],
    // Group names may not be repeated
    ['(?P<foo>bar)(?P<foo>baz)'],
    ['(?P<foo>bar)(?<foo>baz)'],
    ['(?<foo>bar)(?P<foo>baz)'],
    ['(?<foo>bar)(?<foo>baz)'],
    ['\\x'], // https://github.com/google/re2j/issues/103
    ['\\xv'], // https://github.com/google/re2j/issues/103
    ["^[a-z0-9\\–\\-'‘’]+$"],
    ['[\\”\\“]"'],
    ['[\\<\\>\\{\\}\\[\\]\\|\\”\\%\\~\\#]'],
    ['((g{2,32}|q){1,32})'], // too many repetitions, because 32*32 = 1024 > 1000
    ['((((((((((x{2}){2}){2}){2}){2}){2}){2}){2}){2}){2})'], // too much repetition
    [
      `${[...new Array(1000)].map(() => '(').join('')}${[...new Array(1000)].map(() => ')').join('')}`
    ], // too deep
    [
      `${[...new Array(1000)].map(() => '(?:').join('')}${[...new Array(1000)].map(() => ')*').join('')}`
    ], // too deep
    [`(${[...new Array(1000)].map(() => '(xx?)').join('')}){1000}`], // too long
    [`${[...new Array(1000)].map(() => '(xx?){1000}').join('')}`], // too long
    [`${[...new Array(27000)].map(() => '\\pL').join('')}`] // too many runes
  ])('invalid %p raise error', (input) => {
    const parsed = (flags) => () => Parser.parse(input, flags)
    expect(parsed(RE2Flags.PERL)).toThrow(RE2JSSyntaxException)
    expect(parsed(RE2Flags.POSIX)).toThrow(RE2JSSyntaxException)
  })

  it.each([
    ['[a-b-c]'],
    ['\\Qabc\\E'],
    ['\\Q*+?{[\\E'],
    ['\\Q\\\\E'],
    ['\\Q\\\\\\E'],
    ['\\Q\\\\\\\\E'],
    ['\\Q\\\\\\\\\\E'],
    ['(?:a)'],
    ['(?P<name>a)'],
    ['(?<name>a)']
  ])('valid %p only for perl mode', (input) => {
    const parsed = (flags) => () => Parser.parse(input, flags)
    expect(parsed(RE2Flags.PERL)).not.toThrow()
    expect(parsed(RE2Flags.POSIX)).toThrow(RE2JSSyntaxException)
  })

  it.each([['a++'], ['a**'], ['a?*'], ['a+*'], ['a{1}*'], ['.{1}{2}.{3}']])(
    'valid %p only for posix mode',
    (input) => {
      const parsed = (flags) => () => Parser.parse(input, flags)
      expect(parsed(RE2Flags.PERL)).toThrow(RE2JSSyntaxException)
      expect(parsed(RE2Flags.POSIX)).not.toThrow()
    }
  )
})

describe('lookbehinds cases', () => {
  const cases = [
    ['ab(?<=cde)', 'cat{str{ab}plb{str{cde}}}'],
    ['ab(?<!cde)', 'cat{str{ab}nlb{str{cde}}}'],
    ['ab(?<=c(?<=d)e)', 'cat{str{ab}plb{cat{lit{c}plb{lit{d}}lit{e}}}}'],
    ['ab(?<=c(?<!d)e)', 'cat{str{ab}plb{cat{lit{c}nlb{lit{d}}lit{e}}}}']
  ]

  it.each(cases)('input %p expected %p', (input, expected) => {
    const re = Parser.parse(input, RE2Flags.LOOKBEHIND)
    expect(dumpRegexp(re)).toEqual(expected)
  })
})

describe('invalid lookbehind AST cases', () => {
  it.each([['(?<=(a))b'], ['(?<!(a))b'], ['(?<=(?P<name>a))b'], ['(?<=a(?:b(c)))']])(
    'invalid capture %p raises error during AST parse',
    (input) => {
      const flags = RE2Flags.PERL_X | RE2Flags.LOOKBEHIND
      expect(() => Parser.parse(input, flags)).toThrow('invalid capture in lookbehind')
    }
  )
})

describe('.equals', () => {
  const cases = [
    ['abc', 'abc', RE2Flags.POSIX, true],
    ['abc', 'def', RE2Flags.POSIX, false],
    ['(abc)', '(a)(b)(c)', RE2Flags.POSIX, false],
    ['a|$', 'a|$', RE2Flags.POSIX, true],
    ['abc|def', 'def|abc', RE2Flags.POSIX, false],
    ['a?', 'b?', RE2Flags.POSIX, false],
    ['a?', 'a?', RE2Flags.POSIX, true],
    ['a{1,3}', 'a{1,3}', RE2Flags.POSIX, true],
    ['a{2,3}', 'a{1,3}', RE2Flags.POSIX, false],
    ['^((?P<foo>what)a)$', '^((?P<foo>what)a)$', RE2Flags.PERL, true],
    ['^((?P<foo>what)a)$', '^((?P<bar>what)a)$', RE2Flags.PERL, false],
    ['A', '(?i:a)', RE2Flags.PERL, false],
    ['(?i:a)', '[Aa]', RE2Flags.PERL, true],
    ['(?i:[a-c])', '[A-Ca-c]', RE2Flags.PERL, false]
  ]

  it.each(cases)('input %p and %p with flags %p expected %p', (a, b, flags, expected) => {
    const ra = Parser.parse(a, flags)
    const rb = Parser.parse(b, flags)

    expect(ra.equals(rb)).toEqual(expected)
  })
})

describe('large AST flat structures', () => {
  it('should not exceed call stack size on massive alternations', () => {
    // Generate a massive alternation: "a|a|a|a|a..." 100,000 times.
    // 10,000 is safely within RE2's MAX_SIZE limit, but high enough
    // to easily crash V8's function argument limits if the spread operator (...args) is used.
    const massiveAlternation = new Array(10000).fill('a').join('|')

    // If the spread operator is still in Parser.js -> collapse(), this will throw:
    // "RangeError: Maximum call stack size exceeded"
    expect(() => {
      Parser.parse(massiveAlternation, RE2Flags.PERL)
    }).not.toThrow()
  })

  it('should not exceed call stack size on massive concatenations', () => {
    // Generate a massive concatenation: "(a)(a)(a)..." 100,000 times
    const massiveConcat = new Array(10000).fill('(a)').join('')

    expect(() => {
      Parser.parse(massiveConcat, RE2Flags.PERL)
    }).not.toThrow()
  })
})

// GHSA-frmr-2xh4-93x3. The pattern chooses how deep these trees nest, and the JS call stack is
// small, fixed and different in every engine and caller, so none of that nesting may be kept on
// it. A stack overflow cannot be provoked portably (the same pattern passes with a larger
// stack), so the tests count instead how deeply the functions that walk the tree are nested in
// themselves: not at all.
describe('nesting chosen by the pattern', () => {
  const WATCHED = [
    [Parser.prototype, ['factor', 'collapse', 'calcSize', 'calcHeight', 'repeatIsValid']],
    [Parser, ['hasCapture']],
    [Regexp.prototype, ['maxCap', 'equals']]
  ]

  // Runs fn and returns, for every watched function, the deepest it was nested in itself:
  // 0 if it was not called, 1 if it never called itself, directly or through another function.
  const selfNesting = (fn) => {
    const deepest = {}
    const restore = []
    for (const [owner, names] of WATCHED) {
      for (const name of names) {
        const original = owner[name]
        let depth = 0
        deepest[name] = 0
        owner[name] = function (...args) {
          depth++
          deepest[name] = Math.max(deepest[name], depth)
          try {
            return original.apply(this, args)
          } finally {
            depth--
          }
        }
        restore.push(() => {
          owner[name] = original
        })
      }
    }
    try {
      fn()
    } finally {
      restore.forEach((undo) => undo())
    }
    return deepest
  }

  const FLAGS = RE2Flags.PERL | RE2Flags.LOOKBEHIND
  const nest = (open, core, close, depth) => open.repeat(depth) + core + close.repeat(depth)
  // One level of factoring per dot: .(.(.(...[xy])))
  const dots = (k) => `${'.'.repeat(k)}x|${'.'.repeat(k)}y`
  // One level of factoring per alternative: a(b|a(b|a(b|...)))
  const increasing = (n) => Array.from({ length: n }, (_, i) => `${'a'.repeat(i + 1)}b`).join('|')

  const parseError = (pattern) => {
    try {
      Parser.parse(pattern, FLAGS)
    } catch (e) {
      return e
    }
    return null
  }

  describe('valid patterns at the nesting limit are walked without recursion', () => {
    // Groups nest at most 250 deep (Parser.MAX_GROUP_DEPTH); with three or four levels of
    // the tree per group these patterns are still as high as the height limit allows.
    const deepAlternation = nest('(?:a|b', 'c', ')*', 240)
    // [name, pattern, the watched functions the pattern is there for]
    const cases = [
      ['common leading regexp, 999 levels', dots(999), ['factor', 'calcHeight']],
      [
        'common leading repeat, 990 levels',
        `${'[ab]{2}'.repeat(990)}x|${'[ab]{2}'.repeat(990)}y`,
        ['factor', 'repeatIsValid']
      ],
      ['common literal prefix, 400 levels', increasing(400), ['factor', 'calcHeight']],
      ['capture groups, 250 levels', nest('(', 'a', ')', 250), []],
      [
        'repeated captures of alternations, 1000 levels',
        nest('(a|b', 'c', ')*', 250),
        ['factor', 'calcHeight']
      ],
      [
        'alternations and concatenations, 500 levels',
        nest('(?:a|b', 'c', ')', 250),
        ['factor', 'calcHeight']
      ],
      ['lookbehinds, 750 levels', nest('(?<=a|b', 'c', ')', 250), ['hasCapture', 'calcHeight']],
      ['repeat count over a deep tree', `(?:${deepAlternation}){2}`, ['repeatIsValid']],
      [
        // the product of the repeat counts makes the parser track the size from 139 nodes on
        'size tracking that starts over a deep tree',
        `x{10}y{10}z{10}w{10}${nest('(?:a|b', 'c', ')*', 249)}`,
        ['calcSize']
      ],
      [
        'equal deep leading regexps',
        `(?:${deepAlternation})*x|(?:${deepAlternation})*y`,
        ['factor', 'equals']
      ]
    ]

    it.each(cases)('%s', (_name, pattern, exercised) => {
      let re = null
      const deepest = selfNesting(() => {
        re = Parser.parse(pattern, FLAGS)
        // RE2.compile asks for the number of groups; equals() is what factoring compares with.
        re.maxCap()
        re.equals(Parser.parse(pattern, FLAGS))
      })

      expect(re).not.toBeNull()
      for (const [name, depth] of Object.entries(deepest)) {
        expect(depth, name).toBeLessThanOrEqual(1)
      }
      for (const name of ['collapse', 'maxCap', 'equals', ...exercised]) {
        expect(deepest[name], name).toBe(1)
      }
    })

    it('exercises every watched function', () => {
      const exercised = new Set(['collapse', 'maxCap', 'equals', ...cases.flatMap((c) => c[2])])
      expect([...exercised].sort()).toEqual(WATCHED.flatMap(([, names]) => names).sort())
    })

    it('keeps the factored form', () => {
      expect(dumpRegexp(Parser.parse(dots(3), FLAGS))).toEqual(
        'cat{dnl{}cat{dnl{}cat{dnl{}cc{0x78-0x79}}}}'
      )
      expect(dumpRegexp(Parser.parse(increasing(3), FLAGS))).toEqual(
        'cat{lit{a}alt{lit{b}cat{lit{a}alt{lit{b}str{ab}}}}}'
      )
    })
  })

  describe('factoring deeper than MAX_HEIGHT is a syntax error, not a stack overflow', () => {
    const cases = [
      ['common leading regexp, 5 KB', dots(2500)],
      ['common leading regexp, 40 KB', dots(20000)],
      ['common leading class', `${'[ab]'.repeat(3000)}x|${'[ab]'.repeat(3000)}(y)|q`],
      ['common literal prefix', increasing(1100)],
      ['inside a group', `q(?:${dots(1000)})*`]
    ]

    it.each(cases)('%s', (_name, pattern) => {
      let error = null
      const deepest = selfNesting(() => {
        error = parseError(pattern)
      })

      expect(error).toBeInstanceOf(RE2JSSyntaxException)
      expect(error.message).toEqual(`error parsing regexp: ${Parser.ERR_NESTING_DEPTH}`)
      for (const [name, depth] of Object.entries(deepest)) {
        expect(depth, name).toBeLessThanOrEqual(1)
      }
    })

    it('rejects exactly the patterns whose factored form is too high', () => {
      // dots(k) factors into k nested concatenations over [xy]: height k + 1
      expect(Parser.MAX_HEIGHT).toBe(1000)
      expect(parseError(dots(999))).toBeNull()
      expect(parseError(dots(1000))).toBeInstanceOf(RE2JSSyntaxException)
    })

    it('stops factoring at the limit instead of at the end of the pattern', () => {
      // Every level removes the leading dot of both alternatives. Factoring all the levels
      // before the height is checked would cost time quadratic in the pattern (as in Go).
      const removals = (k) => {
        const original = Parser.prototype.removeLeadingRegexp
        let calls = 0
        Parser.prototype.removeLeadingRegexp = function (...args) {
          calls++
          return original.apply(this, args)
        }
        try {
          expect(parseError(dots(k))).toBeInstanceOf(RE2JSSyntaxException)
        } finally {
          Parser.prototype.removeLeadingRegexp = original
        }
        return calls
      }

      expect(removals(5000)).toBe(2 * Parser.MAX_HEIGHT)
      expect(removals(20000)).toBe(2 * Parser.MAX_HEIGHT)
    })
  })
})

// Factoring removes one prefix per level from every alternative that is left. Go measures each
// of them again after every removal, so a level costs the size of what it leaves and factoring
// costs that once per level: seconds for a valid pattern of a megabyte. Here a removal costs
// what it removes. Durations differ between machines, so the tests count the work instead.
describe('cost of factoring', () => {
  const nest = (open, core, close, depth) => open.repeat(depth) + core + close.repeat(depth)

  // The number of times the size or the height of a regexp is measured while factor runs
  const measuredInFactor = (pattern) => {
    const { factor, calcSize, calcHeight } = Parser.prototype
    let inFactor = 0
    let measured = 0
    Parser.prototype.factor = function (...args) {
      inFactor++
      try {
        return factor.apply(this, args)
      } finally {
        inFactor--
      }
    }
    for (const [name, original] of [
      ['calcSize', calcSize],
      ['calcHeight', calcHeight]
    ]) {
      Parser.prototype[name] = function (...args) {
        if (inFactor > 0) measured++
        return original.apply(this, args)
      }
    }
    try {
      Parser.parse(pattern, RE2Flags.PERL)
    } finally {
      Object.assign(Parser.prototype, { factor, calcSize, calcHeight })
    }
    return measured
  }

  it('does not measure the alternatives again after each removed prefix', () => {
    // 10 alternatives share 300 dots: 300 levels, each removes a dot from all of them. The
    // heights are tracked from 1000 regexps on, that is before the first alternative ends.
    const shared = (levels) =>
      Array.from({ length: 10 }, (_, i) => `${'.'.repeat(levels)}x${i}`).join('|')
    expect(measuredInFactor(shared(300))).toBe(0)
    expect(measuredInFactor(shared(900))).toBe(0)
  })

  it('still applies the height limit to what the alternatives contain', () => {
    // T = (a|b(a|b(...)*)*)* with k groups is 4k high, and .Tx|.Ty factors into
    // cat{dot alt{cat{T x} cat{T y}}}: height 4k + 3
    const tree = (k) => nest('(a|b', 'c', ')*', k)
    const pattern = (k) => `.${tree(k)}x|.${tree(k)}y`
    expect(() => Parser.parse(pattern(249), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(pattern(250), RE2Flags.PERL)).toThrow(Parser.ERR_NESTING_DEPTH)
    // (250 groups are allowed; it is the height that is over)
    expect(() => Parser.parse(tree(250), RE2Flags.PERL)).not.toThrow()
  })

  it('still applies the size limit to what the alternatives contain', () => {
    // Two alternatives of n * 1000 instructions each, under the limit one by one
    const blocks = (c, n) => `${c}{1000}`.repeat(n)
    for (const prefix of ['.', 'ab']) {
      const pattern = (n) => `${prefix}${blocks('x', n)}|${prefix}${blocks('y', n)}`
      expect(() => Parser.parse(pattern(699), RE2Flags.PERL)).not.toThrow()
      expect(() => Parser.parse(pattern(700), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
    }
  })

  it('shortens a literal without copying what is left of it', () => {
    const parser = new Parser('', RE2Flags.PERL)
    const literal = new Regexp(Regexp.Op.LITERAL)
    literal.runes = [0x61, 0x62, 0x63, 0x64]

    expect(parser.removeLeadingString(literal, 1)).toBe(literal)
    expect(Array.from(literal.runes)).toEqual([0x62, 0x63, 0x64])
    const storage = literal.runes.buffer

    expect(parser.removeLeadingString(literal, 2)).toBe(literal)
    expect(Array.from(literal.runes)).toEqual([0x64])
    expect(literal.runes.buffer).toBe(storage)
    expect(literal.op).toBe(Regexp.Op.LITERAL)

    parser.removeLeadingString(literal, 1)
    expect(literal.runes).toHaveLength(0)
    expect(literal.op).toBe(Regexp.Op.EMPTY_MATCH)
  })

  it('shortens a concatenation without copying what is left of it', () => {
    const parser = new Parser('', RE2Flags.PERL)
    const concat = Parser.parse('.a.b.', RE2Flags.PERL)
    const storage = concat.subs

    expect(parser.removeLeadingRegexp(concat, true)).toBe(concat)
    expect(dumpRegexp(concat)).toEqual('cat{lit{a}dnl{}lit{b}dnl{}}')
    expect(concat.subs).toBe(storage)

    expect(parser.removeLeadingString(concat, 1)).toBe(concat)
    expect(dumpRegexp(concat)).toEqual('cat{dnl{}lit{b}dnl{}}')
    expect(concat.subs).toBe(storage)
  })

  it.each([
    ['dots', '.'],
    ['classes', '[ab]'],
    ['literals between dots', 'a.']
  ])('copies no more than the length of the pattern: %s', (_name, piece) => {
    // piece x|piece piece x|...: a level per alternative, each removes a piece from all the
    // alternatives that are left. Copying the rest of them was cubic in their number.
    const pattern = Array.from({ length: 200 }, (_, i) => `${piece.repeat(i + 1)}x`).join('|')
    const { slice } = Array.prototype
    let copied = 0
    Array.prototype.slice = function (...args) {
      const result = slice.apply(this, args)
      copied += result.length
      return result
    }
    try {
      Parser.parse(pattern, RE2Flags.PERL)
    } finally {
      Array.prototype.slice = slice
    }
    expect(copied).toBeLessThan(4 * pattern.length)
  })

  it('keeps a shortened literal usable by the rest of the parser', () => {
    // The literal left after factoring is appended to (maybeConcat), merged into a class
    // (round 3) and compared (round 2 of an enclosing alternation).
    const cases = [
      ['abcd|abef', 'cat{str{ab}alt{str{cd}str{ef}}}'],
      ['abc|abd', 'cat{str{ab}cc{0x63-0x64}}'],
      ['(?:abc|abd)e|(?:abc|abd)f', 'cat{str{ab}cat{cc{0x63-0x64}cc{0x65-0x66}}}'],
      ['(?i:abc|abd)', 'cat{strfold{AB}cc{0x43-0x44 0x63-0x64}}']
    ]
    for (const [pattern, expected] of cases) {
      expect(dumpRegexp(Parser.parse(pattern, RE2Flags.PERL))).toEqual(expected)
    }
  })
})

describe('Regexp.equals order', () => {
  // Counts the regexps equals() looks at. Factoring calls it on every pair of neighbouring
  // alternatives, so it has to stop at the first difference, reading from the left.
  const compared = (a, b) => {
    const { sameNode } = Regexp
    let calls = 0
    Regexp.sameNode = (x, y) => {
      calls++
      return sameNode(x, y)
    }
    try {
      return [Parser.parse(a, RE2Flags.PERL).equals(Parser.parse(b, RE2Flags.PERL)), calls]
    } finally {
      Regexp.sameNode = sameNode
    }
  }
  const run = '.\\d'.repeat(300) // 600 subexpressions

  it('stops at a difference in the first subexpression', () => {
    // the concatenations, then their first subexpressions
    expect(compared(`[ab]${run}`, `[cd]${run}`)).toEqual([false, 2])
    expect(compared(`(?:[ab]${run})*z`, `(?:[cd]${run})*z`)).toEqual([false, 4])
  })

  it('compares from left to right up to a difference in the last subexpression', () => {
    expect(compared(`${run}[ab]`, `${run}[cd]`)).toEqual([false, 602])
  })

  it('compares every regexp once when they are equal', () => {
    expect(compared(`${run}[ab]`, `${run}[ab]`)).toEqual([true, 602])
  })

  it('does not look into subexpressions when their number differs', () => {
    expect(compared(`${run}[ab]`, `${run}`)).toEqual([false, 1])
  })
})

// The parser records the size of the regexps it has measured and adds the records up. A record
// must not outlive the regexp it describes: nodes are recycled through a free list.
describe('size limit and recycled nodes', () => {
  const blocks = (c, n) => `${c}{1000}`.repeat(n) // n * 1000 instructions

  it('counts what a recycled node holds now, not what it held before', () => {
    // Factoring frees the second [ab]{2} (size 2) and builds the alternation of the two
    // suffixes in the same node. Each suffix is under the limit, the alternation is not.
    const pattern = (n) => `[ab]{2}${blocks('x', n)}|[ab]{2}${blocks('y', n)}`
    expect(() => Parser.parse(pattern(699), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(pattern(700), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
    expect(() => Parser.parse(pattern(1300), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)

    const six = Array.from(
      { length: 6 },
      (_, i) => `[ab]{2}${blocks(String.fromCharCode(0x68 + i), 1300)}`
    ).join('|')
    expect(() => Parser.parse(six, RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
  })

  it('does not count a freed regexp into the node that replaces it', () => {
    // 1,200,020 instructions, under the limit. The node of a freed 600,000-instruction
    // alternative is recycled as a small one further on; its old size must not be added.
    const big = (c1, c2) => `(?:${blocks(c1, 300)}|${blocks(c2, 300)})`
    const pattern = `(?:x${big('b', 'c')}|x${big('d', 'e')}|y(?:f|gg)|y(?:h|ii)|y(?:j|kk))`
    expect(() => Parser.parse(pattern, RE2Flags.PERL)).not.toThrow()
  })
})

// The parser measures a regexp once and then answers from its record; the size of a regexp is
// the sum of the recorded sizes of its subexpressions. A record that outlives a change of the
// regexp it describes makes the size limit wrong, in either direction. See Parser.forget().
describe('size limit and literals that grow', () => {
  // (?:aaa...a.){1000} takes 1000 * (length + 1) instructions
  const repeated = (length) => `(?:${'a'.repeat(length)}.){1000}`
  // Two repeats of 1000 make the parser record sizes from the start (and take 2000 themselves)
  const TRACKED = 'y{1000}y{1000}'

  it('has the limit this test assumes', () => {
    expect(Parser.MAX_SIZE).toBe(1398101)
  })

  it('counts a literal at its full length when sizes are recorded from the start', () => {
    // The literal is measured when its first rune is pushed; the rest is appended afterwards.
    expect(() => Parser.parse(TRACKED + repeated(1395), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(TRACKED + repeated(1396), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
    expect(() => Parser.parse(TRACKED + repeated(10000), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
  })

  it('applies the same limit when sizes are recorded only from the repeat on', () => {
    expect(() => Parser.parse(repeated(1397), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(repeated(1398), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
    expect(() => Parser.parse(repeated(10000), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
  })

  it('counts every literal of the repeated expression', () => {
    const two = (length) => `(?:${'a'.repeat(length)}.${'b'.repeat(length)}.){1000}`
    expect(() => Parser.parse(TRACKED + two(697), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(TRACKED + two(698), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
    expect(() => Parser.parse(TRACKED + two(5000), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
  })

  it('counts a literal that comes out of a group and is then appended to', () => {
    // (?:aaa) is pushed again as one literal of several runes, and b is appended to it
    const grouped = (length) => `(?:(?:${'a'.repeat(length)})b.){1000}`
    expect(() => Parser.parse(TRACKED + grouped(1394), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(TRACKED + grouped(1395), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
    expect(() => Parser.parse(TRACKED + grouped(10000), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
  })

  it('counts case-insensitive literals the same way', () => {
    const folded = (length) => `(?i:(?:${'k'.repeat(length)}.){1000})`
    expect(() => Parser.parse(TRACKED + folded(1395), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(TRACKED + folded(1396), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
  })

  it('refuses to compile what the parser used to let through', () => {
    // 10 KB that compiled into 10,003,002 instructions
    expect(() => RE2JS.compile(TRACKED + repeated(10000))).toThrow(RE2JSSyntaxException)
  })
})

describe('recorded sizes and heights', () => {
  // Parses pattern with sizes recorded from the first regexp on, and returns the records of
  // the regexps of the result that differ from a fresh measurement of the same regexps.
  const staleRecords = (pattern, flags = RE2Flags.PERL | RE2Flags.LOOKBEHIND) => {
    const parser = new Parser(pattern, flags)
    parser.size = new Map()
    const re = parser.parseInternal()

    const fresh = new Parser('', flags)
    fresh.calcSize(re)
    fresh.calcHeight(re)
    const stale = []
    for (const [node, size] of fresh.size) {
      if (parser.size.has(node) && parser.size.get(node) !== size) {
        stale.push(`size ${parser.size.get(node)}, is ${size}: ${dumpRegexp(node)}`)
      }
    }
    for (const [node, height] of fresh.height) {
      if (parser.height !== null && parser.height.has(node) && parser.height.get(node) !== height) {
        stale.push(`height ${parser.height.get(node)}, is ${height}: ${dumpRegexp(node)}`)
      }
    }
    // the result itself is always measured: it is the last regexp pushed
    if (parser.size.get(re) !== fresh.size.get(re)) {
      stale.push(`result: size ${parser.size.get(re)}, is ${fresh.size.get(re)}`)
    }
    return stale
  }
  // More regexps than MAX_HEIGHT, so that heights are recorded too
  const PAD = 'q.'.repeat(520)

  it.each([
    ['a literal that grows', 'abcdef'],
    ['a literal that grows next to other regexps', 'c(ab).a(ab)(?i:a)K[ab]$\\Qa.b\\Eaab'],
    ['a literal that grows inside a repeat', '(?:abc.){3}(?:de)*'],
    ['a literal out of a group that is appended to', '(?:abc)de(?:fg)h.'],
    ['literals with different case folding', '(?i:ab)cd(?i)ef'],
    ['a literal prefix removed from literals', 'abcd|abef|abgh'],
    ['a literal prefix removed from concatenations', 'abc.x|abd.y|abe*'],
    ['a literal prefix removed one rune per level', 'ab|aab|aaab|aaaab'],
    ['a leading regexp removed from concatenations', '..x|..y|.z'],
    ['a recycled leading regexp', '[ab]{2}x{9}|[ab]{2}y{9}|[ab]{2}z'],
    ['hoisted alternations and concatenations', '(?:a|bc|(?:d|ef))(?:gh(?:ij))|k'],
    ['classes merged from literals', 'a|b|c|[d-f]|.'],
    ['empty alternatives', 'ab|ab|abc||'],
    ['groups, captures and lookbehinds', '(a)(?:(b)|(?<=cd)e)(?<!f)g'],
    ['a regexp pushed again by the groups around it', '(?:(?:(?:a.b)))(?:(?:(c|d.)))((e))'],
    ['a concatenation that grows through groups', '(?:(?:(?:a.)b.)(c).)d.(?:e.(?:f.(?:g*)))'],
    [
      'hoisted concatenations that hold groups and empty regexps',
      '(?:(?:ab|ac)d)(?:(?:)(?:x(?:)y))(?:(?:(a))b.)'
    ],
    ['captures and lookbehinds around groups', '((?:(?:ab|a.)))(?<=(?:(?:x.y)))(?<!(?:p|qq))'],
    ['found by fuzzing', 'aa*(?i:a)b|(a)aabAb?(ab)'],
    [
      'found by fuzzing, nested',
      '(?:.(?:ab).ba(?:abcabc|abc|abcabcb\\dx{2,3}(?:abc)|abcxyz$é\\b)*xyza{2})*(a)a.{3}aba{2}'
    ]
  ])('are those of the regexps as they ended up: %s', (_name, pattern) => {
    expect(staleRecords(pattern)).toEqual([])
    expect(staleRecords(PAD + pattern)).toEqual([])
    // as alternatives that begin alike, next to a third one
    expect(staleRecords(`w(?:${pattern})x|w(?:${pattern})y|${PAD}`)).toEqual([])
  })

  it('are those of the regexps as they ended up, for random patterns', () => {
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
    const atoms = [
      'a',
      'a',
      'b',
      'ab',
      'abc',
      'aab',
      'A',
      '.',
      '[ab]',
      '\\d',
      '(?i:ab)',
      'a*',
      'b?'
    ]
    atoms.push(
      '[ab]{2}',
      '.{3}',
      'a{2}',
      '$',
      '(a)',
      '(ab)',
      '(?:ab)',
      '(?:)',
      'x{2,3}',
      '(?:ab|cd)'
    )
    const sequence = (depth) => {
      let s = ''
      for (let n = Math.floor(random() * 6); n > 0; n--) {
        s += depth > 0 && random() < 0.15 ? group(depth - 1) : pick(atoms)
      }
      return s
    }
    const alternation = (depth) => {
      const shared = random() < 0.6 ? sequence(0) : ''
      const parts = []
      for (let n = 1 + Math.floor(random() * 5); n > 0; n--) {
        parts.push((random() < 0.7 ? shared : '') + sequence(depth))
      }
      return parts.join('|')
    }
    const group = (depth) =>
      `${pick(['(?:', '(', '(?i:', '(?<='])}${alternation(depth)})${pick(['', '', '*', '?', '{2}'])}`

    let parsed = 0
    for (let i = 0; i < 3000; i++) {
      const pattern = (i % 4 === 0 ? PAD : '') + alternation(3)
      let stale
      try {
        stale = staleRecords(pattern)
      } catch (e) {
        // an invalid pattern, for example a capture inside a lookbehind
        expect(e).toBeInstanceOf(RE2JSSyntaxException)
        continue
      }
      parsed++
      expect(stale, pattern).toEqual([])
    }
    expect(parsed).toBeGreaterThan(1500)
  })
})

// Every closing parenthesis pushes the regexp of its group again, up to three times (the
// concatenation, the alternation and the group itself are the same regexp when the group holds
// nothing else). Go measures a regexp again on every push; n nested groups around n pieces then
// cost n * n, and non-capturing groups add no height, so the nesting limit does not bound n.
// A regexp that is on record is right (see Parser.forget) and is not measured again.
describe('groups around a regexp that is already measured', () => {
  // Counts how often the records are consulted
  class CountingMap extends Map {
    constructor() {
      super()
      this.reads = 0
    }

    get(key) {
      this.reads++
      return super.get(key)
    }

    has(key) {
      this.reads++
      return super.has(key)
    }
  }

  // The lookups of recorded sizes and heights made while parsing pattern
  const recordReads = (pattern) => {
    const parser = new Parser(pattern, RE2Flags.PERL)
    parser.size = new CountingMap()
    parser.height = new CountingMap()
    parser.parseInternal()
    return parser.size.reads + parser.height.reads
  }
  const nest = (open, core, close, depth) => open.repeat(depth) + core + close.repeat(depth)
  const blocks = (n) => 'x{1000}'.repeat(n) // n * 1000 instructions
  const TRACKED = 'y{1000}y{1000}' // sizes are recorded from the start; 2000 instructions

  it.each([
    ['a concatenation', (pieces) => 'a.'.repeat(pieces)],
    ['an alternation', (pieces) => 'a.|b.|'.repeat(pieces / 2)],
    ['character classes', (pieces) => '[ab][cd]'.repeat(pieces / 2)],
    ['repeats', (pieces) => 'x{2}y{2}'.repeat(pieces / 2)]
  ])('costs the same per group whatever the group holds: %s', (_name, content) => {
    // lookups added by 100 more levels of (?: ... ), for contents of two sizes
    const perHundredGroups = (pieces) =>
      recordReads(nest('(?:', content(pieces), ')', 200)) -
      recordReads(nest('(?:', content(pieces), ')', 100))

    // (both contents have more than MAX_HEIGHT regexps, so heights are recorded in both)
    const small = perHundredGroups(1200)
    expect(perHundredGroups(4800)).toBe(small)
    // a few lookups per group, not one per piece
    expect(small).toBeLessThan(100 * 20)
  })

  it('parses nested groups into the regexp of a single group', () => {
    const single = Parser.parse(`(?:${'a.'.repeat(50)})`, RE2Flags.PERL)
    const nested = Parser.parse(nest('(?:', 'a.'.repeat(50), ')', 250), RE2Flags.PERL)
    expect(dumpRegexp(nested)).toEqual(dumpRegexp(single))
  })

  it('measures a group that turns its opening parenthesis into a capture', () => {
    // The node of ( is on record as one instruction; as a capture it takes 2 more than
    // what it holds: 2000 + 2 + n * 1000 instructions against a limit of 1,398,101
    expect(() => Parser.parse(`${TRACKED}(${blocks(1396)})`, RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(`${TRACKED}(${blocks(1397)})`, RE2Flags.PERL)).toThrow(
      Parser.ERR_LARGE
    )
    // three captures: 2000 + 6 + n * 1000
    expect(() => Parser.parse(`${TRACKED}(((${blocks(1396)})))`, RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(`${TRACKED}(((${blocks(1397)})))`, RE2Flags.PERL)).toThrow(
      Parser.ERR_LARGE
    )
  })

  it('measures a group that turns its opening parenthesis into a lookbehind', () => {
    const flags = RE2Flags.PERL | RE2Flags.LOOKBEHIND
    expect(() => Parser.parse(`${TRACKED}(?<=${blocks(1396)})`, flags)).not.toThrow()
    expect(() => Parser.parse(`${TRACKED}(?<=${blocks(1397)})`, flags)).toThrow(Parser.ERR_LARGE)
    expect(() => Parser.parse(`${TRACKED}(?<!${blocks(1397)})`, flags)).toThrow(Parser.ERR_LARGE)
  })

  it('applies the size limit the same through any number of enclosing groups', () => {
    const grouped = (n) => TRACKED + nest('(?:', `(${blocks(n)})`, ')', 249)
    expect(() => Parser.parse(grouped(1396), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(grouped(1397), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
  })

  it('applies the height limit the same through any number of enclosing groups', () => {
    // 50 captures around ...x|...y, which factors into one level per dot: as high as asked
    const tall = (height) => {
      const dots = '.'.repeat(height - 51)
      return nest('(', `${dots}x|${dots}y`, ')', 50)
    }
    const grouped = (height) => nest('(?:', tall(height), ')', 200)
    expect(() => Parser.parse(grouped(1000), RE2Flags.PERL)).not.toThrow()
    expect(() => Parser.parse(grouped(1001), RE2Flags.PERL)).toThrow(Parser.ERR_NESTING_DEPTH)
  })
})

// A group that adds a piece to the concatenation of the group inside it makes the parser build
// a new, longer concatenation at every level. Go then measures the new one from all of its
// pieces, every level again: quadratic in the depth, and the depth of non-capturing groups has
// no limit. Here the new concatenation is measured from the parts it is built from.
describe('concatenations that grow through nested groups', () => {
  class CountingMap extends Map {
    constructor() {
      super()
      this.reads = 0
    }

    get(key) {
      this.reads++
      return super.get(key)
    }

    has(key) {
      this.reads++
      return super.has(key)
    }
  }

  // The lookups of recorded sizes and heights made while parsing pattern
  const recordReads = (pattern) => {
    const parser = new Parser(pattern, RE2Flags.PERL)
    parser.size = new CountingMap()
    parser.height = new CountingMap()
    parser.parseInternal()
    return parser.size.reads + parser.height.reads
  }
  const nest = (open, core, close, depth) => open.repeat(depth) + core + close.repeat(depth)
  const blocks = (c, n) => `${c}{1000}`.repeat(n) // n * 1000 instructions
  const TRACKED = 'y{1000}y{1000}' // sizes are recorded from the start; 2000 instructions

  it.each([
    [
      'on the right: (?:(?:(?:a.)b.)b.)',
      (levels) => `${'(?:'.repeat(levels)}a.${'b.)'.repeat(levels)}`
    ],
    [
      'on the left: a.(?:a.(?:a.(?:z)))',
      (levels) => `${'a.(?:'.repeat(levels)}z${')'.repeat(levels)}`
    ],
    [
      'on both sides: a.(?:a.(?:z)b.)b.',
      (levels) => `${'a.(?:'.repeat(levels)}z${')b.'.repeat(levels)}`
    ]
  ])('costs the same per level however long the concatenation is: %s', (_name, pattern) => {
    // More regexps than MAX_HEIGHT in front, so that heights are recorded from the start
    const pad = 'q.'.repeat(520)
    // lookups added by 50 more levels, early and late in the growth
    const first = recordReads(pad + pattern(100)) - recordReads(pad + pattern(50))
    const later = recordReads(pad + pattern(250)) - recordReads(pad + pattern(200))
    expect(later).toBe(first)
    // a few lookups per level, not one per piece
    expect(first).toBeLessThan(50 * 100)
  })

  it('builds the same regexp as without the groups', () => {
    const flat = dumpRegexp(Parser.parse(`a.${'b.'.repeat(250)}`, RE2Flags.PERL))
    const left = `${'(?:'.repeat(250)}a.${'b.)'.repeat(250)}`
    expect(dumpRegexp(Parser.parse(left, RE2Flags.PERL))).toEqual(flat)
    const right = `a.${'b.(?:'.repeat(249)}b.${')'.repeat(249)}`
    expect(dumpRegexp(Parser.parse(right, RE2Flags.PERL))).toEqual(flat)
  })

  it('adds up the sizes of the parts exactly', () => {
    // 2000 + (700 + n) * 1000 instructions against a limit of 1,398,101
    const left = (n) => `${TRACKED}(?:(?:${blocks('x', 700)})${blocks('w', n)})`
    const right = (n) => `${TRACKED}${blocks('w', n)}(?:${blocks('x', 350)}(?:${blocks('v', 350)}))`
    const three = (n) =>
      `${TRACKED}(?:(?:(?:${blocks('x', 400)})${blocks('w', 300)})${blocks('v', n)})`
    for (const pattern of [left, right, three]) {
      expect(() => Parser.parse(pattern(696), RE2Flags.PERL)).not.toThrow()
      expect(() => Parser.parse(pattern(697), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
    }
  })

  it('takes the height of the highest part, and no level for a hoisted concatenation', () => {
    // 50 captures around ...x|...y, which factors into one level per dot: as high as asked.
    // The concatenation around it adds one level, however many groups it was built through.
    const tall = (height) => {
      const dots = '.'.repeat(height - 51)
      return nest('(', `${dots}x|${dots}y`, ')', 50)
    }
    const left = (h) => `(?:(?:${tall(h)}a.)b.)c.`
    const right = (h) => `a.(?:b.(?:c.${tall(h)}))`
    const deep = (h) => `${'(?:'.repeat(200)}${tall(h)}${'b.)'.repeat(200)}`
    for (const pattern of [left, right, deep]) {
      expect(() => Parser.parse(pattern(999), RE2Flags.PERL)).not.toThrow()
      expect(() => Parser.parse(pattern(1000), RE2Flags.PERL)).toThrow(Parser.ERR_NESTING_DEPTH)
    }
  })
})

// The rune limit bounds the runes held by the regexp tree. A regexp is pushed again when the
// group around it closes; its runes are counted when it is first pushed, not every time.
describe('rune count', () => {
  const numRunes = (pattern) => {
    const parser = new Parser(pattern, RE2Flags.PERL)
    parser.parseInternal()
    return parser.numRunes
  }
  const nest = (open, core, close, depth) => open.repeat(depth) + core + close.repeat(depth)

  // Runs fn with the rune limit lowered to max
  const withMaxRunes = (max, fn) => {
    const original = Parser.MAX_RUNES
    Parser.MAX_RUNES = max
    try {
      fn()
    } finally {
      Parser.MAX_RUNES = original
    }
  }

  it('is the number of runes of a literal, whatever groups are around it', () => {
    expect(numRunes('a'.repeat(4000))).toBe(4000)
    expect(numRunes(nest('(?:', 'a'.repeat(4000), ')', 250))).toBe(4000)
    expect(numRunes(nest('(', 'a'.repeat(100), ')', 250))).toBe(100)
    expect(numRunes(`(?:(?:abc)de|(?:fg))h`)).toBe(8)
  })

  it('does not reject a small literal inside many groups', () => {
    // counted on each of the three pushes of every group, these 50,000 runes came to
    // 37.5 million, more than MAX_RUNES (33,554,432)
    const pattern = nest('(?:', 'a'.repeat(50000), ')', 250)
    expect(() => Parser.parse(pattern, RE2Flags.PERL)).not.toThrow()
    expect(RE2JS.compile(pattern).matches('a'.repeat(50000))).toBe(true)
  })

  it('counts a class once as well', () => {
    const plain = numRunes('[a-cx-z][d-f]')
    expect(plain).toBe(6)
    expect(numRunes(nest('(?:', '[a-cx-z][d-f]', ')', 250))).toBe(plain)
    expect(numRunes(`(?:(?:[a-cx-z])(?:[d-f]))`)).toBe(plain)
  })

  it('still applies the limit to the runes of the pattern', () => {
    withMaxRunes(100, () => {
      expect(() => Parser.parse('a'.repeat(100), RE2Flags.PERL)).not.toThrow()
      expect(() => Parser.parse('a'.repeat(101), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
      // 100 runes inside 50 groups are still 100 runes
      expect(() => Parser.parse(nest('(?:', 'a'.repeat(100), ')', 50), RE2Flags.PERL)).not.toThrow()
      expect(() => Parser.parse(nest('(?:', 'a'.repeat(101), ')', 50), RE2Flags.PERL)).toThrow(
        Parser.ERR_LARGE
      )
      // 51 classes of one range each: 102 runes
      expect(() => Parser.parse('[a-c]'.repeat(50), RE2Flags.PERL)).not.toThrow()
      expect(() => Parser.parse('[a-c]'.repeat(51), RE2Flags.PERL)).toThrow(Parser.ERR_LARGE)
    })
  })
})

// Every level of grouping makes the parser go over what the groups inside it have built (it
// hoists their concatenations and alternations and factors the alternations again), so the
// work is levels x contents and the levels have to be bounded. Go and RE2 do not bound them;
// PCRE2 and the Rust regex crate do, at the same 250. See Parser.MAX_GROUP_DEPTH.
describe('group nesting limit', () => {
  const FLAGS = RE2Flags.PERL | RE2Flags.LOOKBEHIND
  const nest = (open, core, close, depth) => open.repeat(depth) + core + close.repeat(depth)
  const parseError = (pattern) => {
    try {
      Parser.parse(pattern, FLAGS)
    } catch (e) {
      return e
    }
    return null
  }
  const tooDeep = (pattern) => {
    const error = parseError(pattern)
    expect(error).toBeInstanceOf(RE2JSSyntaxException)
    expect(error.message).toEqual(`error parsing regexp: ${Parser.ERR_NESTING_DEPTH}`)
  }

  it('is 250 levels', () => {
    expect(Parser.MAX_GROUP_DEPTH).toBe(250)
  })

  it.each([
    ['capturing groups', '(', 'a'],
    ['non-capturing groups', '(?:', 'a'],
    ['flag groups', '(?i:', 'a'],
    ['positive lookbehinds', '(?<=', 'a'],
    ['negative lookbehinds', '(?<!', 'a']
  ])('allows 250 nested %s and rejects 251', (_name, open, core) => {
    expect(parseError(nest(open, core, ')', 250))).toBeNull()
    tooDeep(nest(open, core, ')', 251))
    tooDeep(nest(open, core, ')', 100000))
  })

  it('counts groups of different kinds together', () => {
    // 60 captures around 70 non-capturing groups around 60 flag groups around 60 lookbehinds
    const mixed = (lookbehinds) =>
      nest(
        '(',
        nest('(?:', nest('(?i:', nest('(?<=', 'a', ')', lookbehinds), ')', 60), ')', 70),
        ')',
        60
      )
    expect(parseError(mixed(60))).toBeNull()
    tooDeep(mixed(61))
    // a named group as the 251st
    expect(parseError(nest('(', '(?P<n>a)', ')', 249))).toBeNull()
    tooDeep(nest('(', '(?P<n>a)', ')', 250))
  })

  it('counts the groups that are open, not the groups of the pattern', () => {
    expect(parseError('(a)'.repeat(5000))).toBeNull()
    expect(parseError(nest('(?:', 'a', ')', 250).repeat(40))).toBeNull()
    // two nests of 249 side by side inside one group: never more than 250 open
    expect(parseError(`(${nest('(?:', 'a', ')', 249)}|${nest('(?:', 'b', ')', 249)})`)).toBeNull()
    tooDeep(`(${nest('(?:', 'a', ')', 249)}|${nest('(?:', 'b', ')', 250)})`)
  })

  it('does not count what only looks like a group', () => {
    expect(parseError(`${'(?i)'.repeat(1000)}a`)).toBeNull() // flags without a group
    expect(parseError('\\('.repeat(1000))).toBeNull()
    expect(parseError('[(]'.repeat(1000))).toBeNull()
    expect(parseError(`\\Q${'('.repeat(1000)}\\E`)).toBeNull()
  })

  it('rejects the pattern at the parenthesis that goes too deep', () => {
    // what follows is not looked at: a** is an error of its own
    tooDeep(`${'('.repeat(251)}a**`)
    expect(parseError(`${'('.repeat(250)}a**`).message).toContain(Parser.ERR_INVALID_REPEAT_OP)
  })

  it('bounds the patterns that cost levels x contents', () => {
    // one more alternative, or one more piece, per level
    const alternation = (levels) => `${'(?:'.repeat(levels)}q.${'|w.)'.repeat(levels)}`
    const concatenation = (levels) => `${'a.(?:'.repeat(levels)}z${')'.repeat(levels)}`
    for (const pattern of [alternation, concatenation]) {
      expect(parseError(pattern(250))).toBeNull()
      tooDeep(pattern(251))
      tooDeep(pattern(50000))
    }
  })

  it('applies to compile and to sets', () => {
    expect(() => RE2JS.compile(nest('(', 'a', ')', 251))).toThrow(RE2JSSyntaxException)
    expect(RE2JS.compile(nest('(', 'a', ')', 250)).matches('a')).toBe(true)
    expect(() => RE2JS.compile(nest('(?<=', 'a', ')', 251), RE2JS.LOOKBEHINDS)).toThrow(
      RE2JSSyntaxException
    )
  })
})

describe('Flag interactions and rewinding', () => {
  it('should parse \\p correctly when PERL_X is disabled but UNICODE_GROUPS is enabled', () => {
    // If the rewind bug is present, the parser will fail to recognize \p{Any}
    // because the cursor doesn't rewind properly after checking for Perl extensions.
    const re = Parser.parse('\\p{Any}', RE2Flags.UNICODE_GROUPS)
    expect(dumpRegexp(re)).toEqual('dot{}')
  })

  it('should throw on unhandled alphanumeric escapes without PERL_X', () => {
    // \A is a Perl extension. Without PERL_X, escaping an alphanumeric character
    // is strictly an invalid escape sequence in RE2, not a fallback to a literal.
    expect(() => {
      Parser.parse('\\A', RE2Flags.UNICODE_GROUPS)
    }).toThrow('error parsing regexp: invalid escape sequence: `\\A`')
  })
})

describe('Octal Escape Parsing Fixes', () => {
  it('single non-zero digit octal escapes throw error (backreferences unsupported)', () => {
    // In RE2, \1 through \7 must be followed by at least one more octal digit.
    // If they are dangling, they throw an error to prevent backreference confusion.
    expect(() => Parser.parse('\\1', RE2Flags.PERL_X)).toThrow(
      'error parsing regexp: invalid escape sequence: `\\1`'
    )
    expect(() => Parser.parse('\\7', RE2Flags.PERL_X)).toThrow(
      'error parsing regexp: invalid escape sequence: `\\7`'
    )
  })

  it('multi-digit octal escapes within bounds', () => {
    // \40 is space (32)
    let re = Parser.parse('\\40', RE2Flags.PERL_X)
    expect(re.runes[0]).toBe(32)

    // \377 is 255
    re = Parser.parse('\\377', RE2Flags.PERL_X)
    expect(re.runes[0]).toBe(255)
  })

  it('octal escapes can exceed 255 (Go Parity)', () => {
    // \400 evaluates to 4*64 + 0*8 + 0*1 = 256 in Go.
    // It does not artificially stop at \40.
    const re = Parser.parse('\\400', RE2Flags.PERL_X)

    expect(re.op).toBe(Regexp.Op.LITERAL)
    expect(re.runes).toEqual([256]) // 256 is U+0100 (Ā)
  })

  it('non-octal digits terminate the escape sequence', () => {
    // \60 is '0' (48). '8' is not an octal digit.
    // Result should be '0' (from \60) followed by the literal '8'
    const re = Parser.parse('\\608', RE2Flags.PERL_X)

    expect(re.op).toBe(Regexp.Op.LITERAL)
    expect(Array.from(re.runes)).toEqual([48, 56]) // 48 is '0', 56 is '8'
  })

  it('complex concatenation with octals', () => {
    // \11 is 9, \12 is 10, \13 is 11
    const re = Parser.parse('\\11\\12\\13', RE2Flags.PERL_X)

    expect(re.op).toBe(Regexp.Op.LITERAL)
    expect(Array.from(re.runes)).toEqual([9, 10, 11])
  })
})

describe('Parser - Lookbehinds', () => {
  it('parses positive and negative lookbehinds into PLB and NLB nodes', () => {
    const re = Parser.parse('(?<=a)(?<!b)c', RE2Flags.LOOKBEHIND | RE2Flags.PERL_X)

    // The top level is a CONCAT of 3 things: PLB, NLB, LITERAL
    expect(re.op).toBe(Regexp.Op.CONCAT)
    expect(re.subs.length).toBe(3)

    // Positive Lookbehind
    expect(re.subs[0].op).toBe(Regexp.Op.PLB)
    expect(re.subs[0].lb).toBe(1)
    expect(re.subs[0].subs[0].op).toBe(Regexp.Op.LITERAL) // 'a'

    // Negative Lookbehind
    expect(re.subs[1].op).toBe(Regexp.Op.NLB)
    expect(re.subs[1].lb).toBe(-2)
    expect(re.subs[1].subs[0].op).toBe(Regexp.Op.LITERAL) // 'b'

    // Literal
    expect(re.subs[2].op).toBe(Regexp.Op.LITERAL) // 'c'
  })

  it('inherits flags correctly into lookbehind sub-expressions', () => {
    // Because of our re.flags = this.flags fix, the inner literal should
    // respect the CASE_INSENSITIVE flag applied at the top level
    const re = Parser.parse('(?<=a)', RE2Flags.LOOKBEHIND | RE2Flags.FOLD_CASE)

    expect(re.op).toBe(Regexp.Op.PLB)
    const innerLiteral = re.subs[0]
    expect(innerLiteral.op).toBe(Regexp.Op.LITERAL)
    // FOLD_CASE flag should be perfectly preserved inside the lookbehind
    expect((innerLiteral.flags & RE2Flags.FOLD_CASE) !== 0).toBe(true)
  })

  it('calculates AST size properly for lookbehinds to prevent OOM', () => {
    const parser = new Parser('(?<=a)', RE2Flags.LOOKBEHIND)
    const re = parser.parseInternal()

    // Size of PLB = 4 + size(a) = 4 + 1 = 5: what the compiler emits around the subexpression
    expect(parser.calcSize(re)).toBe(5)

    const parserNested = new Parser('(?<=(?<!a))', RE2Flags.LOOKBEHIND)
    const reNested = parserNested.parseInternal()

    // Size of PLB = 4 + size(NLB) = 4 + (4 + size(a)) = 9
    expect(parserNested.calcSize(reNested)).toBe(9)
  })
})

// At a "[:" inside a class Go, RE2 and re2j look for ":]" in the whole rest of the pattern.
// When there is none, each of those searches runs to the end and the "[:" is two literal
// characters, so [[:a[:a[:a...] cost the square of its length: 29 s for 256 KB. The parser now
// keeps what a search found (Parser.posixClassEnd).
describe('POSIX class names are found without searching the pattern again', () => {
  // The searches for ":]" that fn makes: how many, and how many characters they went over
  const searches = (fn) => {
    const original = String.prototype.indexOf
    const seen = { calls: 0, scanned: 0 }
    String.prototype.indexOf = function (needle, from = 0) {
      const found = original.call(this, needle, from)
      if (needle === ':]') {
        seen.calls++
        seen.scanned += (found < 0 ? this.length : found + 2) - from
      }
      return found
    }
    try {
      fn()
    } finally {
      String.prototype.indexOf = original
    }
    return seen
  }
  const parse = (pattern) => Parser.parse(pattern, RE2Flags.PERL)

  it('searches once when no ":]" follows', () => {
    const pattern = `[${'[:a'.repeat(20000)}]`
    let re = null
    const seen = searches(() => {
      re = parse(pattern)
    })
    expect(seen.calls).toBe(1)
    expect(seen.scanned).toBeLessThanOrEqual(pattern.length)
    expect(dumpRegexp(re)).toEqual(dumpRegexp(parse('[\\[:a]')))
  })

  it('searches once in many classes when no ":]" follows', () => {
    const pattern = '[[:a]'.repeat(20000)
    const seen = searches(() => parse(pattern))
    expect(seen.calls).toBe(1)
    expect(seen.scanned).toBeLessThanOrEqual(pattern.length)
  })

  it('goes over the pattern once when it is full of names', () => {
    const pattern = `[${'[:alpha:][:^digit:]'.repeat(5000)}]x[${'[:a'.repeat(5000)}]`
    let re = null
    const seen = searches(() => {
      re = parse(pattern)
    })
    expect(seen.calls).toBe(10001) // one for each name, and one that finds no more
    expect(seen.scanned).toBeLessThanOrEqual(pattern.length)
    expect(dumpRegexp(re)).toEqual(dumpRegexp(parse('[[:alpha:][:^digit:]]x[\\[:a]')))
  })

  it('still takes everything up to the next ":]" as the name', () => {
    // as in Go: the name runs to the first ":]", wherever that is
    expect(() => parse('[[:a][[:alpha:]]')).toThrow(
      'error parsing regexp: invalid character class range: `[:a][[:alpha:]`'
    )
    expect(() => parse('[[:foo:]]')).toThrow('invalid character class range: `[:foo:]`')
    expect(() => parse(`[${'[:a'.repeat(1000)}:]]`)).toThrow(
      `invalid character class range: \`${'[:a'.repeat(1000)}:]\``
    )
    // after a name, a "[:" with no ":]" behind it is two characters again
    expect(dumpRegexp(parse('[[:alpha:][:a]x'))).toEqual(dumpRegexp(parse('[[:alpha:]\\[:a]x')))
    expect(() => parse('[[:alpha:][:a]x:]')).toThrow('invalid character class range: `[:a]x:]`')
  })

  it('looks for ":]" after the "[:", as Go does', () => {
    // re2j rejects these: it takes "[:]" for a name
    expect(dumpRegexp(parse('[[:]'))).toEqual(dumpRegexp(parse('[\\[:]')))
    expect(dumpRegexp(parse('[a[:]b'))).toEqual(dumpRegexp(parse('[a\\[:]b')))
    expect(dumpRegexp(parse('[[:alpha:][:]'))).toEqual(dumpRegexp(parse('[[:alpha:]\\[:]')))
    expect(RE2JS.compile('^[[:]+$').test('[:[:')).toBe(true)
    // with a ":]" further on, everything up to it is the name
    expect(() => parse('[[:]a:]]')).toThrow('invalid character class range: `[:]a:]`')
    expect(() => parse('[[::]]')).toThrow('invalid character class range: `[::]`')
    expect(() => parse('[[:][[:]')).toThrow('invalid character class range: `[:][[:]`')
  })

  it('answers for any position, in any order, what a search from there would', () => {
    // A fixed seed: the test is the same on every run and machine
    let seed = 20261223
    const random = (n) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
      return seed % n
    }
    for (let round = 0; round < 300; round++) {
      let pattern = ''
      const length = random(60)
      for (let i = 0; i < length; i++) pattern += ':]:[a]'[random(round % 3 === 0 ? 7 : 5)]
      const parser = new Parser(pattern, RE2Flags.PERL)
      for (let i = 0; i < 40; i++) {
        const pos = random(length + 1)
        expect(parser.posixClassEnd(pos), `${pattern} from ${pos}`).toBe(pattern.indexOf(':]', pos))
      }
    }
  })
})
