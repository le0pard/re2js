import { expect, describe, it } from 'vitest'
import { RE2 } from '../RE2.js'
import { OnePass } from '../OnePass.js'
import { Inst } from '../Inst.js'
import { Utils } from '../Utils.js'

describe('OnePass Compiler', () => {
  it('rejects unanchored patterns', () => {
    // OnePass requires strictly anchored patterns to avoid powerset explosion
    const re = RE2.compile('abc')
    expect(re.onepass).toBeNull()
  })

  it('accepts simple anchored patterns', () => {
    const re = RE2.compile('^abc$')
    expect(re.onepass).not.toBeNull()
  })

  it('accepts valid 1-unambiguous patterns with captures', () => {
    const re = RE2.compile('^a(b|c)d$')
    expect(re.onepass).not.toBeNull()
  })

  it('rejects ambiguous patterns (e.g. overlapping alternations)', () => {
    // (b|.*) makes it mathematically ambiguous which branch to take when encountering 'b'
    // because both branches are valid paths.
    const re = RE2.compile('^a(b|.*)c$')
    expect(re.onepass).toBeNull()
  })

  it('rejects patterns with unanchored ends if alternations exist', () => {
    // (foo|bar) creates a true Inst.ALT. If the pattern isn't strictly anchored at the end,
    // the DFA cannot confidently resolve the state tree, so it must fall back to NFA.
    const re = RE2.compile('^a(foo|bar)')
    expect(re.onepass).toBeNull()
  })
})

describe("Go's onePassTests (regexp/onepass_test.go)", () => {
  it.each([
    ['^(?:a|(?:a*))$', false],
    ['^(?:(a)|(?:a*))$', false],
    ['^(?:(?:(?:.(?:$))?))$', true],
    ['^abcd$', true],
    ['^abcd', true],
    ['^(?:(?:a{0,})*?)$', false],
    ['^(?:(?:a+)*)$', true],
    ['^(?:(?:a|(?:aa)))$', true],
    // Go: true. The class is empty, and re2js simplifies the whole pattern to "no match" (a
    // program that only fails), so there is nothing to run one-pass.
    ['^(?:[^\\s\\S])$', false],
    ['^(?:(?:a{3,4}){0,})$', false],
    ['^(?:(?:(?:a*)+))$', true],
    ['^[a-c]+$', true],
    ['^[a-c]*$', true],
    ['^(?:a*)$', true],
    ['^(?:(?:aa)|a)$', true],
    ['^[a-c]*', false],
    ['^...$', true],
    ['^...', true],
    ['^(?:a|(?:aa))$', true],
    ['^a((b))c$', true],
    ['^a.[l-nA-Cg-j]?e$', true],
    ['^a((b))$', true],
    ['^a(?:(b)|(c))c$', true],
    ['^a(?:(b*)|(c))c$', false],
    ['^a(?:b|c)$', true],
    ['^a(?:b?|c)$', true],
    ['^a(?:b?|c?)$', false],
    ['^a(?:b?|c+)$', true],
    ['^a(?:b+|(bc))d$', false],
    ['^a(?:bc)+$', true],
    ['^a(?:[bcd])+$', true],
    ['^a((?:[bcd])+)$', true],
    ['^a(:?b|c)*d$', true],
    ['^.bc(d|e)*$', true],
    ['^(?:(?:aa)|.)$', false],
    ['^(?:(?:a{1,2}){1,2})$', false],
    [`^l${'o'.repeat(2 << 8)}ng$`, true]
  ])('%s is one-pass: %s', (pattern, isOnePass) => {
    expect(RE2.compile(pattern).onepass !== null).toBe(isOnePass)
  })

  it('never matches the empty class that Go runs one-pass', () => {
    const re = RE2.compile('^(?:[^\\s\\S])$')
    for (const text of ['', 'a', ' ', '\n']) {
      expect(re.match(text)).toBe(false)
    }
  })

  it('runs one-pass programs (onePassTests1, golang.org/issue/11905)', () => {
    const re = RE2.compile('^a(/b+(#c+)*)*$')
    expect(re.onepass).not.toBeNull()
    expect(re.match('a/b#c')).toBe(true)
  })
})

