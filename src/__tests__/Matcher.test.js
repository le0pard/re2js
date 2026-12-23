import { expect, describe, it } from 'vitest'
import { RE2 } from '../RE2.js'
import { MatcherInput } from '../MatcherInput.js'
import { Matcher } from '../Matcher.js'
import { RE2JS } from '../index.js'
import { Utils } from '../Utils.js'
import { RE2JSGroupException } from '../exceptions.js'

const helperTestMatchEndUTF16 = (string, num, end) => {
  const pattern = `[${string}]`
  const RE2Modified = class extends RE2 {
    matchWithGroup(input, start, e, anchor, ngroup) {
      expect(end).toEqual(e)
      return super.matchWithGroup(input, start, e, anchor, ngroup)
    }
  }
  const re = RE2Modified.initTest(pattern)

  const pat = RE2JS.initTest(pattern, 0, re)
  const m = pat.matcher(string)

  let found = 0
  while (m.find()) {
    found += 1
  }
  expect(num).toEqual(found)
}

describe('Matcher state reset on failure', () => {
  it('resets Matcher state and throws when accessing stale groups', () => {
    const p = RE2JS.compile('abc')
    const m = p.matcher('abc')
    expect(m.find()).toBe(true)
    expect(m.group()).toBe('abc')

    // Subsequent find() fails
    expect(m.find()).toBe(false)

    // Previous state must be wiped. All these should now throw.
    expect(() => m.group()).toThrow('perhaps no match attempted')
    expect(() => m.start()).toThrow('perhaps no match attempted')
    expect(() => m.end()).toThrow('perhaps no match attempted')
  })

  it('resets state after matches() then find()', () => {
    const p = RE2JS.compile('([1-5][0-9]{2})-([1-5][0-9]{2})')
    const m = p.matcher('201-299')

    expect(m.matches()).toBe(true)
    expect(m.group()).toBe('201-299')

    expect(m.find()).toBe(false) // should fail
    expect(() => m.group(1)).toThrow('perhaps no match attempted')
  })
})

describe('Java mode appendReplacement validation', () => {
  it('throws exceptions on invalid references in Java mode', () => {
    const p = RE2JS.compile('ab')
    const m = p.matcher('ab')

    // Validates that it throws the proper strict errors ONLY when javaMode = true
    expect(() => m.replaceAll('$foo', true)).toThrow('Illegal group reference')
    expect(() => m.replaceAll('foo$', true)).toThrow(
      'Illegal group reference: group index is missing'
    )
    expect(() => m.replaceAll('foo$$bar', true)).toThrow('Illegal group reference')
    expect(() => m.replaceAll('foo\\', true)).toThrow('character to be escaped is missing')
    expect(() => m.replaceAll('foo${bar', true)).toThrow(
      "named capture group is missing trailing '}'"
    )
  })
})

describe('.resetMatcherInput polymorphic inputs', () => {
  it('safely handles raw strings', () => {
    const re2 = RE2JS.compile('world')
    const m = re2.matcher('hello')

    // Initially fails
    expect(m.find()).toBe(false)

    // Swap to a raw string
    m.resetMatcherInput('hello world')

    expect(m.find()).toBe(true)
    expect(m.group(0)).toBe('world')
  })

  it('safely handles UTF-8 byte arrays (Uint8Array)', () => {
    const re2 = RE2JS.compile('world')
    const m = re2.matcher('hello')

    // Swap to a byte array representation of "hello world"
    const utf8Input = new Uint8Array([104, 101, 108, 108, 111, 32, 119, 111, 114, 108, 100])
    m.resetMatcherInput(utf8Input)

    expect(m.find()).toBe(true)
    // group(0) will be extracted as a string from the matched byte bounds
    expect(m.group(0)).toBe('world')
  })

  it('safely handles already wrapped MatcherInput instances', () => {
    const re2 = RE2JS.compile('world')
    const m = re2.matcher('hello')

    // Swap to an explicit UTF-16 MatcherInput
    m.resetMatcherInput(MatcherInput.utf16('hello world'))

    expect(m.find()).toBe(true)
    expect(m.group(0)).toBe('world')
  })

  it('throws when input is null', () => {
    const re2 = RE2JS.compile('world')
    const m = re2.matcher('hello')

    expect(() => m.resetMatcherInput(null)).toThrow('input is null')
  })
})

describe('.lookingAt', () => {
  const cases = [
    ['abc', 'abcdef', true],
    ['abc', 'ab', false],
    ['abc', 'babcdf', false]
  ]

  it.each(cases)('regexp %p for text %p will return %p', (regexp, text, expected) => {
    expect(RE2JS.compile(regexp).matcher(text).lookingAt()).toEqual(expected)
    expect(RE2JS.compile(regexp).matcher(Utils.stringToUtf8ByteArray(text)).lookingAt()).toEqual(
      expected
    )

    expect(text.match(`^${regexp}`) !== null).toBe(expected)
  })
})

describe('.macthes', () => {
  const cases = [
    ['ab+c', 'abbbc', 'cbbba'],
    ['ab.*c', 'abxyzc', 'ab\nxyzc'],
    ['^ab.*c$', 'abc', 'xyz\nabc\ndef'],
    ['ab+c', 'abbbc', 'abbcabc']
  ]

  it.each(cases)('regexp %p match text %p and not match text %p', (regexp, match, nonMatch) => {
    const nativeRe = new RegExp(regexp)
    const pr = RE2JS.compile(regexp)
    expect(match.match(nativeRe)[0]).toEqual(match)
    expect(pr.matcher(match).matches()).toBe(true)
    expect(pr.matcher(Utils.stringToUtf8ByteArray(match)).matches()).toBe(true)

    const noMatchRes = nativeRe.exec(nonMatch) ? nativeRe.exec(nonMatch)[0] : null
    expect(noMatchRes).not.toEqual(nonMatch)
    expect(pr.matcher(nonMatch).matches()).toBe(false)
    expect(pr.matcher(Utils.stringToUtf8ByteArray(nonMatch)).matches()).toBe(false)
  })
})

