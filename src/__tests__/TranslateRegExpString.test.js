import { expect, describe, it } from 'vitest'
import { TranslateRegExpString } from '../TranslateRegExpString.js'
import { RE2JS } from '../index.js'
import { RE2JSSyntaxException } from '../exceptions.js'
import { evalInOtherRealm, hasOtherRealm } from '../__utils__/realm.js'

describe('.translate', () => {
  it.each([
    // Original Cases
    [null, null],
    [83, 83],
    [true, true],
    ['[a-z]+', '[a-z]+'],
    ['^[a-c]*', '^[a-c]*'],
    ['abc', 'abc'],
    ['', '(?:)'],
    ['foo/bar', 'foo\\/bar'],
    ['foo\\/bar', 'foo\\/bar'],
    ['(?<foo>bar)', '(?P<foo>bar)'],
    ['é\\b', 'é\\b'],
    ['😊.*', '😊.*'],
    ['[α-ε]?', '[α-ε]?'],
    ['[(?<foo>bar)]', '[(?<foo>bar)]'], // Named group syntax inside a char class should remain untouched
    ['[a-z\\]](?<foo>bar)', '[a-z\\]](?P<foo>bar)'], // Properly detects the end of the class despite escaped bracket
    ['\\[(?<foo>bar)', '\\[(?P<foo>bar)'], // Escaped opening bracket means we are NOT in a char class

    // Unclosed bounds fallback checks
    ['[abc(?<foo>bar)', '[abc(?<foo>bar)'], // Unclosed bracket assumes everything trailing is in a char class
    ['abc](?<foo>bar)', 'abc](?P<foo>bar)'], // Unopened closing bracket safely resets tracking flag
    ['(?<)', '(?<)'], // Too short to be a named capture

    ['\\x1G', 'x1G'], // Invalid hex length (non-hex character 'G')
    ['\\x', 'x'], // Dangling 'x' without any trailing characters
    ['\\x{', 'x{'], // Unclosed hex bracket

    // Out of bounds octal fallback
    ['\\8\\9', '89'], // '8' and '9' are not valid octal digits, JS degrades them to literals

    // Unassigned letters fallback
    ['\\e\\K\\h', 'eKh'], // e, K, and h are not valid regex escapes in RE2, JS degrades them to literals

    // Safely Preserved Valid RE2 Escapes (Whitelist check)
    ['\\d\\D\\w\\W', '\\d\\D\\w\\W'], // Character classes that mean the same in JS and RE2
    ['\\n\\r\\t\\a\\f\\v', '\\n\\r\\t\\a\\f\\v'], // Standard control escapes
    ['\\b\\B\\A\\z', '\\b\\B\\A\\z'], // Boundary assertions
    ['\\Q...\\E', '\\Q...\\E'], // Quote meta blocks
    ['\\0\\7', '\\0\\7'], // Valid octals

    // Escaped symbols are perfectly preserved
    ['\\.\\*\\[\\]\\\\', '\\.\\*\\[\\]\\\\'],

    // Complex combination (Checks \cM, \u degrading, strict \u 4-digit, and bracketed \u)
    ['a\\cM\\u34\\u1234\\u10abcdz', 'a\\x0Du34\\x{1234}\\x{10ab}cdz'],
    ['a\\cM\\u34\\u1234\\u{10abcd}z', 'a\\x0Du34\\x{1234}\\x{10abcd}z'],
    ['\\cM\\u1234\\n\\c1\\u1', '\\x0D\\x{1234}\\nc1u1'],

    // Control Escapes (\c) - Uppercase
    ['\\cA', '\\x01'],
    ['\\cM', '\\x0D'],
    ['\\cZ', '\\x1A'],

    // Control Escapes (\c) - Lowercase (ES Standard)
    ['\\ca', '\\x01'],
    ['\\cm', '\\x0D'],
    ['\\cz', '\\x1A'],

    // Control Escapes (\c) - Invalid Degradation (Fall back to literal 'c')
    ['\\c', 'c'],
    ['\\c1', 'c1'],
    ['\\c_', 'c_'],

    // Unicode Escapes (\u) - Strict 4-Digit Hex
    ['\\u0034', '\\x{0034}'],
    ['\\uABCD', '\\x{ABCD}'],
    ['\\uabcd', '\\x{abcd}'],
    ['a\\u0034b', 'a\\x{0034}b'],

    // Unicode Escapes (\u) - Bracketed ES6 Syntax
    ['\\u{', 'u{'], // Unclosed unicode bracket
    ['\\u{}', 'u{}'], // Empty unicode bracket
    ['\\u{12G}', 'u{12G}'], // Non-hexadecimal characters inside bracket
    ['\\u{10abcd}', '\\x{10abcd}'],
    ['\\u{1234}', '\\x{1234}'],

    // Unicode Escapes (\u) - Invalid Degradation (Fall back to literal 'u')
    ['\\u', 'u'],
    ['\\u1', 'u1'],
    ['\\u12', 'u12'],
    ['\\u123', 'u123'],
    ['\\u123G', 'u123G'],
    ['\\uXXXX', 'uXXXX'],

    // Bypasses lookaround assertions without treating them as named captures
    ['(?<)', '(?<)'],
    ['(?<=a)b', '(?<=a)b'], // Positive lookbehind
    ['(?<!a)b', '(?<!a)b'], // Negative lookbehind

    // JS's empty class [] matches nothing and [^] any character; to RE2 a ] right after [ or
    // [^ is a member, so they are rewritten
    ['[]', '[^\\x00-\\x{10FFFF}]'],
    ['[^]', '[\\x00-\\x{10FFFF}]'],
    ['x[]y|[^]+', 'x[^\\x00-\\x{10FFFF}]y|[\\x00-\\x{10FFFF}]+'],
    ['[^]a]', '[\\x00-\\x{10FFFF}]a]'], // in JS: any character, then "a]"
    ['[[^]]', '[[^]]'], // [ inside a class is a member: the class is "[" and "^", then "]"
    ['\\[^]', '\\[^]'], // an escaped [ opens no class
    [/[^]/s, '(?s)[\\x00-\\x{10FFFF}]'],

    // native regex
    [/hello/, 'hello'],
    [/foo/i, '(?i)foo'],
    [/bar/ims, '(?ims)bar'],
    [/baz/giy, '(?i)baz'], // Ignores execution flags (g, y)
    [/\u0061/, '\\x{0061}'], // Auto-translates JS quirks embedded in RegExp
    [/\cM/i, '(?i)\\x0D'],
    [new RegExp(''), '(?:)'], // Empty RegExp
    [/(?:)/, '(?:)']
  ])('#translate(%p) === %p', (input, expected) => {
    expect(TranslateRegExpString.translate(input)).toEqual(expected)
  })
})