describe('OnePass Execution', () => {
  it('correctly matches and captures groups (flattened alt)', () => {
    const re = RE2.compile('^a(b|c)d$')
    // Verify it successfully compiled into the OnePass DFA
    expect(re.onepass).not.toBeNull()

    // Test matching branch 1
    const match1 = re.findSubmatch('abd')
    expect(match1).not.toBeNull()
    expect(match1[0]).toBe('abd')
    expect(match1[1]).toBe('b')

    // Test matching branch 2
    const match2 = re.findSubmatch('acd')
    expect(match2).not.toBeNull()
    expect(match2[0]).toBe('acd')
    expect(match2[1]).toBe('c')

    // Test failure
    const match3 = re.findSubmatch('add')
    expect(match3).toBeNull()
  })

  it('executes true Inst.ALT branches correctly', () => {
    // Because 'foo' and 'bar' are multi-char strings, the parser cannot flatten them.
    // This forces the OnePass engine to properly navigate an Inst.ALT table.
    const re = RE2.compile('^(?:foo|bar)$')
    expect(re.onepass).not.toBeNull()

    const match1 = re.findSubmatch('foo')
    expect(match1).not.toBeNull()
    expect(match1[0]).toBe('foo')

    const match2 = re.findSubmatch('bar')
    expect(match2).not.toBeNull()
    expect(match2[0]).toBe('bar')
  })

  it('executes safely with UTF-8 byte inputs', () => {
    const re = RE2.compile('^a(b|c)d$')
    expect(re.onepass).not.toBeNull()

    const utf8Input = Utils.stringToUtf8ByteArray('abd')
    const match = re.findUTF8Submatch(utf8Input)

    expect(match).not.toBeNull()
    expect(Utils.utf8ByteArrayToString(match[0])).toBe('abd')
    expect(Utils.utf8ByteArrayToString(match[1])).toBe('b')
  })

  it('handles character classes correctly', () => {
    const re = RE2.compile('^a[x-z]+d$')
    expect(re.onepass).not.toBeNull()

    const match = re.findSubmatch('axyzd')
    expect(match).not.toBeNull()
    expect(match[0]).toBe('axyzd')
  })
})

describe('Special cases', () => {
  it('properly collapses ambiguous AST paths in OnePass', () => {
    // This specific regex caused a regression in the original Go codebase.
    // It tests whether the OnePass compiler correctly rewrites common overlapping
    // constructs (A:BD) to ensure 1-unambiguous DFA evaluation.
    const re = RE2.compile('^a(/b+(#c+)*)*$')

    // Ensure that it successfully compiled into the high-speed OnePass engine
    // rather than bailing out to the NFA fallback.
    expect(re.onepass).not.toBeNull()

    // Ensure it correctly executes
    expect(re.match('a/b#c')).toBe(true)
    expect(re.match('a/b#c/b#c#c')).toBe(true)
    expect(re.match('a/b#c/x')).toBe(false)
  })

  it('safely rejects unanchored ambiguous OnePass attempts', () => {
    const re = RE2.compile('^a(?:b+|(bc))d$')
    // Ambiguous overlap between b+ and bc. The DFA cannot know which path
    // to confidently take without backtracking, so it must bail out.
    expect(re.onepass).toBeNull()
  })

  it('safely accepts extremely long repetitions in OnePass', () => {
    const longTarget = 'o'.repeat(512)
    const re = RE2.compile(`^l${longTarget}ng$`)

    expect(re.onepass).not.toBeNull()
    expect(re.match(`l${longTarget}ng`)).toBe(true)
  })

  it('checks chains of empty instructions as long as the program limit allows', () => {
    // 900 instructions that consume nothing (300 empty groups, three each) lead to the rune:
    // about the longest chain a one-pass program (under 1000 instructions) can have. The
    // check walks it with an explicit stack; the length must not change what it computes.
    const groups = 300
    const re = RE2.compile(`^${'()'.repeat(groups)}a$`)
    expect(re.onepass).not.toBeNull()

    const match = re.findSubmatch('a')
    expect(match).toHaveLength(groups + 1)
    expect(match[0]).toBe('a')
    expect(match.slice(1).every((group) => group === '')).toBe(true)
    expect(re.findSubmatch('aa')).toBeNull()
    expect(re.findSubmatch('')).toBeNull()

    // and nested as deep as groups may nest: 250 captures open before the rune, 250 close after
    const nested = RE2.compile(`^${'('.repeat(250)}a${')'.repeat(250)}$`)
    expect(nested.onepass).not.toBeNull()
    expect(nested.findSubmatch('a').every((group) => group === 'a')).toBe(true)

    // a?a?a?... is ambiguous: the same walk, as deep, has to report that as well
    const ambiguous = RE2.compile(`^${'a?'.repeat(300)}$`)
    expect(ambiguous.onepass).toBeNull()
    expect(ambiguous.match('a'.repeat(300))).toBe(true)
    expect(ambiguous.match('a'.repeat(301))).toBe(false)
  })
})