describe('.replaceAll', () => {
  describe('default mode (javaMode = false, JS semantics)', () => {
    const cases = [
      [
        "What the Frog's Eye Tells the Frog's Brain",
        'Frog',
        'Lizard',
        "What the Lizard's Eye Tells the Lizard's Brain"
      ],
      [
        "What the Frog's Eye Tells the Frog's Brain",
        'F(rog)',
        '$$Liza\\rd$1', // JS mode: $$ escapes to $, \r remains \r, $1 evaluates to group 1
        "What the $Liza\\rdrog's Eye Tells the $Liza\\rdrog's Brain"
      ],
      [
        'abcdefghijklmnopqrstuvwxyz123',
        '(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)',
        '$10$20', // JS mode: $10 parses as group 10 ('j'). $20 hits max groups (13), parses as group 2 + '0' ('b0')
        'jb0wo0123'
      ],
      ['\u00e1\u0062\u00e7\u2655', '(.)', '<$1>', '<\u00e1><\u0062><\u00e7><\u2655>'],
      ['\u00e1\u0062\u00e7\u2655', '[\u00e0-\u00e9]', '<$&>', '<\u00e1>\u0062<\u00e7>\u2655'], // $& refers to full match
      ['hello world', 'z*', 'x', 'xhxexlxlxox xwxoxrxlxdx'],
      ['123:foo', '(?:\\w+|\\d+:foo)', 'x', 'x:x'],
      ['123:foo', '(?:\\d+:foo|\\w+)', 'x', 'x'],
      ['aab', 'a*', '<$&>', '<aa><>b<>'], // $& refers to full match
      ['aab', 'a*?', '<$&>', '<>a<>a<>b<>'] // $& refers to full match
    ]

    it.each(cases)('orig %p regex %p repl %p actual %p', (orig, regex, repl, actual) => {
      for (let input of [MatcherInput.utf16(orig), MatcherInput.utf8(orig)]) {
        // Defaults to JS Mode (false)
        expect(RE2JS.compile(regex).matcher(input).replaceAll(repl)).toEqual(actual)
        expect(RE2JS.compile(regex).matcher(input).replaceAll(repl, false)).toEqual(actual)
      }
    })
  })

  describe('java mode (javaMode = true)', () => {
    const cases = [
      [
        "What the Frog's Eye Tells the Frog's Brain",
        'Frog',
        'Lizard',
        "What the Lizard's Eye Tells the Lizard's Brain"
      ],
      [
        "What the Frog's Eye Tells the Frog's Brain",
        'F(rog)',
        '\\$Liza\\rd$1', // Java mode: \$ escapes to $, \r escapes to r
        "What the $Lizardrog's Eye Tells the $Lizardrog's Brain"
      ],
      ['\u00e1\u0062\u00e7\u2655', '(.)', '<$1>', '<\u00e1><\u0062><\u00e7><\u2655>'],
      ['\u00e1\u0062\u00e7\u2655', '[\u00e0-\u00e9]', '<$0>', '<\u00e1>\u0062<\u00e7>\u2655'], // $0 refers to full match
      ['hello world', 'z*', 'x', 'xhxexlxlxox xwxoxrxlxdx'],
      ['123:foo', '(?:\\w+|\\d+:foo)', 'x', 'x:x'],
      ['123:foo', '(?:\\d+:foo|\\w+)', 'x', 'x'],
      ['aab', 'a*', '<$0>', '<aa><>b<>'],
      ['aab', 'a*?', '<$0>', '<>a<>a<>b<>']
    ]

    it.each(cases)('orig %p regex %p repl %p actual %p', (orig, regex, repl, actual) => {
      for (let input of [MatcherInput.utf16(orig), MatcherInput.utf8(orig)]) {
        expect(RE2JS.compile(regex).matcher(input).replaceAll(repl, true)).toEqual(actual)
      }
    })
  })
})