describe('RegExp from another realm', () => {
  // An iframe has its own RegExp constructor, so instanceof RegExp is false for its objects
  it.skipIf(!hasOtherRealm)('is translated with its flags', () => {
    const regexp = evalInOtherRealm('/a(?<n>b)/ims')
    expect(regexp instanceof RegExp).toBe(false)
    expect(RE2JS.translateRegExp(regexp)).toBe('(?ims)a(?P<n>b)')
    expect(RE2JS.compile(RE2JS.translateRegExp(regexp)).test('xAB')).toBe(true)
  })
})

describe('translated patterns match like the JS RegExp', () => {
  // Translation must keep the meaning, not only produce valid RE2 syntax. Compared with the u
  // flag: RE2JS matches whole code points, as a u-mode RegExp does.
  it.each([['[]'], ['[^]'], ['x[]y|[^]+'], ['a[^]b'], ['[^]a\\]'], ['(?<n>[^])[]?']])(
    '%s',
    (source) => {
      for (const text of ['', 'a', 'ab', 'a]b', 'x\ny', 'axb', '😀z']) {
        const native = Array.from(text.matchAll(new RegExp(source, 'gu')), (m) => [m.index, m[0]])
        const re = RE2JS.compile(RE2JS.translateRegExp(source))
        const have = Array.from(re.matchAll(text), (m) => [m.index, m[0]])
        expect(have, JSON.stringify(text)).toEqual(native)
      }
    }
  )
})