// The one-pass program is a second program next to the compiled one. Building it must not cost
// more than it is worth: a copy of every rune table before anything is known about the program,
// or a table per instruction for a class of any size, turned a few KB of pattern into gigabytes.
describe('memory of the one-pass program', () => {
  // The class [\x{100}\x{102}\x{104}...] with the given number of one-rune ranges
  const ranges = (count) =>
    `[${Array.from({ length: count }, (_, i) => `\\x{${(0x100 + 2 * i).toString(16)}}`).join('')}]`

  // Runs fn with the table budget set to bytes
  const withTableBytes = (bytes, fn) => {
    const saved = OnePass.MAX_TABLE_BYTES
    OnePass.MAX_TABLE_BYTES = bytes
    try {
      return fn()
    } finally {
      OnePass.MAX_TABLE_BYTES = saved
    }
  }

  // Compiles pattern, then counts how often OnePass.compile reads a rune table of its program
  const runeTableReads = (pattern) => {
    const prog = RE2.compile(pattern).prog
    let reads = 0
    for (const inst of prog.inst) {
      const runes = inst.runes
      Object.defineProperty(inst, 'runes', {
        get() {
          reads++
          return runes
        }
      })
    }
    return [OnePass.compile(prog), reads]
  }

  it('does not check a program of 1000 instructions or more', () => {
    expect(OnePass.MAX_INST).toBe(1000)
    // ^a{n}$ is n + 4 instructions
    expect(RE2.compile(`^a{995}$`).prog.numInst()).toBe(999)
    expect(RE2.compile(`^a{995}$`).onepass).not.toBeNull()
    expect(RE2.compile(`^a{996}$`).onepass).toBeNull()
  })

  it('does not touch the rune tables of a program it will not check', () => {
    // The copy came before the test of the length, with a private copy of every table
    const [onepass, reads] = runeTableReads(`^a{996}$`)
    expect(onepass).toBeNull()
    expect(reads).toBe(0)
  })

  it('does not touch them for the reported pattern either', () => {
    // 2.7 KB, 300,004 instructions of 1368 runes each: 2 GB as private copies
    const [onepass, reads] = runeTableReads(`^${'\\pL{1000}'.repeat(300)}$`)
    expect(onepass).toBeNull()
    expect(reads).toBe(0)
  })

  it('shares rune tables with the compiled program instead of copying them', () => {
    const re = RE2.compile('^a.b(?s:.)$')
    expect(re.onepass).not.toBeNull()
    let shared = 0
    re.prog.inst.forEach((inst, pc) => {
      if ([Inst.RUNE1, Inst.RUNE_ANY, Inst.RUNE_ANY_NOT_NL].includes(inst.op)) {
        expect(re.onepass.inst[pc].runes, `pc ${pc}`).toBe(inst.runes)
        shared++
      }
    })
    expect(shared).toBe(4)
    expect(re.match('axb\n')).toBe(true)
    expect(re.match('a\nb.')).toBe(false)
  })

  it('builds its tables against a budget', () => {
    expect(OnePass.MAX_TABLE_BYTES).toBe(8 << 20)

    // A table of r runes and its next table take 4 * (r + r / 2 + 1) bytes. ^[a-c][d-f][g-i]$:
    // three classes of one range (16 bytes each), ^ with a copy of the table of the class it
    // leads to (16), and $, which leads to the match (4): 68 bytes.
    const onePass = (pattern) => RE2.compile(pattern).onepass !== null
    expect(withTableBytes(68, () => onePass('^[a-c][d-f][g-i]$'))).toBe(true)
    expect(withTableBytes(67, () => onePass('^[a-c][d-f][g-i]$'))).toBe(false)
    // ^a$: a (16), ^ with a copy of its table (16) and $ (4)
    expect(withTableBytes(36, () => onePass('^a$'))).toBe(true)
    expect(withTableBytes(35, () => onePass('^a$'))).toBe(false)
    // every instruction that consumes nothing pays for a copy of the table it leads to: the
    // two opening captures for that of a (16 each), the two closing ones for that of $ (4 each)
    expect(withTableBytes(36 + 2 * 16 + 2 * 4, () => onePass('^((a))$'))).toBe(true)
    expect(withTableBytes(36 + 2 * 16 + 2 * 4 - 1, () => onePass('^((a))$'))).toBe(false)
  })

  it('still matches a pattern that is over the budget, with the other engines', () => {
    const pattern = '^([a-c])([d-f]+)(?:[g-i]|x)$'
    const expected = RE2.compile(pattern).findSubmatch('beefx')
    expect(expected).toEqual(['beefx', 'b', 'eef'])
    withTableBytes(10, () => {
      const re = RE2.compile(pattern)
      expect(re.onepass).toBeNull()
      expect(re.findSubmatch('beefx')).toEqual(expected)
      expect(re.findSubmatch('beefz')).toBeNull()
    })
  })

  it('does not run a class repeated 990 times in one pass when the tables exceed 8 MB', () => {
    // 800 ranges are 1600 runes: 9604 bytes of tables per instruction
    const cls = ranges(800)
    const fits = RE2.compile(`^${cls}{800}$`) // 7.7 MB
    expect(fits.onepass).not.toBeNull()
    const tooLarge = RE2.compile(`^${cls}{990}$`) // 9.5 MB
    expect(tooLarge.prog.numInst()).toBeLessThan(OnePass.MAX_INST)
    expect(tooLarge.onepass).toBeNull()

    const text = String.fromCodePoint(0x100 + 2 * 799).repeat(990)
    expect(tooLarge.match(text)).toBe(true)
    expect(tooLarge.match(`${text}x`)).toBe(false)
    expect(fits.match(text.slice(0, 800))).toBe(true)
    expect(fits.match(text)).toBe(false)
  })

  it('does not copy a class to hundreds of empty instructions in front of it', () => {
    // 300 empty groups are 900 instructions that consume nothing; each would get a copy of
    // the table of the class behind them: 8.6 MB
    const cls = ranges(800)
    const re = RE2.compile(`^${'()'.repeat(300)}${cls}$`)
    expect(re.prog.numInst()).toBeLessThan(OnePass.MAX_INST)
    expect(re.onepass).toBeNull()
    const match = re.findSubmatch(String.fromCodePoint(0x100))
    expect(match).toHaveLength(301)
    expect(match[0]).toBe(String.fromCodePoint(0x100))
    expect(re.findSubmatch('a')).toBeNull()

    // with a small class the same shape is one-pass, as before
    expect(RE2.compile(`^${'()'.repeat(300)}[a-c]$`).onepass).not.toBeNull()
  })
})