describe('.replaceFirst', () => {
  describe('default mode (javaMode = false, JS semantics)', () => {
    const cases = [
      [
        "What the Frog's Eye Tells the Frog's Brain",
        'Frog',
        'Lizard',
        "What the Lizard's Eye Tells the Frog's Brain"
      ],
      [
        "What the Frog's Eye Tells the Frog's Brain",
        'F(rog)',
        '$$Liza\\rd$1',
        "What the $Liza\\rdrog's Eye Tells the Frog's Brain"
      ],
      [
        'abcdefghijklmnopqrstuvwxyz123',
        '(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)(.)',
        '$10$20',
        'jb0nopqrstuvwxyz123'
      ],
      ['\u00e1\u0062\u00e7\u2655', '(.)', '<$1>', '<\u00e1>\u0062\u00e7\u2655'],
      ['\u00e1\u0062\u00e7\u2655', '[\u00e0-\u00e9]', '<$&>', '<\u00e1>\u0062\u00e7\u2655'], // $& refers to full match
      ['hello world', 'z*', 'x', 'xhello world'],
      ['aab', 'a*', '<$&>', '<aa>b'],
      ['aab', 'a*?', '<$&>', '<>aab']
    ]

    it.each(cases)('orig %p regex %p repl %p actual %p', (orig, regex, repl, actual) => {
      for (let input of [MatcherInput.utf16(orig), MatcherInput.utf8(orig)]) {
        expect(RE2JS.compile(regex).matcher(input).replaceFirst(repl)).toEqual(actual)
        expect(RE2JS.compile(regex).matcher(input).replaceFirst(repl, false)).toEqual(actual)
      }
    })
  })

  describe('java mode (javaMode = true)', () => {
    const cases = [
      [
        "What the Frog's Eye Tells the Frog's Brain",
        'Frog',
        'Lizard',
        "What the Lizard's Eye Tells the Frog's Brain"
      ],
      [
        "What the Frog's Eye Tells the Frog's Brain",
        'F(rog)',
        '\\$Liza\\rd$1',
        "What the $Lizardrog's Eye Tells the Frog's Brain"
      ],
      ['\u00e1\u0062\u00e7\u2655', '(.)', '<$1>', '<\u00e1>\u0062\u00e7\u2655'],
      ['\u00e1\u0062\u00e7\u2655', '[\u00e0-\u00e9]', '<$0>', '<\u00e1>\u0062\u00e7\u2655'], // $0 refers to full match
      ['hello world', 'z*', 'x', 'xhello world'],
      ['aab', 'a*', '<$0>', '<aa>b'],
      ['aab', 'a*?', '<$0>', '<>aab']
    ]

    it.each(cases)('orig %p regex %p repl %p actual %p', (orig, regex, repl, actual) => {
      for (let input of [MatcherInput.utf16(orig), MatcherInput.utf8(orig)]) {
        expect(RE2JS.compile(regex).matcher(input).replaceFirst(repl, true)).toEqual(actual)
      }
    })
  })
})

describe('Replacer function support', () => {
  it('calls the replacer function with the correct JS argument signature', () => {
    const re2 = RE2JS.compile('(?P<first>\\w+) (?:(?P<middle>\\w+) )?(?P<last>\\w+)')

    // We will use a mock to track the exact arguments passed to the function
    let captureArgs = null
    const replacer = (...args) => {
      captureArgs = args
      const groups = args[args.length - 1]
      return `${groups.last}, ${groups.first}`
    }

    const m = re2.matcher('Hello World') // middle name will be undefined
    const result = m.replaceFirst(replacer)

    expect(result).toBe('World, Hello')

    // Arguments: (match, p1, p2, p3, offset, string, groups)
    expect(captureArgs[0]).toBe('Hello World') // match
    expect(captureArgs[1]).toBe('Hello') // p1 (first)
    expect(captureArgs[2]).toBeUndefined() // p2 (middle - didn't match)
    expect(captureArgs[3]).toBe('World') // p3 (last)
    expect(captureArgs[4]).toBe(0) // offset
    expect(captureArgs[5]).toBe('Hello World') // original string

    // Named groups dictionary
    expect(captureArgs[6]).toEqual({
      first: 'Hello',
      middle: void 0,
      last: 'World'
    })
  })

  it('handles replaceAll correctly with dynamic outputs', () => {
    const re2 = RE2JS.compile('\\d+')
    const m = re2.matcher('Numbers: 1, 2, 3')

    const result = m.replaceAll((match) => String(Number(match) * 10))
    expect(result).toBe('Numbers: 10, 20, 30')
  })

  it('safely handles non-string returns by coercing to string', () => {
    const re2 = RE2JS.compile('true')
    const m = re2.matcher('is it true?')

    const result = m.replaceFirst(() => false) // Returns a boolean, not a string
    expect(result).toBe('is it false?')
  })

  it('receives the exact byte/character offset and original string reference', () => {
    const re2 = RE2JS.compile('bar')
    const m = re2.matcher('foo bar baz')

    let capturedArgs = null
    const result = m.replaceFirst((...args) => {
      capturedArgs = args
      return 'qux'
    })

    expect(result).toBe('foo qux baz')

    // JS Signature for a regex with NO capture groups: (match, offset, originalString)
    expect(capturedArgs).toHaveLength(3)
    expect(capturedArgs[0]).toBe('bar') // match
    expect(capturedArgs[1]).toBe(4) // offset
    expect(capturedArgs[2]).toBe('foo bar baz') // original string
  })

  it('handles zero-width matches correctly without infinite looping', () => {
    // A completely empty regex matches the gaps between characters (zero-width)
    const re2 = RE2JS.compile('')
    const m = re2.matcher('123')

    // Native JS: "123".replace(/(?:)/g, 'x') === "x1x2x3x"
    const result = m.replaceAll(() => 'x')
    expect(result).toBe('x1x2x3x')
  })

  it('safely evaluates UTF-8 Multi-byte arrays without breaking parameter signatures', () => {
    const re2 = RE2JS.compile('world')

    // Uint8Array of "hello world"
    const utf8Input = new Uint8Array([104, 101, 108, 108, 111, 32, 119, 111, 114, 108, 100])
    const m = re2.matcher(utf8Input)

    let capturedInput = null
    const result = m.replaceAll((match, offset, originalArray) => {
      capturedInput = originalArray
      return 'planet'
    })

    // Matches native regex string manipulation behavior
    expect(result).toBe('hello planet')

    // Crucially, the 'originalString' parameter MUST be the raw Uint8Array reference
    // so developers can access the raw bytes inside their callback if they need to.
    expect(capturedInput).toBe(utf8Input)
  })

  it('prevents V8 call stack overflow attacks on massive capture groups', () => {
    // Compile a simple regex to bypass the 5+ second AST compilation penalty
    const re2 = RE2JS.compile('(a)')
    const m = re2.matcher('a')

    // Simulate a massive AST mathematically
    m.patternGroupCount = 70000

    // Replacing via string is perfectly safe and won't crash
    expect(() => m.replaceFirst('safe')).not.toThrow()

    // Replacing via Function triggers our safeguard to avoid crashing Node.js
    expect(() => m.replaceFirst(() => 'hacked')).toThrow(
      new RE2JSGroupException('Too many capture groups to safely invoke replacer function')
    )
  })
})