// The members of the class that \s is translated to (the JS white space), and of the one for \S
const SPACE =
  '\\x{9}-\\x{D}\\x{20}\\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}-\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}'
const NOT_SPACE =
  '\\x{0}-\\x{8}\\x{E}-\\x{1F}\\x{21}-\\x{9F}\\x{A1}-\\x{167F}\\x{1681}-\\x{1FFF}\\x{200B}-\\x{2027}' +
  '\\x{202A}-\\x{202E}\\x{2030}-\\x{205E}\\x{2060}-\\x{2FFF}\\x{3001}-\\x{FEFE}\\x{FF00}-\\x{10FFFF}'
// What "." is translated to when the s flag is not set
const DOT = '[^\\n\\r\\x{2028}\\x{2029}]'

// Every code point of the BMP but the surrogates, and a few of the other planes
const CODE_POINTS = []
for (let cp = 0; cp <= 0xffff; cp++) {
  if (cp < 0xd800 || cp > 0xdfff) CODE_POINTS.push(cp)
}
CODE_POINTS.push(0x10000, 0x1f600, 0xe0020, 0x10ffff)

// The code points (in hex) that the RegExp of |source| and its translation do not both match.
// Without the u flag a RegExp matches UTF-16 code units, so only the BMP can be compared.
const disagreements = (source, flags) => {
  const native = new RegExp(`^(?:${source})$`, flags)
  const re = RE2JS.compile(RE2JS.translateRegExp(native))
  const wholeCodePoints = flags.includes('u') || flags.includes('v')
  const result = []
  for (const cp of CODE_POINTS) {
    if (cp > 0xffff && !wholeCodePoints) continue
    const text = String.fromCodePoint(cp)
    if (re.test(text) !== native.test(text)) result.push(cp.toString(16))
  }
  return result
}

const supportsModifiers = (() => {
  try {
    return new RegExp('(?s:.)').test('\n')
  } catch {
    return false // an engine without ES2025 modifiers
  }
})()

describe('\\s and \\S', () => {
  it.each([
    ['\\s', `[${SPACE}]`],
    ['\\S', `[^${SPACE}]`],
    ['a\\s+\\S*', `a[${SPACE}]+[^${SPACE}]*`],
    // Inside a class the members join it; RE2 has no way to negate a part of a class
    ['[\\s]', `[${SPACE}]`],
    ['[^\\s]', `[^${SPACE}]`],
    ['[\\S]', `[${NOT_SPACE}]`],
    ['[^\\S]', `[^${NOT_SPACE}]`],
    ['[a\\s\\d]', `[a${SPACE}\\d]`],
    ['[\\s\\S]', `[${SPACE}${NOT_SPACE}]`],
    ['\\s[\\s]\\s', `[${SPACE}][${SPACE}][${SPACE}]`],
    // In JS a "-" beside a class escape is a literal: left as it is, RE2 would read a range
    ['[a-\\s]', `[a\\-${SPACE}]`],
    ['[\\s-a]', `[${SPACE}\\-a]`],
    ['[\\s-]', `[${SPACE}\\-]`],
    ['[-\\s]', `[\\-${SPACE}]`],
    ['[\\S-\\s]', `[${NOT_SPACE}\\-${SPACE}]`],
    ['[+--\\s]', `[+-\\-${SPACE}]`], // the range from "+" to "-", then \s
    ['[a\\-\\s]', `[a\\-${SPACE}]`], // already escaped
    ['[a-]\\s', `[a-][${SPACE}]`], // the class has ended
    // An escaped backslash is not an escape
    ['\\\\s', '\\\\s'],
    ['[\\\\s]', '[\\\\s]'],
    [/\s/i, `(?i)[${SPACE}]`],
    [/[^\s,]/u, `[^${SPACE},]`]
  ])('#translate(%p) === %p', (input, expected) => {
    expect(TranslateRegExpString.translate(input)).toEqual(expected)
  })

  it.each([
    ['\\s', ''],
    ['\\s', 'u'],
    ['\\s', 'iu'],
    ['\\s', 'v'],
    ['\\S', ''],
    ['\\S', 'u'],
    ['\\S', 'iu'],
    ['[\\s]', 'u'],
    ['[^\\s]', 'u'],
    ['[\\S]', 'u'],
    ['[^\\S]', 'u'],
    ['[^\\S]', 'v'],
    ['[\\t\\S]', 'u'],
    ['[^a\\S]', 'u'],
    ['[\\s\\d]', 'u'],
    ['[\\s\\d]', 'v'],
    ['[\\s\\S]', 'u'],
    // Not valid with the u flag
    ['[a-\\s]', ''],
    ['[\\s-a]', ''],
    ['[\\0-\\S]', ''],
    ['[\\S-\\0]', ''],
    ['[\\S-\\s]', ''],
    ['[+--\\s]', ''],
    ['[--\\s]', '']
  ])('%s with the flags "%s" matches the code points the RegExp does', (source, flags) => {
    expect(disagreements(source, flags)).toEqual([])
  })

  // https://github.com/le0pard/re2js/issues/78
  it('matches a no-break space once translated, as in JavaScript', () => {
    const translated = RE2JS.compile(RE2JS.translateRegExp(/\s/))
    expect(translated.test(' ')).toBe(true)
    expect(translated.test('\xa0')).toBe(true)
    expect(translated.test('\v')).toBe(true)
    // RE2's own \s is not changed
    expect(RE2JS.compile('\\s').test('\xa0')).toBe(false)
  })
})