describe('invalid replacement', () => {
  it('falls back to literal string in default JS mode instead of throwing', () => {
    const p = RE2JS.compile('abc')

    const text = 'abc'
    for (let input of [MatcherInput.utf16(text), MatcherInput.utf8(text)]) {
      const matchString = p.matcher(input)

      // In JS mode, evaluating a non-existent group outputs literally
      expect(matchString.replaceFirst('$4')).toEqual('$4')
      expect(matchString.replaceFirst('$4', false)).toEqual('$4')
    }
  })

  it('raises error in java mode', () => {
    const p = RE2JS.compile('abc')

    const text = 'abc'
    for (let input of [MatcherInput.utf16(text), MatcherInput.utf8(text)]) {
      const matchString = p.matcher(input)
      expect(() => matchString.replaceFirst('$4', true)).toThrow(
        new RE2JSGroupException('n > number of groups: 4')
      )
    }
  })
})

describe('.groupCount', () => {
  const cases = [
    ['(a)(b(c))d?(e)', 4],
    ['abc', 0],
    ['(a)(b)(c)', 3]
  ]

  it.each(cases)('regexp %p have %p groups', (regexp, count) => {
    const re = RE2JS.compile(regexp)

    expect(re.groupCount()).toEqual(count)
    expect(re.matcher('x').groupCount()).toEqual(count)
    expect(re.matcher(Utils.stringToUtf8ByteArray('x')).groupCount()).toEqual(count)
  })
})

describe('.group', () => {
  const cases = [
    ['xabdez', '(a)(b(c)?)d?(e)', ['abde', 'a', 'b', null, 'e']],
    ['abc', '(a)(b$)?(b)?', ['ab', 'a', null, 'b']],
    ['abc', '(^b)?(b)?c', ['bc', null, 'b']],
    [' a b', '\\b(.).\\b', ['a ', 'a']],
    ['αβξδεφγ', '(.)(..)(...)', ['αβξδεφ', 'α', 'βξ', 'δεφ']],
    [
      '\u03b1\u03b2\u03be\u03b4\u03b5\u03c6\u03b3',
      '(.)(..)(...)',
      ['\u03b1\u03b2\u03be\u03b4\u03b5\u03c6', '\u03b1', '\u03b2\u03be', '\u03b4\u03b5\u03c6']
    ]
  ]

  it.each(cases)('text %p regexp %p output %p', (text, regexp, output) => {
    const p = RE2JS.compile(regexp)

    for (let input of [MatcherInput.utf16(text), MatcherInput.utf8(text)]) {
      const matchString = p.matcher(input)
      expect(matchString.find()).toBe(true)
      expect(matchString.group()).toEqual(output[0])
      for (let i = 0; i < output.length; i++) {
        expect(matchString.group(i)).toEqual(output[i])
      }
      expect(matchString.groupCount()).toEqual(output.length - 1)
    }
  })
})

describe('.find', () => {
  const casesMatch = [
    ['abcdefgh', '.*[aeiou]', 0, 'abcde'],
    ['abcdefgh', '.*[aeiou]', 1, 'bcde'],
    ['abcdefgh', '.*[aeiou]', 2, 'cde'],
    ['abcdefgh', '.*[aeiou]', 3, 'de'],
    ['abcdefgh', '.*[aeiou]', 4, 'e']
  ]

  it.each(casesMatch)(
    'match: text %p regexp %p start %p output %p',
    (text, regexp, start, output) => {
      const p = RE2JS.compile(regexp)

      for (let input of [MatcherInput.utf16(text), MatcherInput.utf8(text)]) {
        const matchString = p.matcher(input)
        expect(matchString.find(start)).toBe(true)
        expect(matchString.group()).toEqual(output)
      }
    }
  )

  const casesNoMatch = [
    ['abcdefgh', '.*[aeiou]', 5],
    ['abcdefgh', '.*[aeiou]', 6],
    ['abcdefgh', '.*[aeiou]', 7]
  ]

  it.each(casesNoMatch)('no match: text %p regexp %p start %p', (text, regexp, start) => {
    const p = RE2JS.compile(regexp)

    for (let input of [MatcherInput.utf16(text), MatcherInput.utf8(text)]) {
      const matchString = p.matcher(input)
      expect(matchString.find(start)).toBe(false)
    }
  })
})

describe('invalid find', () => {
  it('raise error', () => {
    const p = RE2JS.compile('.*')

    const text = 'abcdef'
    for (let input of [MatcherInput.utf16(text), MatcherInput.utf8(text)]) {
      const matchString = p.matcher(input)
      expect(() => matchString.find(10)).toThrow(
        new RE2JSGroupException('start index out of bounds: 10')
      )
    }
  })
})

it('throws on null input reset', () => {
  expect(() => new Matcher(RE2JS.compile('pattern'), null)).toThrow(TypeError)
})

it('throws on null input ctor', () => {
  expect(() => new Matcher(null, 'input')).toThrow('pattern is null')
})

describe('start end before find', () => {
  it('raise error', () => {
    const m = RE2JS.compile('a').matcher('abaca')
    expect(() => m.start()).toThrow(new RE2JSGroupException('perhaps no match attempted'))
  })
})

it('matches updates match information', () => {
  const m = RE2JS.compile('a+').matcher('aaa')
  expect(m.matches()).toBe(true)
  expect(m.group(0)).toEqual('aaa')
})

it('alternation matches', () => {
  const string = '123:foo'
  expect(RE2JS.compile('(?:\\w+|\\d+:foo)').matcher(string).matches()).toBe(true)
  expect(RE2JS.compile('(?:\\d+:foo|\\w+)').matcher(string).matches()).toBe(true)
})

it('match end UTF16', () => {
  // Latin alphabetic chars such as these 5 lower-case, acute vowels have multi-byte UTF-8
  // encodings but fit in a single UTF-16 code, so the final match is at UTF16 offset 5.
  const vowels = '\u00A5\u00E9\u00DF\u00F3\u00F8'
  helperTestMatchEndUTF16(vowels, 5, 5)

  const utf16 = String.fromCodePoint(0x10000, 0x10001, 0x10002)
  expect(utf16).toEqual('\uD800\uDC00\uD800\uDC01\uD800\uDC02')
  helperTestMatchEndUTF16(utf16, 3, 6)
})

describe('groups', () => {
  it('search', () => {
    const p = RE2JS.compile('b(an)*(.)')
    const m = p.matcher('by, band, banana')
    expect(m.lookingAt()).toBe(true)
    m.reset()

    expect(m.find()).toBe(true)
    expect(m.group(0)).toEqual('by')
    expect(m.group(1)).toBeNull()
    expect(m.group(2)).toEqual('y')

    expect(m.find()).toBe(true)
    expect(m.group(0)).toEqual('band')
    expect(m.group(1)).toEqual('an')
    expect(m.group(2)).toEqual('d')

    expect(m.find()).toBe(true)
    expect(m.group(0)).toEqual('banana')
    expect(m.group(1)).toEqual('an')
    expect(m.group(2)).toEqual('a')

    expect(m.find()).toBe(false)
  })

  it('named', () => {
    const p = RE2JS.compile(
      '(?P<baz>f(?P<foo>b*a(?P<another>r+)){0,10})(?P<bag>bag)?(?P<nomatch>zzz)?'
    )
    const m = p.matcher('fbbarrrrrbag')

    expect(m.matches()).toBe(true)
    expect(m.group('baz')).toEqual('fbbarrrrr')
    expect(m.group('foo')).toEqual('bbarrrrr')
    expect(m.group('another')).toEqual('rrrrr')

    expect(m.start('baz')).toEqual(0)
    expect(m.start('foo')).toEqual(1)
    expect(m.start('another')).toEqual(4)
    expect(m.end('baz')).toEqual(9)
    expect(m.end('foo')).toEqual(9)

    expect(m.group('bag')).toEqual('bag')
    expect(m.start('bag')).toEqual(9)
    expect(m.end('bag')).toEqual(12)

    expect(m.group('nomatch')).toBeNull()
    expect(m.start('nomatch')).toEqual(-1)
    expect(m.end('nomatch')).toEqual(-1)

    expect(() => m.group('nonexistent')).toThrow(
      new RE2JSGroupException("group 'nonexistent' not found")
    )
  })

  it('another named', () => {
    const p = RE2JS.compile('(?P<baz>f+)(?P<bag>b+)?')
    const m = p.matcher('ffffbbbbb')

    expect(m.matches()).toBe(true)
    expect(m.group('baz')).toEqual('ffff')
    expect(m.group('bag')).toEqual('bbbbb')

    expect(m.start('baz')).toEqual(0)
    expect(m.start('bag')).toEqual(4)

    expect(m.end('baz')).toEqual(4)
    expect(m.end('bag')).toEqual(9)
  })

  it('second named', () => {
    const p = RE2JS.compile('(?P<baz>f{0,10})(?P<bag>b{0,10})')
    const m = p.matcher('ffffbbbbb')

    expect(m.matches()).toBe(true)
    expect(m.group('baz')).toEqual('ffff')
    expect(m.group('bag')).toEqual('bbbbb')

    expect(m.start('baz')).toEqual(0)
    expect(m.start('bag')).toEqual(4)

    expect(m.end('baz')).toEqual(4)
    expect(m.end('bag')).toEqual(9)
  })

  it('returns all named groups as a dictionary', () => {
    const p = RE2JS.compile('(?P<first>\\w+) (?:(?P<middle>\\w+) )?(?P<last>\\w+)')

    // Test without middle name
    const m1 = p.matcher('John Doe')
    expect(m1.matches()).toBe(true)
    expect(m1.getNamedGroups()).toEqual({
      first: 'John',
      middle: null, // Did not match
      last: 'Doe'
    })

    // Test with middle name
    const m2 = p.matcher('John William Doe')
    expect(m2.matches()).toBe(true)
    expect(m2.getNamedGroups()).toEqual({
      first: 'John',
      middle: 'William',
      last: 'Doe'
    })
  })

  it('prevents Prototype Pollution via __proto__ capture group names', () => {
    // Malicious regex attempting to poison the __proto__ key
    const p = RE2JS.compile('(?P<__proto__>malicious_payload)')
    const m = p.matcher('malicious_payload')

    expect(m.matches()).toBe(true)

    const groups = m.getNamedGroups()

    // The dictionary should correctly store the value without polluting the prototype chain
    expect(groups.__proto__).toBe('malicious_payload') // oxlint-disable-line no-proto

    // Prove that the object's actual prototype is perfectly null
    expect(Object.getPrototypeOf(groups)).toBeNull()

    // Prove that the global Object prototype remains completely untouched
    expect({}.malicious_payload).toBeUndefined()
  })

  it('returns -1 for start and end of unmatched optional named group', () => {
    const p = RE2JS.compile('(?P<first>\\w+) (?:(?P<middle>\\w+) )?(?P<last>\\w+)')
    const m = p.matcher('John Doe')

    expect(m.matches()).toBe(true)

    // middle group didn't match, bounds should be -1
    expect(m.start('middle')).toBe(-1)
    expect(m.end('middle')).toBe(-1)
    expect(m.group('middle')).toBeNull()
  })

  it('throws when getting named groups before match is attempted', () => {
    const p = RE2JS.compile('(?P<first>\\w+)')
    const m = p.matcher('John')

    // We haven't called m.matches() or m.find() yet!
    expect(() => m.getNamedGroups()).toThrow('perhaps no match attempted')
  })
})