describe('"." without the s flag', () => {
  it.each([
    [/a.b/, `a${DOT}b`],
    [/a.b/i, `(?i)a${DOT}b`],
    [/a.b/m, `(?m)a${DOT}b`],
    [/.*/u, `${DOT}*`],
    [/(.)(?<n>.)(?:.)/, `(${DOT})(?P<n>${DOT})(?:${DOT})`],
    [/(?<=.)a(?<!.)/, `(?<=${DOT})a(?<!${DOT})`],
    // With the s flag RE2's "." means the same
    [/a.b/s, '(?s)a.b'],
    [/a.b/gimsy, '(?ims)a.b'],
    // Not the "any character" dot
    [/[.]\../, `[.]\\.${DOT}`],
    [/[a.][^.]/, '[a.][^.]'],
    // A string has no flags, so the ones it is compiled with decide what its "." means
    ['a.b', 'a.b'],
    ['(.)', '(.)'],
    ['a).', 'a).']
  ])('#translate(%p) === %p', (input, expected) => {
    expect(TranslateRegExpString.translate(input)).toEqual(expected)
  })

  it.each([
    ['.', ''],
    ['.', 'i'],
    ['.', 'm'],
    ['.', 's'],
    ['.', 'u'],
    ['.', 'iu'],
    ['.', 'su'],
    ['.', 'v'],
    ['[.]', 'u'],
    ['\\.', 'u'],
    ['(?:a|(.))', 'u']
  ])('%s with the flags "%s" matches the code points the RegExp does', (source, flags) => {
    expect(disagreements(source, flags)).toEqual([])
  })

  it('keeps the DOTALL flag of a translated string working', () => {
    const translated = RE2JS.translateRegExp('a.b')
    expect(RE2JS.compile(translated).test('a\nb')).toBe(false)
    expect(RE2JS.compile(translated, RE2JS.DOTALL).test('a\nb')).toBe(true)
  })

  // A group can set or clear the s flag for what it holds: (?s:...), (?-s:...)
  describe.skipIf(!supportsModifiers)('with modifiers', () => {
    it.each([
      ['(?s:.).', '', `(?s:.)${DOT}`],
      ['(?-s:.).', 's', `(?s)(?-s:${DOT}).`],
      ['(?s:(?-s:.).).', '', `(?s:(?-s:${DOT}).)${DOT}`],
      ['(?s:(.)(?:.)).', '', `(?s:(.)(?:.))${DOT}`],
      ['(?i-s:.)(?m:.)', 's', `(?s)(?i-s:${DOT})(?m:.)`],
      ['(?is:.)(?i:.)(?m-i:.)', '', `(?is:.)(?i:${DOT})(?m-i:${DOT})`],
      ['(?s-i:.)(?-i:.)', '', `(?s-i:.)(?-i:${DOT})`],
      // Neither a class nor an escaped parenthesis opens a group
      ['[(?s:].\\(?s:.', '', `[(?s:]${DOT}\\(?s:${DOT}`],
      ['(?s:[)].)\\).', '', `(?s:[)].)\\)${DOT}`]
    ])('#translate(/%s/%s) === %p', (source, flags, expected) => {
      expect(TranslateRegExpString.translate(new RegExp(source, flags))).toEqual(expected)
    })

    it.each([
      ['(?s:.)', 'u'],
      ['(?-s:.)', 'su'],
      ['(?s:(?-s:.))', 'u'],
      ['(?-s:(?s:.))', 'su'],
      ['(?i-s:.)', 'su'],
      ['(?s:a)|.', 'u'],
      ['(?:(?s:a)|.)', 'u'],
      ['(?-s:a)|.', 'su']
    ])('%s with the flags "%s" matches the code points the RegExp does', (source, flags) => {
      expect(disagreements(source, flags)).toEqual([])
    })
  })
})