it('froup zero width assertions', () => {
  const m = RE2JS.compile('(\\d{2} ?(\\d|[a-z])?)($|[^a-zA-Z])').matcher('22 bored')
  expect(m.find()).toBe(true)
  expect(m.group(1)).toEqual('22')
})

it('pattern longest match', () => {
  const pattern = '(?:a+)|(?:a+ b+)'
  const text = 'xxx aaa bbb yyy'

  const matcher = RE2JS.compile(pattern).matcher(text)
  expect(matcher.find()).toBe(true)
  expect(text.substring(matcher.start(), matcher.end())).toEqual('aaa')

  const longMatcher = RE2JS.compile(pattern, RE2JS.LONGEST_MATCH).matcher(text)
  expect(longMatcher.find()).toBe(true)
  expect(longMatcher.substring(longMatcher.start(), longMatcher.end())).toEqual('aaa bbb')
})

describe('.quoteReplacement', () => {
  describe('default mode (javaMode = false, JS semantics)', () => {
    const cases = [
      ['', ''], // Empty string
      ['hello world', 'hello world'], // No special characters
      ['$1', '$$1'], // Single dollar sign
      ['\\', '\\'], // Backslash shouldn't be escaped in JS mode
      ['hello $1 \\ world', 'hello $$1 \\ world'], // Mixed characters
      ['$$', '$$$$'], // Multiple dollar signs
      ['\\\\', '\\\\'], // Multiple backslashes
      ['$name', '$$name'], // Named group reference
      ['$&', '$$&'], // Entire match reference
      ['$1$2$3', '$$1$$2$$3'], // Sequential references
      ['\\$1\\', '\\$$1\\'] // Mixed sequential
    ]

    it.each(cases)('input %p expected %p', (input, expected) => {
      // Should default to JS mode if omitted
      expect(Matcher.quoteReplacement(input)).toEqual(expected)
      expect(Matcher.quoteReplacement(input, false)).toEqual(expected)
    })
  })

  describe('java mode (javaMode = true)', () => {
    const cases = [
      ['', ''], // Empty string
      ['hello world', 'hello world'], // No special characters
      ['$1', '\\$1'], // Single dollar sign
      ['\\', '\\\\'], // Single backslash
      ['hello $1 \\ world', 'hello \\$1 \\\\ world'], // Mixed characters
      ['$$', '\\$\\$'], // Multiple dollar signs
      ['\\\\', '\\\\\\\\'], // Multiple backslashes
      ['$name', '\\$name'], // Named group reference
      ['$&', '\\$&'], // Entire match reference
      ['$1$2$3', '\\$1\\$2\\$3'], // Sequential references
      ['\\$1\\', '\\\\\\$1\\\\'] // Mixed sequential
    ]

    it.each(cases)('input %p expected %p', (input, expected) => {
      expect(Matcher.quoteReplacement(input, true)).toEqual(expected)
    })
  })
})

describe('Replacement String Injection Prevention', () => {
  it('should safely replace user input in default JS mode', () => {
    const maliciousUserInput = '$1' // Attempts to reference capture group 1
    const safeReplacement = Matcher.quoteReplacement(maliciousUserInput) // Defaults to false

    // Pattern captures "world" into group 1
    const matcher = RE2JS.compile('(world)').matcher('hello world')

    // If vulnerable, it would output "hello world" (evaluating $1)
    // If fixed, it outputs "hello $1" (treating $1 as a literal string via $$1)
    expect(matcher.replaceAll(safeReplacement)).toEqual('hello $1')
    expect(matcher.replaceAll(safeReplacement, false)).toEqual('hello $1')
  })

  it('should safely replace user input in Java mode', () => {
    const maliciousUserInput = '$1'
    const safeReplacement = Matcher.quoteReplacement(maliciousUserInput, true)

    const matcher = RE2JS.compile('(world)').matcher('hello world')

    // Must output "hello $1" exactly, treating it as a literal string via \$1
    expect(matcher.replaceAll(safeReplacement, true)).toEqual('hello $1')
  })
})

describe('Java-mode group references follow re2j', () => {
  it('takes the longest run of digits that is a valid group number', () => {
    const re = RE2JS.compile('(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)(k)')
    expect(re.matcher('abcdefghijk').replaceAll('$11', true)).toBe('k')
    expect(re.matcher('abcdefghijk').replaceAll('$12', true)).toBe('a2')
    expect(re.matcher('abcdefghijk').replaceAll('$111', true)).toBe('k1')
    expect(re.matcher('abcdefghijk').replaceAll('$0x', true)).toBe('abcdefghijkx')
    // "00" is still group 0, so both digits are consumed (as in re2j)
    expect(re.matcher('abcdefghijk').replaceAll('$00', true)).toBe('abcdefghijk')
  })

  it('agrees with the JS-mode rule for the same references', () => {
    const re = RE2JS.compile('(x)(y)')
    expect(re.matcher('xy').replaceAll('$10|$21', true)).toBe(
      re.matcher('xy').replaceAll('$10|$21')
    )
  })
})

describe('Lone surrogates in patterns', () => {
  // A lone surrogate in the pattern only matches an unpaired surrogate in the input; the
  // literal fast path and prefix search must not find it inside a surrogate pair.
  const pair = '\uD800\uDC00'

  it('does not match half of a surrogate pair', () => {
    expect(RE2JS.compile('\\x{DC00}').test(pair)).toBe(false)
    expect(RE2JS.compile('\\x{DC00}').test('a\uDC00')).toBe(true)
    expect(RE2JS.compile('\uDC00').test(pair)).toBe(false)
    expect(RE2JS.compile('\\x{D800}').test(pair)).toBe(false)
    expect(RE2JS.compile('\\x{D800}').test('\uD800a')).toBe(true)
    expect(RE2JS.compile('\\x{DC00}x').test(`${pair}x`)).toBe(false)
    expect(RE2JS.compile('\\x{DC00}x').test('\uDC00x')).toBe(true)
  })

  it('keeps surrogates out of the literal prefix', () => {
    const re2 = RE2JS.compile('ab\\x{DC00}c').re2()
    expect(re2.prefix).toBe('ab')
    expect(re2.prefixComplete).toBe(false)
  })

  it('agrees between the literal fast path and the engines', () => {
    const literal = RE2JS.compile('\\x{DC00}')
    const viaEngine = RE2JS.compile('\\x{DC00}|zzz')
    for (const s of [pair, '\uDC00', 'x\uDC00\uD800', '\uD83D\uDE00\uDC00']) {
      expect(literal.test(s)).toBe(viaEngine.test(s))
      expect(Array.from(literal.matchAll(s), (m) => m.index)).toEqual(
        Array.from(viaEngine.matchAll(s), (m) => m.index)
      )
    }
  })
})

describe('index arguments must be integers', () => {
  // Java's int parameters rule these out; in JS they used to index the wrong slot or corrupt
  // positions (find('1') concatenated the string into offsets, group(1.5) read a wrong slot).
  it('find(start)', () => {
    const m = RE2JS.compile('b').matcher('abab')
    for (const start of [Number.NaN, 1.5, '1', Infinity, -1, 5]) {
      expect(() => m.find(start)).toThrow('start index out of bounds')
    }
    expect(m.find(1)).toBe(true)
    expect(m.start()).toBe(1)
    expect(m.find(4)).toBe(false)
  })

  it('group(), start() and end()', () => {
    const m = RE2JS.compile('(a)(b)').matcher('ab')
    expect(m.find()).toBe(true)
    for (const group of [Number.NaN, 1.5, -1, 3]) {
      expect(() => m.group(group)).toThrow('Group index out of bounds')
      expect(() => m.start(group)).toThrow('Group index out of bounds')
      expect(() => m.end(group)).toThrow('Group index out of bounds')
    }
    expect(m.group(2)).toBe('b')
  })
})