describe('white space and "." in searches', () => {
  const texts = [
    '',
    'a b',
    'a\xa0b\u{3000}c',
    '\u{feff}x\vy\fz',
    'a\r\nb\u{2028}c\u{2029}d',
    ' \t😀\xa0 '
  ]

  it.each([['\\s+'], ['\\S+'], ['[^\\s,]+'], ['[\\s😀]+'], ['.+'], ['a.b|.'], ['\\S.\\s']])(
    '%s finds the matches the RegExp does',
    (source) => {
      for (const flags of ['gu', 'giu', 'gsu']) {
        const regexp = new RegExp(source, flags)
        const re = RE2JS.compile(RE2JS.translateRegExp(regexp))
        for (const text of texts) {
          const native = Array.from(text.matchAll(regexp), (m) => [m.index, m[0]])
          const have = Array.from(re.matchAll(text), (m) => [m.index, m[0]])
          expect(have, `${flags} ${JSON.stringify(text)}`).toEqual(native)
        }
      }
    }
  )
})

describe('surrogate pair escapes', () => {
  it.each([
    // A lead and a trail surrogate in a row are one code point
    ['\\uD83D\\uDE00', '\\x{1F600}'],
    ['\\ud83d\\ude00', '\\x{1F600}'],
    ['\\uD800\\uDC00', '\\x{10000}'],
    ['\\uDBFF\\uDFFF', '\\x{10FFFF}'],
    ['a\\uD83D\\uDE00+b', 'a\\x{1F600}+b'],
    ['\\uD83D\\uDE00\\uD83D\\uDE03', '\\x{1F600}\\x{1F603}'],
    ['[\\uD83D\\uDE00-\\uD83D\\uDE4F]', '[\\x{1F600}-\\x{1F64F}]'],
    // Anything else is left as it is
    ['\\uD83D', '\\x{D83D}'],
    ['\\uDE00', '\\x{DE00}'],
    ['\\uDE00\\uD83D', '\\x{DE00}\\x{D83D}'], // the trail first
    ['\\uD83D\\uD83D', '\\x{D83D}\\x{D83D}'], // two leads
    ['\\uD83D\\u0041', '\\x{D83D}\\x{0041}'],
    ['\\uD83D\\uDE0', '\\x{D83D}uDE0'], // the second escape is too short
    ['\\uD83Da\\uDE00', '\\x{D83D}a\\x{DE00}'],
    // JS joins only the \uXXXX form, even with the u flag
    ['\\uD83D\\u{DE00}', '\\x{D83D}\\x{DE00}'],
    ['\\u{D83D}\\uDE00', '\\x{D83D}\\x{DE00}'],
    ['\\u{D83D}\\u{DE00}', '\\x{D83D}\\x{DE00}']
  ])('#translate(%p) === %p', (input, expected) => {
    expect(TranslateRegExpString.translate(input)).toEqual(expected)
  })

  it.each([
    ['^\\uD83D\\uDE00$', 'u', '😀', true],
    ['^\\uD83D\\uDE00$', '', '😀', true],
    ['^\\uD83D\\uDE00$', 'u', '😃', false],
    ['^(?:\\uD83D\\uDE00)+$', 'u', '😀😀', true],
    ['^[\\uD83D\\uDE00-\\uD83D\\uDE4F]+$', 'u', '😀😃🙏', true],
    ['^[\\uD83D\\uDE00-\\uD83D\\uDE4F]+$', 'u', '😀🚀', false],
    ['^[^\\uD83D\\uDE00]$', 'u', '😀', false],
    ['^[^\\uD83D\\uDE00]$', 'u', '😃', true],
    // Not a pair for JS either
    ['^\\u{D83D}\\u{DE00}$', 'u', '😀', false]
  ])('/%s/%s tests %s as the RegExp does', (source, flags, text, expected) => {
    const regexp = new RegExp(source, flags)
    expect(regexp.test(text)).toBe(expected)
    expect(RE2JS.compile(RE2JS.translateRegExp(regexp)).test(text)).toBe(expected)
  })
})

describe('named backreferences', () => {
  // RE2 has no backreferences. The numbered \1 is rejected when the pattern is compiled; \k
  // would be read as the letter k, so the translation rejects it.
  it.each([
    ['(?<q>a)\\k<q>', '\\k<q>'],
    ['\\k<q>(?<q>a)', '\\k<q>'], // the group can come after
    ['(?<q>a)(?<r>b)\\k<r>\\k<q>', '\\k<r>'],
    ['(?<q>a)\\k', '\\k'],
    ['(?<q>a)\\k<q', '\\k'],
    [/(?<q>a)\k<q>/, '\\k<q>'],
    [/(?<q>['"]).*?\k<q>/u, '\\k<q>']
  ])('#translate(%p) throws', (input, reference) => {
    let error = null
    try {
      TranslateRegExpString.translate(input)
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(RE2JSSyntaxException)
    expect(error.message).toBe(
      `error parsing regexp: unsupported named backreference: \`${reference}\``
    )
    expect(error.getDescription()).toBe('unsupported named backreference')
    expect(error.getPattern()).toBe(reference)
  })

  // Without a named group JS reads \k as the letter k (not with the u flag, where it is an error)
  it.each([
    ['\\k<a>', 'k<a>'],
    ['(a)\\k<a>', '(a)k<a>'],
    ['[\\k](?<a>x)', '[k](?P<a>x)'], // in a class it is never a backreference
    ['\\\\k<a>(?<a>x)', '\\\\k<a>(?P<a>x)'] // an escaped backslash, then k
  ])('#translate(%p) === %p', (input, expected) => {
    expect(TranslateRegExpString.translate(input)).toEqual(expected)
  })

  it('the letter k is what the RegExp matches too', () => {
    const regexp = new RegExp('^(a)\\k<a>$')
    expect(regexp.test('ak<a>')).toBe(true)
    expect(RE2JS.compile(RE2JS.translateRegExp(regexp)).test('ak<a>')).toBe(true)
  })
})

describe('class set syntax of the v flag', () => {
  // With the v flag a class can hold classes and strings, and subtract or intersect: RE2 would
  // read each of these as a class of other characters
  it.each([
    ['[\\w&&[^\\d]]', '[\\w&&[^\\d]]'],
    ['[\\w&&\\D]', '[\\w&&\\D]'],
    ['[\\p{L}--[a-z]]', '[\\p{L}--[a-z]]'],
    ['[\\s--\\n]', '[\\s--\\n]'],
    ['[\\w--\\s]', '[\\w--\\s]'],
    ['[[a-c][x-z]]', '[[a-c][x-z]]'],
    ['[^[a-c]]', '[^[a-c]]'],
    ['[\\q{abc|d}]', '[\\q{abc|d}]'],
    ['ab[c]+[d[e]]f', '[d[e]]f'] // reported from the start of the class
  ])('#translate(/%s/v) throws', (source, from) => {
    let error = null
    try {
      TranslateRegExpString.translate(new RegExp(source, 'v'))
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(RE2JSSyntaxException)
    expect(error.message).toBe(
      `error parsing regexp: unsupported class set syntax of the v flag: \`${from}\``
    )
    expect(error.getPattern()).toBe(from)
  })

  it.each([
    // The rest of the v flag syntax is what RE2 has
    [new RegExp('[a-z&\\-]+', 'v'), '[a-z&\\-]+'],
    [new RegExp('a&&b--c\\[\\[', 'v'), 'a&&b--c\\[\\['], // not in a class
    [new RegExp('[\\[a\\]]', 'v'), '[\\[a\\]]'],
    [new RegExp('[\\s\\d]', 'iv'), `(?i)[${SPACE}\\d]`],
    [new RegExp('[]|[^]', 'v'), '[^\\x00-\\x{10FFFF}]|[\\x00-\\x{10FFFF}]'],
    // Without the v flag the same text is a class of these characters, as in RE2
    [/[[a&&+--]/, '[[a&&+--]'],
    [/[\q]/, '[q]'],
    // A string has no flags
    ['[[a]&&[b]]', '[[a]&&[b]]'],
    ['[a--b]', '[a--b]']
  ])('#translate(%p) === %p', (input, expected) => {
    expect(TranslateRegExpString.translate(input)).toEqual(expected)
  })

  it.each([['[a-z&\\-]'], ['[\\[a\\]]'], ['[\\s\\d]'], ['[^\\S\\d]']])(
    '%s matches the code points the RegExp does',
    (source) => {
      expect(disagreements(source, 'v')).toEqual([])
    }
  )
})

describe('long patterns', () => {
  // The translation reads the pattern once and only appends to its result. Each of these would
  // run for minutes, far past the test timeout, if a construct made it copy the result again.
  const count = 100000

  it.each([
    ['a "-" before \\s in a class', ['[', 'a-\\s', ']'], ['[', `a\\-${SPACE}`, ']']],
    ['a "-" after \\S in a class', ['[', '\\S-a', ']'], ['[', `${NOT_SPACE}\\-a`, ']']],
    ['\\s', ['', '\\s', ''], ['', `[${SPACE}]`, '']],
    ['surrogate pair escapes', ['', '\\uD83D\\uDE00', ''], ['', '\\x{1F600}', '']],
    ['empty classes', ['', '[][^]', ''], ['', '[^\\x00-\\x{10FFFF}][\\x00-\\x{10FFFF}]', '']],
    ['\\k without a named group', ['', '\\k<a>', ''], ['', 'k<a>', '']]
  ])('%s, many times', (_name, [start, piece, end], [wantStart, wantPiece, wantEnd]) => {
    const translated = TranslateRegExpString.translate(start + piece.repeat(count) + end)
    expect(translated === wantStart + wantPiece.repeat(count) + wantEnd).toBe(true)
  })

  it('"." of a RegExp, many times', () => {
    const translated = TranslateRegExpString.translate(new RegExp('.'.repeat(count)))
    expect(translated === DOT.repeat(count)).toBe(true)
  })

  // As a string: JavaScript engines limit how deep the groups of a RegExp can nest
  it('nested groups, many times', () => {
    const source = '(?s:'.repeat(count) + '.' + ')'.repeat(count)
    expect(TranslateRegExpString.translate(source) === source).toBe(true)
  })

  it('reports a named backreference among many', () => {
    const source = '\\k<a>'.repeat(count) + '(?<a>x)'
    expect(() => TranslateRegExpString.translate(source)).toThrow(RE2JSSyntaxException)
  })
})