// The submatches are looked for in the text of the match alone (RE2.submatches), but what
// comes after the match still decides \b, $ and (?m)$ at its end.
describe('groups of a match that is followed by more text', () => {
  const groups = (pattern, input, flags = 0) => {
    const m = RE2JS.compile(pattern, flags).matcher(input)
    if (!m.find()) return null
    const out = []
    for (let i = 0; i <= m.groupCount(); i++)
      out.push(m.start(i) < 0 ? null : [m.start(i), m.end(i)])
    return out
  }
  const bytes = (s) => new TextEncoder().encode(s)
  // An alternative that never matches here and makes the program too large for the
  // backtracker, so that the NFA does the work
  const viaNfa = (pattern) => `${pattern}|q{600}`

  it.each([
    // $ is not at the end of the match unless the text ends there
    ['(a)$|(a)', 'ab', [[0, 1], null, [0, 1]]],
    ['(a)$|(a)', 'a', [[0, 1], [0, 1], null]],
    ['(a)\\z|(a)', 'ab', [[0, 1], null, [0, 1]]],
    // \b and \B look at the character after the match
    ['(a)\\b|(a)', 'ab', [[0, 1], null, [0, 1]]],
    ['(a)\\b|(a)', 'a b', [[0, 1], [0, 1], null]],
    ['(a)\\b|(a)', 'a\u00e9', [[0, 1], [0, 1], null]],
    ['(a)\\b|(a)', 'a\u{1F600}', [[0, 1], [0, 1], null]],
    ['(a)\\B|(a)', 'ab', [[0, 1], [0, 1], null]],
    ['(a)\\B|(a)', 'a b', [[0, 1], null, [0, 1]]],
    // (?m)$ is before a newline
    ['(?m)(a)$|(a)', 'a\nb', [[0, 1], [0, 1], null]],
    ['(?m)(a)$|(a)', 'ab', [[0, 1], null, [0, 1]]],
    // an empty match at the start of the text
    ['()\\b|(a)', 'ab', [[0, 0], [0, 0], null]],
    ['()\\B|(a)', 'ab', [[0, 1], null, [0, 1]]],
    ['()$|(a)', 'ab', [[0, 1], null, [0, 1]]],
    // and one at its end
    [
      'x()$',
      'ax',
      [
        [1, 2],
        [2, 2]
      ]
    ],
    // one-pass programs: a sequence anchored at the start needs no $ to be one
    [
      '^(foo\\B)',
      'foobar',
      [
        [0, 3],
        [0, 3]
      ]
    ],
    [
      '^(foo\\b)',
      'foo bar',
      [
        [0, 3],
        [0, 3]
      ]
    ],
    [
      '^(-\\b)',
      '-a',
      [
        [0, 1],
        [0, 1]
      ]
    ],
    [
      '^(\\b)',
      'word',
      [
        [0, 0],
        [0, 0]
      ]
    ],
    [
      '\\A(\\d\\d)(\\B)',
      '2026-12',
      [
        [0, 2],
        [0, 2],
        [2, 2]
      ]
    ],
    [
      '(?m)^(a)($)',
      'a\nb',
      [
        [0, 1],
        [0, 1],
        [1, 1]
      ]
    ],
    [
      '^(a)(\\b)',
      'a\u{1F600}',
      [
        [0, 1],
        [0, 1],
        [1, 1]
      ]
    ]
  ])('%s on %j', (pattern, text, expected) => {
    for (const input of [text, bytes(text)]) {
      expect(groups(pattern, input)).toEqual(expected)
      expect(groups(viaNfa(pattern), input)).toEqual(expected)
    }
  })

  it('asks the input for the context in the one-pass engine too', () => {
    // These run in one pass, which reads the context off the runes around a position; at
    // the end of the match that is the end of the input, not of the text
    for (const pattern of ['^(foo\\B)', '^(-\\b)', '^(\\b)', '\\A(\\d\\d)(\\B)']) {
      expect(RE2JS.compile(pattern).re2().onepass, pattern).not.toBe(null)
    }
    const m = RE2JS.compile('^(foo\\B)').matcher('foobar')
    expect(m.lookingAt()).toBe(true)
    expect(m.group(1)).toBe('foo')
    expect(RE2JS.compile('^(foo\\B)').matcher('foobar').replaceAll('<$1>')).toBe('<foo>bar')
    expect(Array.from(RE2JS.compile('^(\\w+\\b)').matchAll('word next'), (x) => x[1])).toEqual([
      'word'
    ])
  })

  it('takes the alternative that ends where the match does', () => {
    // matches() found (ab); (a) also matches at the start, but not all of the text
    const whole = RE2JS.compile('(a)|(ab)').matcher('ab')
    expect(whole.matches()).toBe(true)
    expect([whole.group(1), whole.group(2)]).toEqual([null, 'ab'])
    const prefix = RE2JS.compile('(a)|(ab)').matcher('ab')
    expect(prefix.lookingAt()).toBe(true)
    expect([prefix.group(1), prefix.group(2)]).toEqual(['a', null])
    // the longest match, and its first way of matching
    const longest = RE2JS.compile('(a|ab)(c|bcd)?', RE2JS.LONGEST_MATCH).matcher('abcd')
    expect(longest.find()).toBe(true)
    expect([longest.group(0), longest.group(1), longest.group(2)]).toEqual(['abcd', 'a', 'bcd'])
  })

  it('finds the groups of a match that starts later, with lookbehinds too', () => {
    expect(groups('(b)|(ab)', 'aab')).toEqual([[1, 3], null, [1, 3]])
    expect(groups(viaNfa('(b)|(ab)'), 'aab')).toEqual([[1, 3], null, [1, 3]])
    const re = RE2JS.compile('(?<=a)(b)|(?<!a)(c)', RE2JS.LOOKBEHINDS)
    expect(Array.from(re.matchAll('abcacb c'), (m) => [m.index, m[1], m[2]])).toEqual([
      [1, 'b', undefined],
      [2, undefined, 'c'],
      [7, undefined, 'c']
    ])
  })
})

// "$<" without a ">" after it is two characters. Looking for the ">" from every "$<" to the
// end of the replacement took the square of its length, for every match.
describe('a replacement of many "$<" is read once', () => {
  it('looks for ">" once when there is none', () => {
    const matcher = RE2JS.compile('(?P<n>a)').matcher('a-a')
    const original = String.prototype.indexOf
    let searches = 0
    String.prototype.indexOf = function (needle, from) {
      if (needle === '>') searches++
      return original.call(this, needle, from)
    }
    let result
    try {
      result = matcher.replaceAll('$<'.repeat(5000))
    } finally {
      String.prototype.indexOf = original
    }
    expect(result).toBe(`${'$<'.repeat(5000)}-${'$<'.repeat(5000)}`)
    expect(searches).toBe(2) // once for each of the two matches
  })

  it('still reads names as String.prototype.replace does', () => {
    const re = RE2JS.compile('(?P<n>a)(?P<m>b)?')
    const native = /(?<n>a)(?<m>b)?/g
    for (const text of ['ab', 'a', 'xab-a']) {
      for (const template of [
        '$<n>$<$<m>$<x$<',
        '[$<m>|$<n>|$<nope>|$<]',
        '$<$<$<n>',
        '$<n$<n>>',
        '$<',
        '$<>',
        '$<n>$<'
      ]) {
        expect(re.matcher(text).replaceAll(template), `${template} on ${text}`).toBe(
          text.replace(native, template)
        )
      }
    }
  })
})
