import { Codepoint } from './Codepoint.js'
import { RE2Flags } from './RE2Flags.js'
import { Unicode } from './Unicode.js'
import { UnicodeTables } from './UnicodeTables.js'
import { UnicodeRangeTable } from './UnicodeRangeTable.js'
import { PERL_GROUPS, POSIX_GROUPS } from './CharGroup.js'
import { Utils } from './Utils.js'
import { CharClass } from './CharClass.js'
import { RE2JSSyntaxException } from './exceptions.js'
import { Regexp } from './Regexp.js'

// StringIterator: a stream of runes with an opaque cursor, permitting
// rewinding.  The units of the cursor are not specified beyond the
// fact that ASCII characters are single width.  (Cursor positions
// could be UTF-8 byte indices, UTF-16 code indices or rune indices.)
//
// In particular, be careful with:
// - skip: only use this to advance over ASCII characters
//   since these always have a width of 1.
// - skipString: only use this to advance over strings which are
//   known to be at the current position, e.g. due to prior call to
//   lookingAt().
// Only use pop() to advance over possibly non-ASCII runes.
class StringIterator {
  constructor(str) {
    this.str = str
    this.position = 0
  }

  // Returns the cursor position.  Do not interpret the result!
  pos() {
    return this.position
  }

  // Resets the cursor position to a previous value returned by pos().
  rewindTo(pos) {
    this.position = pos
  }

  // Returns true unless the stream is exhausted.
  more() {
    return this.position < this.str.length
  }

  // Returns the rune at the cursor position.
  // Precondition: |more()|.
  peek() {
    return this.str.codePointAt(this.position)
  }

  // Advances the cursor by |n| positions, which must be ASCII runes.
  //
  // (In practise, this is only ever used to skip over regexp
  // metacharacters that are ASCII, so there is no numeric difference
  // between indices into  UTF-8 bytes, UTF-16 codes and runes.)
  skip(n) {
    this.position += n
  }

  // Advances the cursor by the number of cursor positions in |s|.
  skipString(s) {
    this.position += s.length
  }

  // Returns the rune at the cursor position, and advances the cursor
  // past it.  Precondition: |more()|.
  pop() {
    const r = this.str.codePointAt(this.position)
    this.position += Utils.charCount(r)
    return r
  }

  lookingAt(s) {
    return this.str.startsWith(s, this.position)
  }

  // Returns the rest of the pattern as a Java UTF-16 string.
  rest() {
    return this.str.substring(this.position)
  }

  // Returns the substring from |beforePos| to the current position.
  // |beforePos| must have been previously returned by |pos()|.
  from(beforePos) {
    return this.str.substring(beforePos, this.position)
  }

  toString() {
    return this.rest()
  }
}
/**
 * A parser of regular expression patterns.
 *
 * The only public entry point is {@link #parse(String pattern, int flags)}.
 */
class Parser {
  // Unexpected error
  static ERR_INTERNAL_ERROR = 'regexp/syntax: internal error'

  // Parse errors
  static ERR_INVALID_CHAR_RANGE = 'invalid character class range'
  static ERR_INVALID_ESCAPE = 'invalid escape sequence'
  static ERR_INVALID_NAMED_CAPTURE = 'invalid named capture'
  static ERR_INVALID_PERL_OP = 'invalid or unsupported Perl syntax'
  static ERR_INVALID_REPEAT_OP = 'invalid nested repetition operator'
  static ERR_INVALID_REPEAT_SIZE = 'invalid repeat count'
  static ERR_MISSING_BRACKET = 'missing closing ]'
  static ERR_MISSING_PAREN = 'missing closing )'
  static ERR_MISSING_REPEAT_ARGUMENT = 'missing argument to repetition operator'
  static ERR_TRAILING_BACKSLASH = 'trailing backslash at end of expression'
  static ERR_DUPLICATE_NAMED_CAPTURE = 'duplicate capture group name'
  static ERR_UNEXPECTED_PAREN = 'unexpected )'
  static ERR_NESTING_DEPTH = 'expression nests too deeply'
  static ERR_LARGE = 'expression too large'
  static ERR_INVALID_CAPTURE_IN_LOOKBEHIND = 'invalid capture in lookbehind'

  // maxHeight is the maximum height of a regexp parse tree.
  // It is somewhat arbitrarily chosen, but the idea is to be large enough
  // that no one will actually hit in real use but at the same time small enough
  // that recursion on the Regexp tree will not hit the 1GB Go stack limit.
  // The maximum amount of stack for a single recursive frame is probably
  // closer to 1kB, so this could potentially be raised, but it seems unlikely
  // that people have regexps nested even this deeply.
  // We ran a test on Google's C++ code base and turned up only
  // a single use case with depth > 100; it had depth 128.
  // Using depth 1000 should be plenty of margin.
  // As an optimization, we don't even bother calculating heights
  // until we've allocated at least maxHeight Regexp structures.
  static MAX_HEIGHT = 1000

  // MAX_GROUP_DEPTH is the maximum depth to which groups (capturing or not,
  // flag groups and lookbehinds alike) may be nested.
  //
  // Go and RE2 have no such limit. They bound the height of the tree (Go) or
  // nothing (RE2), and a non-capturing group adds no height. But every level
  // of grouping makes the parser go over what the levels inside it have
  // built: the concatenation or alternation of an inner group is hoisted into
  // the one around it, which copies it, and an alternation is factored again
  // from the start, because factoring a list twice is not the same as
  // factoring it once. That work is (number of levels) x (size of the
  // contents), quadratic in the length of a pattern such as
  // (?:(?:(?:a|b)|c)|d)..., and it cannot be avoided without building other
  // trees than Go does. So the number of levels is bounded instead, as PCRE2
  // and the Rust regex crate do; the value is their default. Patterns written
  // by people stay far below it: the comment on maxHeight above reports a
  // deepest nesting of 128 in a large code base.
  static MAX_GROUP_DEPTH = 250

  // maxSize is the maximum size of a compiled regexp in Insts.
  // It too is somewhat arbitrarily chosen, but the idea is to be large enough
  // to allow significant regexps while at the same time small enough that
  // the compiled form will not take up too much memory.
  // Go uses the same 128 MB budget with its 40-byte Inst (3.3 million instructions). A JS Inst
  // object with its program array slot costs about 96 bytes, so the same budget allows
  // about 1.4 million instructions, which roughly corresponds to a 1.4 MB regexp.
  static MAX_SIZE = 1398101 // 128 << 20 / 96 (instSize measured for the JS Inst object)

  // maxRunes is the maximum number of runes allowed in a regexp tree
  // counting the runes in all the nodes.
  // Ignoring character classes p.numRunes is always less than the length of the regexp.
  // Character classes can make it much larger: each \pL adds 1292 runes.
  // 128 MB is enough for 32M runes, which is over 26k \pL instances.
  // Note that repetitions do not make copies of the rune slices,
  // so \pL{1000} is only one rune slice, not 1000.
  // We could keep a cache of character classes we've seen,
  // so that all the \pL we see use the same rune list,
  // but that doesn't remove the problem entirely:
  // consider something like [\pL01234][\pL01235][\pL01236]...[\pL^&*()].
  // And because the Rune slice is exposed directly in the Regexp,
  // there is not an opportunity to change the representation to allow
  // partial sharing between different character classes.
  // So the limit is the best we can do.
  static MAX_RUNES = 33554432 // 128 << 20 / 4 (runeSize, int32 is 4 bytes)

  // RangeTables are represented as int[][], a list of triples (start, end,
  // stride).
  static ANY_TABLE = new UnicodeRangeTable(new Uint32Array([0, Unicode.MAX_RUNE, 1]))

  // Ascii tables
  static ASCII_TABLE = new UnicodeRangeTable(new Uint32Array([0, 0x7f, 1]))
  static ASCII_FOLD_TABLE = new UnicodeRangeTable(
    new Uint32Array([
      0,
      0x7f,
      1,
      0x017f,
      0x017f,
      1, // Old English long s (ſ), folds to S/s.
      0x212a,
      0x212a,
      1 // Kelvin K, folds to K/k.
    ])
  )

  // unicodeTable() returns the Unicode RangeTable identified by name
  // and the table of additional fold-equivalent code points.
  // Returns null if |name| does not identify a Unicode character range.
  static unicodeTable(name) {
    if (name === 'Any') {
      return { tab: Parser.ANY_TABLE, fold: Parser.ANY_TABLE, sign: +1 }
    }
    if (name === 'Ascii') {
      return { tab: Parser.ASCII_TABLE, fold: Parser.ASCII_FOLD_TABLE, sign: +1 }
    }
    if (name === 'Assigned') {
      // Assigned is the mathematical inversion of Cn (Unassigned)
      return {
        tab: UnicodeTables.CATEGORIES.get('Cn'),
        fold: UnicodeTables.CATEGORIES.get('Cn'),
        sign: -1
      }
    }
    if (name === 'Lc') {
      return {
        tab: UnicodeTables.CATEGORIES.get('LC'),
        fold: UnicodeTables.FOLD_CATEGORIES.get('LC'),
        sign: +1
      }
    }
    if (UnicodeTables.CATEGORIES.has(name)) {
      return {
        tab: UnicodeTables.CATEGORIES.get(name),
        fold: UnicodeTables.FOLD_CATEGORIES.get(name),
        sign: +1
      }
    }
    if (UnicodeTables.SCRIPTS.has(name)) {
      return {
        tab: UnicodeTables.SCRIPTS.get(name),
        fold: UnicodeTables.FOLD_SCRIPT.get(name),
        sign: +1
      }
    }
    return null
  }

  // minFoldRune returns the minimum rune fold-equivalent to r.
  static minFoldRune(r) {
    if (r < Unicode.MIN_FOLD || r > Unicode.MAX_FOLD) {
      return r
    }

    let min = r
    const r0 = r
    for (r = Unicode.simpleFold(r); r !== r0; r = Unicode.simpleFold(r)) {
      if (min > r) {
        min = r
      }
    }
    return min
  }

  // leadingRegexp returns the leading regexp that re begins with.
  // The regexp refers to storage in re or its children.
  static leadingRegexp(re) {
    if (re.op === Regexp.Op.EMPTY_MATCH) {
      return null
    }
    if (re.op === Regexp.Op.CONCAT && re.subs.length > 0) {
      const sub = re.subs[0]
      if (sub.op === Regexp.Op.EMPTY_MATCH) {
        return null
      }
      return sub
    }
    return re
  }

  static literalRegexp(s, flags) {
    const re = new Regexp(Regexp.Op.LITERAL)
    re.flags = flags
    re.runes = Utils.stringToRunes(s)
    return re
  }
  /**
   * Parse regular expression pattern {@code pattern} with mode flags {@code flags}.
   * @param {string} pattern
   * @param {number} flags
   */
  static parse(pattern, flags) {
    return new Parser(pattern, flags).parseInternal()
  }

  // parseRepeat parses {min} (max=min) or {min,} (max=-1) or {min,max}.
  // If |t| is not of that form, it returns -1.
  // If |t| has the right form but the values are negative or too big,
  // it returns -2.
  // On success, returns a nonnegative number encoding min/max in the
  // high/low signed halfwords of the result.  (Note: min >= 0; max may
  // be -1.)
  //
  // On success, advances |t| beyond the repeat; otherwise |t.pos()| is
  // undefined.
  static parseRepeat(t) {
    const start = t.pos()
    if (!t.more() || !t.lookingAt('{')) {
      return -1
    }
    t.skip(1)

    const min = Parser.parseInt(t)
    if (min === -1) {
      return -1
    }
    if (!t.more()) {
      return -1
    }

    let max
    if (!t.lookingAt(',')) {
      max = min
    } else {
      t.skip(1)
      if (!t.more()) {
        return -1
      }
      if (t.lookingAt('}')) {
        max = -1
      } else if ((max = Parser.parseInt(t)) === -1) {
        return -1
      }
    }

    if (!t.more() || !t.lookingAt('}')) {
      return -1
    }
    t.skip(1)
    if (min < 0 || min > 1000 || max === -2 || max > 1000 || (max >= 0 && min > max)) {
      throw new RE2JSSyntaxException(Parser.ERR_INVALID_REPEAT_SIZE, t.from(start))
    }

    return (min << 16) | (max & Unicode.MAX_BMP)
  }

  // isValidCaptureName reports whether name
  // is a valid capture name: [A-Za-z0-9_]+.
  // PCRE limits names to 32 bytes.
  // Python rejects names starting with digits.
  // We don't enforce either of those.
  static isValidCaptureName(name) {
    if (name.length === 0) {
      return false
    }

    for (let i = 0; i < name.length; i++) {
      const c = name.codePointAt(i)
      if (c !== Codepoint.CODES['_'] && !Utils.isalnum(c)) {
        return false
      }
    }

    return true
  }

  // parseInt parses a nonnegative decimal integer.
  // -1 => bad format.  -2 => format ok, but integer overflow.
  static parseInt(t) {
    const start = t.pos()
    while (t.more() && t.peek() >= Codepoint.CODES['0'] && t.peek() <= Codepoint.CODES['9']) {
      t.skip(1)
    }

    const n = t.from(start)
    if (n.length === 0 || (n.length > 1 && n.codePointAt(0) === Codepoint.CODES['0'])) {
      return -1
    }
    if (n.length > 8) {
      return -2
    }
    return parseInt(n, 10)
  }

  // can this be represented as a character class?
  // single-rune literal string, char class, ., and .|\n.
  static isCharClass(re) {
    return (
      (re.op === Regexp.Op.LITERAL && re.runes.length === 1) ||
      re.op === Regexp.Op.CHAR_CLASS ||
      re.op === Regexp.Op.ANY_CHAR_NOT_NL ||
      re.op === Regexp.Op.ANY_CHAR
    )
  }

  // does re match r?
  static matchRune(re, r) {
    switch (re.op) {
      case Regexp.Op.LITERAL:
        return re.runes.length === 1 && re.runes[0] === r
      case Regexp.Op.CHAR_CLASS:
        for (let i = 0; i < re.runes.length; i += 2) {
          if (re.runes[i] <= r && r <= re.runes[i + 1]) {
            return true
          }
        }
        return false
      case Regexp.Op.ANY_CHAR_NOT_NL:
        return r !== Codepoint.CODES['\n']
      case Regexp.Op.ANY_CHAR:
        return true
    }
    return false
  }

  // mergeCharClass makes dst = dst|src.
  // The caller must ensure that dst.Op >= src.Op,
  // to reduce the amount of copying.
  static mergeCharClass(dst, src) {
    switch (dst.op) {
      case Regexp.Op.ANY_CHAR:
        break
      case Regexp.Op.ANY_CHAR_NOT_NL:
        if (Parser.matchRune(src, Codepoint.CODES['\n'])) {
          dst.op = Regexp.Op.ANY_CHAR
        }
        break
      case Regexp.Op.CHAR_CLASS: {
        // Append to dst in place (Go: appendClass/appendLiteral on dst.Rune). The class keeps
        // growing in the same array while the alternation is parsed; cleanAlt() sorts it and
        // converts it to its final form once the element is complete.
        const cc = new CharClass(Array.isArray(dst.runes) ? dst.runes : Array.from(dst.runes))
        if (src.op === Regexp.Op.LITERAL) {
          cc.appendLiteral(src.runes[0], src.flags)
        } else {
          cc.appendClass(src.runes)
        }
        dst.runes = cc.toGrowableArray()
        break
      }
      case Regexp.Op.LITERAL:
        if (src.runes[0] === dst.runes[0] && src.flags === dst.flags) {
          break
        }
        dst.op = Regexp.Op.CHAR_CLASS
        dst.runes = new CharClass()
          .appendLiteral(dst.runes[0], dst.flags)
          .appendLiteral(src.runes[0], src.flags)
          .toGrowableArray()
        break
    }
  }

  // parseEscape parses an escape sequence at the beginning of s
  // and returns the rune.
  // Pre: t at '\\'.  Post: after escape.
  static parseEscape(t) {
    const startPos = t.pos()
    t.skip(1) // '\\'
    if (!t.more()) {
      throw new RE2JSSyntaxException(Parser.ERR_TRAILING_BACKSLASH)
    }
    let c = t.pop()
    bigswitch: switch (c) {
      case Codepoint.CODES['1']:
      case Codepoint.CODES['2']:
      case Codepoint.CODES['3']:
      case Codepoint.CODES['4']:
      case Codepoint.CODES['5']:
      case Codepoint.CODES['6']:
      case Codepoint.CODES['7']: {
        // Single non-zero digit is a backreference; not supported
        if (!t.more() || t.peek() < Codepoint.CODES['0'] || t.peek() > Codepoint.CODES['7']) {
          break
        }
      }
      // fallsthrough
      case Codepoint.CODES['0']: {
        // Consume up to three octal digits; already have one.
        let r = c - Codepoint.CODES['0']
        for (let i = 1; i < 3; i++) {
          if (!t.more() || t.peek() < Codepoint.CODES['0'] || t.peek() > Codepoint.CODES['7']) {
            break
          }
          r = r * 8 + t.peek() - Codepoint.CODES['0']
          t.skip(1)
        }
        return r
      }
      case Codepoint.CODES['x']: {
        if (!t.more()) {
          break
        }
        c = t.pop()
        if (c === Codepoint.CODES['{']) {
          let nhex = 0
          let r = 0

          while (true) {
            if (!t.more()) {
              break bigswitch
            }
            c = t.pop()
            if (c === Codepoint.CODES['}']) {
              break
            }
            const v = Utils.unhex(c)
            if (v < 0) {
              break bigswitch
            }
            r = r * 16 + v
            if (r > Unicode.MAX_RUNE) {
              break bigswitch
            }
            nhex++
          }
          if (nhex === 0) {
            break bigswitch
          }
          return r
        }
        const x = Utils.unhex(c)
        if (!t.more()) {
          break
        }
        c = t.pop()
        const y = Utils.unhex(c)
        if (x < 0 || y < 0) {
          break
        }
        return x * 16 + y
      }
      case Codepoint.CODES['a']:
        return Codepoint.CODES['\x07']
      case Codepoint.CODES['f']:
        return Codepoint.CODES['\f']
      case Codepoint.CODES['n']:
        return Codepoint.CODES['\n']
      case Codepoint.CODES['r']:
        return Codepoint.CODES['\r']
      case Codepoint.CODES['t']:
        return Codepoint.CODES['\t']
      case Codepoint.CODES['v']:
        return Codepoint.CODES['\v']
      default:
        if (c <= Unicode.MAX_ASCII && !Utils.isalnum(c)) {
          return c
        }
        break
    }
    throw new RE2JSSyntaxException(Parser.ERR_INVALID_ESCAPE, t.from(startPos))
  }

  // parseClassChar parses a character class character and returns it.
  // wholeClassPos is the position of the start of the entire class "[...".
  // Pre: t at class char; Post: t after it.
  static parseClassChar(t, wholeClassPos) {
    if (!t.more()) {
      throw new RE2JSSyntaxException(Parser.ERR_MISSING_BRACKET, t.from(wholeClassPos))
    }
    if (t.lookingAt('\\')) {
      return Parser.parseEscape(t)
    }
    return t.pop()
  }

  // hasCapture reports whether re contains a capturing group.
  // The tree is walked with an explicit stack: its height is limited by
  // MAX_HEIGHT, but the JS call stack has no fixed relation to that limit.
  static hasCapture(re) {
    if (re === null) return false

    const stack = [re]
    while (stack.length > 0) {
      const cur = stack.pop()
      if (cur.op === Regexp.Op.CAPTURE) return true
      for (let i = 0; i < cur.subs.length; i++) {
        stack.push(cur.subs[i])
      }
    }

    return false
  }

  constructor(wholeRegexp, flags = 0) {
    this.wholeRegexp = wholeRegexp
    // Flags control the behavior of the parser and record information about
    // regexp context.
    this.flags = flags
    // number of capturing groups seen
    this.numCap = 0
    this.namedGroups = Object.create(null)
    // Stack of parsed expressions.
    this.stack = []
    this.free = null
    // checks
    this.numRegexp = 0 // number of regexps allocated
    this.numRunes = 0 // number of runes in char classes
    this.repeats = 0 // product of all repetitions seen
    this.height = null // regexp height, for height limit check
    this.size = null // regexp compiled size, for size limit check
    this.nlb = 0 // Number of lookbehinds seen
    this.groupDepth = 0 // number of groups that are open, for the nesting limit
    // What posixClassEnd() knows: posixEnd is where the first ":]" at or after posixFrom is,
    // or -1 if there is none. posixFrom is -1 until the pattern has been searched.
    this.posixFrom = -1
    this.posixEnd = -1
  }

  // Allocate a Regexp, from the free list if possible.
  newRegexp(op) {
    let re = this.free
    if (re !== null && re.subs !== null && re.subs.length > 0) {
      this.free = re.subs[0]
      re.reinit()
      re.op = op
    } else {
      re = new Regexp(op)
      this.numRegexp += 1
    }
    return re
  }

  // forget drops the size and the height recorded for re.
  //
  // calcSize and calcHeight measure a regexp once and then answer from the
  // record: the size of a regexp is the sum of the recorded sizes of its
  // subexpressions. A record is therefore only good for as long as the regexp
  // it describes stays as it is. Whatever changes the size or the height of a
  // regexp that may have been measured (gives a literal more or fewer runes,
  // gives a regexp other subexpressions or another operator, or another life
  // through the free list) must forget it here, and it is measured again the
  // next time it, or a regexp that contains it, is checked. checkSize and
  // checkHeight rely on this: they take a record that exists as correct.
  //
  // Changes that keep both do not need it: a character class is one
  // instruction and one level whatever it matches, so merging classes or
  // single-rune literals into a class (mergeCharClass), cleaning a class up
  // (cleanAlt) and turning a one-rune class into a literal (push) leave the
  // records right.
  //
  // Go keeps the size on record in two places where the regexp changes, and
  // both let a pattern past MAX_SIZE:
  //  - reuse drops only the height. A small node recycled as the alternation
  //    of large suffixes that factor builds kept its small size, and an
  //    alternation several times over the limit passed the check (while a
  //    large node recycled as a small one made a regexp under the limit look
  //    too large).
  //  - maybeConcat appends to a literal that was measured when it had one
  //    rune. With size tracking already on, (?:aaa...a.){1000} counted the
  //    literal as 1 whatever its length.
  forget(re) {
    if (this.height !== null) {
      this.height.delete(re)
    }
    if (this.size !== null) {
      this.size.delete(re)
    }
  }

  // reuse puts re on the free list, from which newRegexp takes it again as a
  // different regexp.
  reuse(re) {
    this.forget(re)
    if (re.subs !== null && re.subs.length > 0) {
      re.subs[0] = this.free
    }
    this.free = re
  }

  checkLimits(re) {
    if (this.numRunes > Parser.MAX_RUNES) {
      throw new RE2JSSyntaxException(Parser.ERR_LARGE)
    }
    this.checkSize(re)
    this.checkHeight(re)
  }

  // forgetLimits stands in for checkLimits where factor has removed a prefix
  // from re. Go calls checkLimits there, which measures re again; a level of
  // factoring then costs the size of everything it leaves behind, whatever it
  // removed, and factoring costs that once per level (most of the time spent
  // on .x|..x|...x|... or on alternatives that share a long run of dots).
  //
  // Measuring is not needed at that point. Removing a prefix makes a regexp
  // no larger and no higher, and an alternative over a limit puts the regexp
  // that will contain it over that limit too, where push checks it. What must
  // not survive is the size and height recorded for re, which are now out of
  // date. So the bookkeeping of checkLimits runs as usual, and the records are
  // dropped instead of replaced: calcSize and calcHeight measure re again when
  // the regexp that contains it is checked. No runes are added by factor, so
  // the rune count is not looked at.
  forgetLimits(re) {
    this.tracksSize(re)
    this.tracksHeight()
    this.forget(re)
  }

  // checkSize fails if re is larger than MAX_SIZE.
  //
  // Go measures re again here whatever is on record for it (calcSize with
  // force set), in case it has changed since. That costs the number of
  // subexpressions of re on every push, and the same regexp is pushed again
  // for every group that encloses it: three times per closing parenthesis, by
  // concat, alternate and parseRightParen. n nested groups around a
  // concatenation of n pieces cost n * n that way (seconds for 50 KB), and
  // non-capturing groups add no height, so MAX_HEIGHT does not bound n.
  //
  // Here a regexp that changes loses its records (see forget), so one that is
  // on record is measured correctly already and is not measured again.
  checkSize(re) {
    if (this.tracksSize(re) && this.calcSize(re) > Parser.MAX_SIZE) {
      throw new RE2JSSyntaxException(Parser.ERR_LARGE)
    }
  }

  // tracksSize reports whether the parser records the sizes of the regexps it
  // builds. It first counts re in, which may be what makes it start.
  tracksSize(re) {
    if (this.size === null) {
      // We haven't started tracking size yet.
      // Do a relatively cheap check to see if we need to start.
      // Maintain the product of all the repeats we've seen
      // and don't track if the total number of regexp nodes
      // we've seen times the repeat product is in budget.
      if (this.repeats === 0) {
        this.repeats = 1
      }
      if (re.op === Regexp.Op.REPEAT) {
        let n = re.max
        if (n === -1) {
          n = re.min
        }
        if (n <= 0) {
          n = 1
        }
        if (n > Math.floor(Parser.MAX_SIZE / this.repeats)) {
          this.repeats = Parser.MAX_SIZE
        } else {
          this.repeats *= n
        }
      }
      if (this.numRegexp < Math.floor(Parser.MAX_SIZE / this.repeats)) {
        return false
      }

      // We need to start tracking size.
      // Make the map and belatedly populate it
      // with info about everything we've constructed so far.
      this.size = new Map()
      for (let reEx of this.stack) {
        this.checkSize(reEx)
      }
    }
    return true
  }

  // calcSize returns the compiled size of re, in instructions, and records it.
  // A recorded size is used as is, for re and for its subexpressions.
  //
  // Go's calcSize recurses into the subexpressions. Here the nodes whose
  // subexpressions are not sized yet wait on an explicit stack instead, so the
  // JS call stack does not grow with the height of the tree. That matters for
  // trees that have not passed checkHeight yet, which can be arbitrarily deep.
  calcSize(re) {
    if (this.size === null) {
      this.size = new Map()
    } else if (this.size.has(re)) {
      return this.size.get(re)
    }

    const sizes = this.size
    const stack = [re]
    while (stack.length > 0) {
      const cur = stack[stack.length - 1]
      const subs = cur.subs
      let pending = false
      for (let i = 0; i < subs.length; i++) {
        if (!sizes.has(subs[i])) {
          stack.push(subs[i])
          pending = true
        }
      }
      if (pending) {
        // Come back to cur once its subexpressions are sized.
        continue
      }
      stack.pop()
      sizes.set(cur, Parser.sizeOf(cur, sizes))
    }
    return sizes.get(re)
  }

  // sizeOf returns the compiled size of re, given the sizes of its
  // subexpressions.
  static sizeOf(re, sizes) {
    let size = 0
    switch (re.op) {
      case Regexp.Op.LITERAL: {
        size = re.runes.length
        break
      }
      case Regexp.Op.PLB:
      case Regexp.Op.NLB: {
        // What Compiler.lookBehind emits around the subexpression: LB_WRITE,
        // LB_CHECK and the two instructions of the non-greedy .* that starts
        // the automaton of the lookbehind.
        size = 4 + sizes.get(re.subs[0])
        break
      }
      case Regexp.Op.CAPTURE:
      case Regexp.Op.STAR: {
        // star can be 1+ or 2+; assume 2 pessimistically
        size = 2 + sizes.get(re.subs[0])
        break
      }
      case Regexp.Op.PLUS:
      case Regexp.Op.QUEST: {
        size = 1 + sizes.get(re.subs[0])
        break
      }
      case Regexp.Op.CONCAT: {
        for (let i = 0; i < re.subs.length; i++) {
          size = size + sizes.get(re.subs[i])
        }
        break
      }
      case Regexp.Op.ALTERNATE: {
        for (let i = 0; i < re.subs.length; i++) {
          size = size + sizes.get(re.subs[i])
        }
        if (re.subs.length > 1) {
          size = size + re.subs.length - 1
        }
        break
      }
      case Regexp.Op.REPEAT: {
        const sub = sizes.get(re.subs[0])
        if (re.max === -1) {
          if (re.min === 0) {
            size = 2 + sub // x*
          } else {
            size = 1 + re.min * sub // xxx+
          }
          break
        }
        // x{2,5} = xx(x(x(x)?)?)?
        size = re.max * sub + (re.max - re.min)
        break
      }
    }
    return Math.max(1, size)
  }

  // checkHeight fails if re is higher than MAX_HEIGHT. Like checkSize, it
  // does not measure again a regexp that is on record.
  checkHeight(re) {
    if (this.tracksHeight() && this.calcHeight(re) > Parser.MAX_HEIGHT) {
      throw new RE2JSSyntaxException(Parser.ERR_NESTING_DEPTH)
    }
  }

  // tracksHeight reports whether the parser records the heights of the regexps
  // it builds, which it starts to do once there are enough of them to exceed
  // the limit.
  tracksHeight() {
    if (this.numRegexp < Parser.MAX_HEIGHT) {
      return false
    }
    if (this.height === null) {
      this.height = new Map()
      for (let reEx of this.stack) {
        this.checkHeight(reEx)
      }
    }
    return true
  }

  // calcHeight returns the height of re and records it. A recorded height is
  // used as is, for re and for its subexpressions. Like calcSize, it keeps the
  // nodes that wait for their subexpressions on an explicit stack.
  calcHeight(re) {
    if (this.height === null) {
      this.height = new Map()
    } else if (this.height.has(re)) {
      return this.height.get(re)
    }

    const heights = this.height
    const stack = [re]
    while (stack.length > 0) {
      const cur = stack[stack.length - 1]
      const subs = cur.subs
      let h = 1
      let pending = false
      for (let i = 0; i < subs.length; i++) {
        const hsub = heights.get(subs[i])
        if (hsub === undefined) {
          stack.push(subs[i])
          pending = true
        } else if (h < 1 + hsub) {
          h = 1 + hsub
        }
      }
      if (pending) {
        // Come back to cur once its subexpressions are measured.
        continue
      }
      stack.pop()
      heights.set(cur, h)
    }
    return heights.get(re)
  }

  // Parse stack manipulation.

  pop() {
    return this.stack.pop()
  }

  popToPseudo() {
    const n = this.stack.length
    let i = n
    while (i > 0 && !Regexp.isPseudoOp(this.stack[i - 1].op)) {
      i--
    }
    // Truncate the stack in place (Go: p.stack = p.stack[:i]); copying the remaining
    // stack on every '|' or ')' made parsing large alternations quadratic.
    return this.stack.splice(i, n - i)
  }

  // push pushes the regexp re onto the parse stack and returns the regexp.
  // Returns null for a CHAR_CLASS that can be merged with the top-of-stack.
  push(re) {
    this.numRunes += re.runes.length
    return this.repush(re)
  }

  // repush is push for a regexp that has been on the stack before: the result
  // of concat or alternate, which is a regexp from the stack or one built from
  // those, or the regexp of a group. Its runes are already counted.
  //
  // Go has only push and counts them again. A group is pushed up to three
  // times when it closes, so n nested groups around a literal counted the
  // literal 3n times, and (?:(?:...(?:aaa...a)...)) with 4000 groups around
  // 4000 runes was rejected as too large with 20 KB of pattern. Counted once,
  // the number of runes in literals is at most the length of the pattern, as
  // the comment on MAX_RUNES says.
  //
  // What the count does not see is a class that swapVerticalBar or factor
  // merges out of literals: a|c becomes [ac], which holds two runes per range
  // (more with case folding) where one per literal was counted. That stays
  // within a small factor of the length of the pattern; the classes that can
  // be large, such as \pL, are counted in full when they are pushed.
  repush(re) {
    if (re.op === Regexp.Op.CHAR_CLASS && re.runes.length === 2 && re.runes[0] === re.runes[1]) {
      if (this.maybeConcat(re.runes[0], this.flags & ~RE2Flags.FOLD_CASE)) {
        return null
      }
      re.op = Regexp.Op.LITERAL
      re.runes = [re.runes[0]]
      re.flags = this.flags & ~RE2Flags.FOLD_CASE
    } else if (
      (re.op === Regexp.Op.CHAR_CLASS &&
        re.runes.length === 4 &&
        re.runes[0] === re.runes[1] &&
        re.runes[2] === re.runes[3] &&
        Unicode.simpleFold(re.runes[0]) === re.runes[2] &&
        Unicode.simpleFold(re.runes[2]) === re.runes[0]) ||
      (re.op === Regexp.Op.CHAR_CLASS &&
        re.runes.length === 2 &&
        re.runes[0] + 1 === re.runes[1] &&
        Unicode.simpleFold(re.runes[0]) === re.runes[1] &&
        Unicode.simpleFold(re.runes[1]) === re.runes[0])
    ) {
      // Case-insensitive rune like [Aa] or [Δδ].
      if (this.maybeConcat(re.runes[0], this.flags | RE2Flags.FOLD_CASE)) {
        return null
      }
      // Rewrite as (case-insensitive) literal.
      re.op = Regexp.Op.LITERAL
      re.runes = [re.runes[0]]
      re.flags = this.flags | RE2Flags.FOLD_CASE
    } else {
      // Incremental concatenation.
      this.maybeConcat(-1, 0)
    }
    this.stack.push(re)
    this.checkLimits(re)
    return re
  }

  // maybeConcat implements incremental concatenation
  // of literal runes into string nodes.  The parser calls this
  // before each push, so only the top fragment of the stack
  // might need processing.  Since this is called before a push,
  // the topmost literal is no longer subject to operators like *
  // (Otherwise ab* would turn into (ab)*.)
  // If (r >= 0 and there's a node left over, maybeConcat uses it
  // to push r with the given flags.
  // maybeConcat reports whether r was pushed.
  maybeConcat(r, flags) {
    const n = this.stack.length
    if (n < 2) {
      return false
    }
    const re1 = this.stack[n - 1]
    const re2 = this.stack[n - 2]
    if (
      re1.op !== Regexp.Op.LITERAL ||
      re2.op !== Regexp.Op.LITERAL ||
      (re1.flags & RE2Flags.FOLD_CASE) !== (re2.flags & RE2Flags.FOLD_CASE)
    ) {
      return false
    }
    // Push re1 into re2. Literal runes stay in a growable array while the literal is on the
    // parse stack, so appending is amortized O(1) as with Go's append.
    if (!Array.isArray(re2.runes)) {
      re2.runes = Array.from(re2.runes)
    }
    for (let i = 0; i < re1.runes.length; i++) {
      re2.runes.push(re1.runes[i])
    }
    // re2 is longer than when it was measured (see forget).
    this.forget(re2)
    // Reuse re1 if possible.
    if (r >= 0) {
      re1.runes = [r]
      re1.flags = flags
      this.forget(re1)
      return true
    }
    this.pop()
    this.reuse(re1)
    return false // did not push r
  }

  // newLiteral returns a new LITERAL Regexp with the given flags
  newLiteral(r, flags) {
    const re = this.newRegexp(Regexp.Op.LITERAL)
    re.flags = flags
    if ((flags & RE2Flags.FOLD_CASE) !== 0) {
      r = Parser.minFoldRune(r)
    }
    re.runes = [r]
    return re
  }

  // literal pushes a literal regexp for the rune r on the stack
  // and returns that regexp.
  literal(r) {
    this.push(this.newLiteral(r, this.flags))
  }

  // op pushes a regexp with the given op onto the stack
  // and returns that regexp.
  op(op) {
    const re = this.newRegexp(op)
    re.flags = this.flags
    return this.push(re)
  }

  // leftParen pushes the marker of a group that the pattern opens and returns
  // it. It fails if that nests groups deeper than MAX_GROUP_DEPTH.
  leftParen() {
    if (this.groupDepth >= Parser.MAX_GROUP_DEPTH) {
      throw new RE2JSSyntaxException(Parser.ERR_NESTING_DEPTH)
    }
    this.groupDepth++
    return this.op(Regexp.Op.LEFT_PAREN)
  }

  // repeat replaces the top stack element with itself repeated according to
  // op, min, max.  beforePos is the start position of the repetition operator.
  // Pre: t is positioned after the initial repetition operator.
  // Post: t advances past an optional perl-mode '?', or stays put.
  //       Or, it fails with RE2JSSyntaxException.
  repeat(op, min, max, beforePos, t, lastRepeatPos) {
    let flags = this.flags
    if ((flags & RE2Flags.PERL_X) !== 0) {
      if (t.more() && t.lookingAt('?')) {
        t.skip(1)
        flags ^= RE2Flags.NON_GREEDY
      }
      if (lastRepeatPos !== -1) {
        // In Perl it is not allowed to stack repetition operators:
        // a** is a syntax error, not a doubled star, and a++ means
        // something else entirely, which we don't support!
        throw new RE2JSSyntaxException(Parser.ERR_INVALID_REPEAT_OP, t.from(lastRepeatPos))
      }
    }

    const n = this.stack.length
    if (n === 0) {
      throw new RE2JSSyntaxException(Parser.ERR_MISSING_REPEAT_ARGUMENT, t.from(beforePos))
    }

    const sub = this.stack[n - 1]
    if (Regexp.isPseudoOp(sub.op)) {
      throw new RE2JSSyntaxException(Parser.ERR_MISSING_REPEAT_ARGUMENT, t.from(beforePos))
    }

    const re = this.newRegexp(op)
    re.min = min
    re.max = max
    re.flags = flags
    re.subs = [sub]
    this.stack[n - 1] = re

    this.checkLimits(re)

    if (op === Regexp.Op.REPEAT && (min >= 2 || max >= 2) && !this.repeatIsValid(re, 1000)) {
      throw new RE2JSSyntaxException(Parser.ERR_INVALID_REPEAT_SIZE, t.from(beforePos))
    }
  }

  // repeatIsValid reports whether the repetition re is valid.
  // Valid means that the combination of the top-level repetition
  // and any inner repetitions does not exceed n copies of the
  // innermost thing.
  // This function rewalks the regexp tree and is called for every repetition,
  // so we have to worry about inducing quadratic behavior in the parser.
  // We avoid this by only calling repeatIsValid when min or max >= 2.
  // In that case the depth of any >= 2 nesting can only get to 9 without
  // triggering a parse error, so each subtree can only be rewalked 9 times.
  //
  // The walk uses an explicit stack of (regexp, remaining n) pairs rather than
  // recursion, so it does not depend on the size of the JS call stack.
  repeatIsValid(re, n) {
    const stack = [re]
    const limits = [n]
    while (stack.length > 0) {
      const cur = stack.pop()
      let limit = limits.pop()
      if (cur.op === Regexp.Op.REPEAT) {
        let m = cur.max
        if (m === 0) {
          continue
        }
        if (m < 0) {
          m = cur.min
        }
        if (m > limit) {
          return false
        }
        if (m > 0) {
          limit = Math.trunc(limit / m)
        }
      }

      for (let i = 0; i < cur.subs.length; i++) {
        stack.push(cur.subs[i])
        limits.push(limit)
      }
    }

    return true
  }

  // concat replaces the top of the stack (above the topmost '|' or '(') with
  // its concatenation.
  concat() {
    this.maybeConcat(-1, 0)
    const subs = this.popToPseudo()
    if (subs.length === 0) {
      return this.push(this.newRegexp(Regexp.Op.EMPTY_MATCH))
    }
    return this.repush(this.collapse(subs, Regexp.Op.CONCAT))
  }

  // alternate replaces the top of the stack (above the topmost '(') with its
  // alternation.
  alternate() {
    // Scan down to find pseudo-operator (.
    // There are no | above (.
    const subs = this.popToPseudo()
    // Make sure top class is clean.
    // All the others already are (see swapVerticalBar).
    if (subs.length > 0) {
      this.cleanAlt(subs[subs.length - 1])
    }
    // Empty alternate is special case
    // (shouldn't happen but easy to handle).
    if (subs.length === 0) {
      return this.push(this.newRegexp(Regexp.Op.NO_MATCH))
    }
    return this.repush(this.collapse(subs, Regexp.Op.ALTERNATE))
  }

  // cleanAlt cleans re for eventual inclusion in an alternation.
  cleanAlt(re) {
    if (re.op === Regexp.Op.CHAR_CLASS) {
      // In Go: re.Rune = cleanClass(&re.Rune), in place. A class that parseClass() closed is
      // clean and final already, so it is kept as it is; one that grew by merging the
      // alternatives before it (mergeCharClass) is cleaned and made final here.
      if (!(re.runes instanceof Int32Array) || !CharClass.isClean(re.runes, re.runes.length)) {
        re.runes = new CharClass(Array.from(re.runes)).cleanClass().toArray()
      }
      if (re.runes.length === 2 && re.runes[0] === 0 && re.runes[1] === Unicode.MAX_RUNE) {
        re.runes = new Int32Array(0)
        re.op = Regexp.Op.ANY_CHAR
      } else if (
        re.runes.length === 4 &&
        re.runes[0] === 0 &&
        re.runes[1] === Codepoint.CODES['\n'] - 1 &&
        re.runes[2] === Codepoint.CODES['\n'] + 1 &&
        re.runes[3] === Unicode.MAX_RUNE
      ) {
        re.runes = new Int32Array(0)
        re.op = Regexp.Op.ANY_CHAR_NOT_NL
      }
    }
  }

  // collapse returns the result of applying op to subs[start:end].
  // If (sub contains op nodes, they all get hoisted up
  // so that there is never a concat of a concat or an
  // alternate of an alternate.
  collapse(subs, op) {
    if (subs.length === 1) {
      return subs[0]
    }
    const re = this.hoist(subs, op)
    if (op === Regexp.Op.ALTERNATE) {
      return this.alternation(re, this.factor(re.subs))
    }
    return re
  }

  // hoist returns a new op node over subs, in which the subexpressions of
  // every op node of subs take the place of that node.
  //
  // A concatenation built this way is measured here, from its parts, rather
  // than left for push to measure from all of its subexpressions. Its size is
  // the sum of the sizes of the parts, whether a part is hoisted or not (the
  // size of a concatenation is the sum of what it holds). Its height is one
  // more than the highest part, where a hoisted concatenation counts for what
  // it holds, one level less than itself. Each part costs one lookup, however
  // many subexpressions it brings along. A group that adds a piece to the
  // concatenation of the group inside it, (?:(?:(?:a.)b.)c.) or
  // a.(?:b.(?:c.)), would otherwise have all the pieces looked up again at
  // every level, which made that quadratic in the depth.
  //
  // An alternation is not measured here: factor changes it first.
  hoist(subs, op) {
    const sized = op === Regexp.Op.CONCAT && this.size !== null
    const leveled = op === Regexp.Op.CONCAT && this.height !== null
    let size = 0
    let height = 0 // of the highest part

    // Concatenate subs iff op is same.
    // Compute length in first pass.
    let len = 0
    for (let sub of subs) {
      len += sub.op === op ? sub.subs.length : 1
    }
    let newsubs = new Array(len).fill(null)
    let i = 0
    for (let sub of subs) {
      if (sub.op === op) {
        if (sub.subs.length > 0) {
          if (sized) {
            size += this.calcSize(sub)
          }
          if (leveled) {
            height = Math.max(height, this.calcHeight(sub) - 1)
          }
        }
        for (let j = 0; j < sub.subs.length; j++) {
          newsubs[i++] = sub.subs[j]
        }
        this.reuse(sub)
      } else {
        if (sized) {
          size += this.calcSize(sub)
        }
        if (leveled) {
          height = Math.max(height, this.calcHeight(sub))
        }
        newsubs[i++] = sub
      }
    }

    const re = this.newRegexp(op)
    re.subs = newsubs
    if (sized) {
      this.size.set(re, Math.max(1, size))
    }
    if (leveled) {
      this.height.set(re, 1 + height)
    }
    return re
  }

  // alternation gives the ALTERNATE node re its factored subexpressions and
  // returns it. An alternation of a single subexpression is replaced by that
  // subexpression.
  alternation(re, subs) {
    re.subs = subs
    if (re.subs.length === 1) {
      const old = re
      re = re.subs[0]
      this.reuse(old)
    }
    return re
  }

  // factor factors common prefixes from the alternation list sub.  It
  // returns a replacement list that reuses the same storage and frees
  // (passes to p.reuse) any removed *Regexps.
  //
  // For example,
  //     ABC|ABD|AEF|BCX|BCY
  // simplifies by literal prefix extraction to
  //     A(B(C|D)|EF)|BC(X|Y)
  // which simplifies by character class introduction to
  //     A(B[CD]|EF)|BC[XY]
  //
  // Go's factor calls itself (through collapse) to factor the suffixes that
  // are left after a common prefix is removed. Each call removes one prefix,
  // so the pattern chooses the depth: ab|aab|aaab|... and .x|..x|...x|... nest
  // once per alternative, and ...x|...y once per dot. The JS call stack is
  // small, cannot grow and has no fixed relation to the parser's limits, so
  // the nesting is kept in an explicit stack of frames instead, as RE2 does
  // (re2/parse.cc, FactorAlternation). A frame holds the state of the loop
  // that is waiting for its suffixes; the rounds themselves, and the order in
  // which regexps are allocated, reused and checked, are those of Go.
  factor(array) {
    if (array.length < 2) {
      return array
    }

    // Frames of the alternations that wait for the one being factored.
    const stack = []
    let frame = Parser.factorFrame(array, null)
    for (;;) {
      // Rounds 1 and 2 stop at every run of alternatives with a common
      // prefix, with the prefix removed and kept in the frame.
      const suffixes = frame.round === 1 ? this.factorRound1(frame) : this.factorRound2(frame)
      if (suffixes !== null) {
        // In Go: suffix := p.collapse(sub[start:i], OpAlternate)
        stack.push(frame)
        // Every waiting frame wraps its suffix in a concatenation, so the
        // result is higher than the stack is deep. Past MAX_HEIGHT it can
        // only be rejected by checkHeight; stop here rather than build it.
        if (stack.length >= Parser.MAX_HEIGHT) {
          throw new RE2JSSyntaxException(Parser.ERR_NESTING_DEPTH)
        }
        const alt = this.hoist(suffixes, Regexp.Op.ALTERNATE)
        frame = Parser.factorFrame(alt.subs, alt)
        continue
      }
      if (frame.round === 1) {
        // In Go: sub = out
        frame.round = 2
        frame.lensub = frame.lenout
        frame.lenout = 0
        frame.start = 0
        frame.i = 0
        continue
      }

      // No prefixes are left to factor at this level.
      let lensub = this.factorRound3(frame.array, frame.lenout)
      lensub = Parser.factorRound4(frame.array, lensub)
      const out = frame.array.slice(0, lensub)
      if (stack.length === 0) {
        return out
      }

      // Return to the waiting alternation with the factored form of the run:
      // prefix(suffix1|suffix2|...)
      const suffix = this.alternation(frame.alt, out)
      frame = stack.pop()
      const re = this.newRegexp(Regexp.Op.CONCAT)
      re.subs = [frame.prefix, suffix]
      frame.prefix = null
      frame.array[frame.lenout++] = re
    }
  }

  // factorFrame returns the state of factor for the alternation list array,
  // which belongs to the ALTERNATE node alt (null for the list factor was
  // called with).
  //
  // The following code is subtle, because it's a literal JS
  // translation of code that makes clever use of Go "slices".
  // A slice is a triple (array, offset, length), and the Go
  // implementation uses two slices, |sub| and |out| backed by the
  // same array.  In JS, we have to be explicit about all of these
  // variables, so:
  //
  // Go    JS
  // sub   (array, 0, lensub)
  // out   (array, 0, lenout)   // (always a prefix of |array|)
  //
  // In the comments we'll use the logical notation of go slices, e.g. sub[i]
  // even though the JS code will read array[i].
  static factorFrame(array, alt) {
    return {
      array,
      alt,
      round: 1,
      lensub: array.length, // = len(sub)
      lenout: 0, // = len(out)
      i: 0, // index into sub of the next alternative to look at
      start: 0, // index into sub of the first alternative of the current run
      // Round 1: the leading literal string common to the current run.
      // Note: (str, strlen) is like a Go slice onto a prefix of some Regexp's
      // runes array (hence offset=0).
      str: null,
      strlen: 0,
      strflags: 0,
      // Round 2: the leading regexp common to the current run.
      first: null,
      // The prefix removed from the run whose suffixes are being factored.
      prefix: null
    }
  }

  // factorRound1 continues round 1 of factor: Factor out common literal
  // prefixes.
  //
  // It returns the suffixes of the next run of alternatives that begin with a
  // common literal string, once that string is removed from them and saved in
  // f.prefix, or null when the round is over. The caller appends
  // prefix(suffix1|suffix2|...) to out before it calls again.
  factorRound1(f) {
    const array = f.array
    for (; f.i <= f.lensub; f.i++) {
      const i = f.i
      // Invariant: the Regexps that were in sub[0:start] have been
      // used or marked for reuse, and the slice space has been reused
      // for out (len <= start).
      //
      // Invariant: sub[start:i] consists of regexps that all begin
      // with str as modified by strflags.
      let istr = null
      let istrlen = 0
      let iflags = 0
      if (i < f.lensub) {
        // NB, we inlined Go's leadingString() since Java has no pair return.
        let re = array[i]
        if (re.op === Regexp.Op.CONCAT && re.subs.length > 0) {
          re = re.subs[0]
        }
        if (re.op === Regexp.Op.LITERAL) {
          istr = re.runes
          istrlen = re.runes.length
          iflags = re.flags & RE2Flags.FOLD_CASE
        }
        // istr is the leading literal string that re begins with.
        // The string refers to storage in re or its children.
        if (iflags === f.strflags) {
          let same = 0
          while (same < f.strlen && same < istrlen && f.str[same] === istr[same]) {
            same++
          }

          if (same > 0) {
            // Matches at least one rune in current range.
            // Keep going around.
            f.strlen = same
            continue
          }
        }
      }
      // Found end of a run with common leading literal string:
      // sub[start:i] all begin with str[0:strlen], but sub[i]
      // does not even begin with str[0].
      //
      // Factor out common string and append factored expression to out.
      let suffixes = null
      if (i === f.start) {
        // Nothing to do - run of length 0.
      } else if (i === f.start + 1) {
        // Just one: don't bother factoring.
        array[f.lenout++] = array[f.start]
      } else {
        // Construct factored form: prefix(suffix1|suffix2|...)
        const prefix = this.newRegexp(Regexp.Op.LITERAL)
        prefix.flags = f.strflags
        prefix.runes = f.str.slice(0, f.strlen)
        for (let j = f.start; j < i; j++) {
          array[j] = this.removeLeadingString(array[j], f.strlen)
          this.forgetLimits(array[j])
        }
        f.prefix = prefix
        suffixes = array.slice(f.start, i)
      }
      // Prepare for next iteration.
      f.start = i
      f.str = istr
      f.strlen = istrlen
      f.strflags = iflags
      if (suffixes !== null) {
        f.i++
        return suffixes
      }
    }
    return null
  }

  // factorRound2 continues round 2 of factor: Factor out common complex
  // prefixes, just the first piece of each concatenation, whatever it is.
  // This is good enough a lot of the time.
  //
  // Like factorRound1, it returns the suffixes of the next run, with the
  // common leading regexp saved in f.prefix, or null when the round is over.
  factorRound2(f) {
    const array = f.array
    for (; f.i <= f.lensub; f.i++) {
      const i = f.i
      // Invariant: the Regexps that were in sub[0:start] have been
      // used or marked for reuse, and the slice space has been reused
      // for out (lenout <= start).
      //
      // Invariant: sub[start:i] consists of regexps that all begin with
      // ifirst.
      let ifirst = null
      if (i < f.lensub) {
        ifirst = Parser.leadingRegexp(array[i])
        if (
          f.first !== null &&
          f.first.equals(ifirst) &&
          (Parser.isCharClass(f.first) ||
            (f.first.op === Regexp.Op.REPEAT &&
              f.first.min === f.first.max &&
              Parser.isCharClass(f.first.subs[0])))
        ) {
          continue
        }
      }
      // Found end of a run with common leading regexp:
      // sub[start:i] all begin with first but sub[i] does not.
      //
      // Factor out common regexp and append factored expression to out.
      let suffixes = null
      if (i === f.start) {
        // Nothing to do - run of length 0.
      } else if (i === f.start + 1) {
        // Just one: don't bother factoring.
        array[f.lenout++] = array[f.start]
      } else {
        // Construct factored form: prefix(suffix1|suffix2|...)
        for (let j = f.start; j < i; j++) {
          const reuse = j !== f.start // prefix came from sub[start]
          array[j] = this.removeLeadingRegexp(array[j], reuse)
          this.forgetLimits(array[j])
        }
        f.prefix = f.first
        suffixes = array.slice(f.start, i)
      }
      // Prepare for next iteration.
      f.start = i
      f.first = ifirst
      if (suffixes !== null) {
        f.i++
        return suffixes
      }
    }
    return null
  }

  // factorRound3 is round 3 of factor: Collapse runs of single literals into
  // character classes. It rewrites sub = array[0:lensub] in place and returns
  // the new length.
  factorRound3(array, lensub) {
    let start = 0
    let lenout = 0
    for (let i = 0; i <= lensub; i++) {
      // Invariant: the Regexps that were in sub[0:start] have been
      // used or marked for reuse, and the slice space has been reused
      // for out (lenout <= start).
      //
      // Invariant: sub[start:i] consists of regexps that are either
      // literal runes or character classes.
      if (i < lensub && Parser.isCharClass(array[i])) {
        continue
      }
      // sub[i] is not a char or char class;
      // emit char class for sub[start:i]...
      if (i === start) {
        // Nothing to do - run of length 0.
      } else if (i === start + 1) {
        // Just one: don't bother factoring.
        array[lenout++] = array[start]
      } else {
        // Make new char class.
        // Start with most complex regexp in sub[start].
        let max = start
        for (let j = start + 1; j < i; j++) {
          const subMax = array[max]
          const subJ = array[j]
          if (
            subMax.op < subJ.op ||
            (subMax.op === subJ.op &&
              (subMax.runes !== null ? subMax.runes.length : 0) <
                (subJ.runes !== null ? subJ.runes.length : 0))
          ) {
            max = j
          }
        }
        // swap sub[start], sub[max].
        const tmp = array[start]
        array[start] = array[max]
        array[max] = tmp
        for (let j = start + 1; j < i; j++) {
          Parser.mergeCharClass(array[start], array[j])
          this.reuse(array[j])
        }
        this.cleanAlt(array[start])
        array[lenout++] = array[start]
      }
      // ... and then emit sub[i].
      if (i < lensub) {
        array[lenout++] = array[i]
      }
      start = i + 1
    }
    return lenout
  }

  // factorRound4 is round 4 of factor: Collapse runs of empty matches into a
  // single empty match. It rewrites sub = array[0:lensub] in place and returns
  // the new length.
  static factorRound4(array, lensub) {
    let lenout = 0
    for (let i = 0; i < lensub; ++i) {
      if (
        i + 1 < lensub &&
        array[i].op === Regexp.Op.EMPTY_MATCH &&
        array[i + 1].op === Regexp.Op.EMPTY_MATCH
      ) {
        continue
      }
      array[lenout++] = array[i]
    }
    return lenout
  }

  // removeLeadingString removes the first n leading runes
  // from the beginning of re.  It returns the replacement for re.
  removeLeadingString(re, n) {
    if (re.op === Regexp.Op.CONCAT && re.subs.length > 0) {
      // Removing a leading string in a concatenation
      // might simplify the concatenation.
      const sub = this.removeLeadingString(re.subs[0], n)
      re.subs[0] = sub
      if (sub.op === Regexp.Op.EMPTY_MATCH) {
        this.reuse(sub)
        switch (re.subs.length) {
          case 0:
          case 1:
            // Impossible but handle.
            re.op = Regexp.Op.EMPTY_MATCH
            re.subs = Regexp.emptySubs()
            break
          case 2: {
            const old = re
            re = re.subs[1]
            this.reuse(old)
            break
          }
          default:
            // in place, see removeLeadingRegexp
            re.subs.shift()
            break
        }
      }
      return re
    }
    if (re.op === Regexp.Op.LITERAL) {
      // In Go: re.Rune = re.Rune[:copy(re.Rune, re.Rune[n:])]
      // What is left of the runes is a view of the same storage, like a Go
      // slice, not a copy of it: factor shortens the same literal once per
      // level, and copying the rest each time would cost levels x length.
      // Nothing else refers to this storage, and maybeConcat copies a literal
      // that is not in a growable array before it appends to it.
      if (!(re.runes instanceof Int32Array)) {
        re.runes = new Int32Array(re.runes)
      }
      re.runes = re.runes.subarray(n)
      // re is shorter than when it was measured (see forget). The caller does
      // the same for the regexp it gets back, which may be a concatenation
      // that begins with re.
      this.forget(re)
      if (re.runes.length === 0) {
        re.op = Regexp.Op.EMPTY_MATCH
      }
    }
    return re
  }

  // removeLeadingRegexp removes the leading regexp in re.
  // It returns the replacement for re.
  // If reuse is true, it passes the removed regexp (if no longer needed) to
  // reuse.
  removeLeadingRegexp(re, reuse) {
    if (re.op === Regexp.Op.CONCAT && re.subs.length > 0) {
      if (reuse) {
        this.reuse(re.subs[0])
      }
      // In Go: re.Sub = re.Sub[:copy(re.Sub, re.Sub[1:])]
      // Like Go, this removes it from the storage in place. factor does it once per level to every
      // alternative, so a new array each time would allocate levels x length for .x|..x|...x|...
      // and leave it all to the garbage collector. Nothing else refers to this storage.
      re.subs.shift()
      switch (re.subs.length) {
        case 0: {
          re.op = Regexp.Op.EMPTY_MATCH
          re.subs = Regexp.emptySubs()
          break
        }
        case 1: {
          const old = re
          re = re.subs[0]
          this.reuse(old)
          break
        }
      }
      return re
    }
    if (reuse) {
      this.reuse(re)
    }
    return this.newRegexp(Regexp.Op.EMPTY_MATCH)
  }

  parseInternal() {
    if ((this.flags & RE2Flags.LITERAL) !== 0) {
      // Trivial parser for literal string.
      return Parser.literalRegexp(this.wholeRegexp, this.flags)
    }
    // Otherwise, must do real work.
    let lastRepeatPos = -1
    let min = -1
    let max = -1
    const t = new StringIterator(this.wholeRegexp)
    while (t.more()) {
      {
        let repeatPos = -1
        bigswitch: switch (t.peek()) {
          case Codepoint.CODES['(']:
            // Intercept Lookbehinds if the flag is enabled
            if ((this.flags & RE2Flags.LOOKBEHIND) !== 0) {
              if (t.lookingAt('(?<=')) {
                this.parsePosLookBehind()
                t.skip(4) // Skip over '(?<='
                break
              }
              if (t.lookingAt('(?<!')) {
                this.parseNegLookBehind()
                t.skip(4) // Skip over '(?<!'
                break
              }
            }

            if ((this.flags & RE2Flags.PERL_X) !== 0 && t.lookingAt('(?')) {
              // Flag changes and non-capturing groups.
              this.parsePerlFlags(t)
              break
            }
            this.leftParen().cap = ++this.numCap
            t.skip(1) // '('
            break
          case Codepoint.CODES['|']:
            this.parseVerticalBar() // '|'
            t.skip(1) // '|'
            break
          case Codepoint.CODES[')']:
            this.parseRightParen()
            t.skip(1) // ')'
            break
          case Codepoint.CODES['^']:
            if ((this.flags & RE2Flags.ONE_LINE) !== 0) {
              this.op(Regexp.Op.BEGIN_TEXT)
            } else {
              this.op(Regexp.Op.BEGIN_LINE)
            }
            t.skip(1) // '^'
            break
          case Codepoint.CODES['$']:
            if ((this.flags & RE2Flags.ONE_LINE) !== 0) {
              this.op(Regexp.Op.END_TEXT).flags |= RE2Flags.WAS_DOLLAR
            } else {
              this.op(Regexp.Op.END_LINE)
            }
            t.skip(1) // '$'
            break
          case Codepoint.CODES['.']:
            if ((this.flags & RE2Flags.DOT_NL) !== 0) {
              this.op(Regexp.Op.ANY_CHAR)
            } else {
              this.op(Regexp.Op.ANY_CHAR_NOT_NL)
            }
            t.skip(1) // '.'
            break
          case Codepoint.CODES['[']:
            this.parseClass(t)
            break
          case Codepoint.CODES['*']:
          case Codepoint.CODES['+']:
          case Codepoint.CODES['?']: {
            repeatPos = t.pos()
            let op = null
            switch (t.pop()) {
              case Codepoint.CODES['*']:
                op = Regexp.Op.STAR
                break
              case Codepoint.CODES['+']:
                op = Regexp.Op.PLUS
                break
              case Codepoint.CODES['?']:
                op = Regexp.Op.QUEST
                break
            }
            this.repeat(op, min, max, repeatPos, t, lastRepeatPos)
            // (min and max are now dead.)
            break
          }

          case Codepoint.CODES['{']: {
            const before = t.pos()
            const minMax = Parser.parseRepeat(t)
            if (minMax < 0) {
              // If the repeat cannot be parsed, { is a literal (and not a repetition operator,
              // so a following one is not nested: Go leaves |repeat| empty here).
              t.rewindTo(before)
              this.literal(t.pop()) // '{'
              break
            }
            repeatPos = before
            min = minMax >> 16
            max = ((minMax & Unicode.MAX_BMP) << 16) >> 16
            this.repeat(Regexp.Op.REPEAT, min, max, repeatPos, t, lastRepeatPos)
            break
          }

          case Codepoint.CODES['\\']: {
            const savedPos = t.pos()
            t.skip(1) // '\\'
            if ((this.flags & RE2Flags.PERL_X) !== 0 && t.more()) {
              const c = t.pop()
              switch (c) {
                case Codepoint.CODES['A']:
                  this.op(Regexp.Op.BEGIN_TEXT)
                  break bigswitch
                case Codepoint.CODES['b']:
                  this.op(Regexp.Op.WORD_BOUNDARY)
                  break bigswitch
                case Codepoint.CODES['B']:
                  this.op(Regexp.Op.NO_WORD_BOUNDARY)
                  break bigswitch
                case Codepoint.CODES['C']:
                  // any byte; not supported
                  throw new RE2JSSyntaxException(Parser.ERR_INVALID_ESCAPE, '\\C')
                case Codepoint.CODES['Q']: {
                  // \Q ... \E: the ... is always literals
                  let lit = t.rest()
                  const i = lit.indexOf('\\E')
                  if (i >= 0) {
                    lit = lit.substring(0, i)
                    t.skipString(lit)
                    t.skipString('\\E')
                  } else {
                    t.skipString(lit)
                  }

                  let j = 0
                  while (j < lit.length) {
                    const codepoint = lit.codePointAt(j)
                    this.literal(codepoint)
                    j += Utils.charCount(codepoint)
                  }
                  break bigswitch
                }

                case Codepoint.CODES['z']:
                  this.op(Regexp.Op.END_TEXT)
                  break bigswitch
                default:
                  t.rewindTo(savedPos)
                  break
              }
            } else {
              // Unconditionally rewind if PERL_X is off, or if string ended abruptly
              t.rewindTo(savedPos)
            }

            const re = this.newRegexp(Regexp.Op.CHAR_CLASS)
            re.flags = this.flags
            // Look for Unicode character group like \p{Han}
            if (t.lookingAt('\\p') || t.lookingAt('\\P')) {
              const cc = new CharClass()
              if (this.parseUnicodeClass(t, cc)) {
                re.runes = cc.toArray()
                this.push(re)
                break bigswitch
              }
            }
            // Perl character class escape.
            const cc = new CharClass()
            if (this.parsePerlClassEscape(t, cc)) {
              re.runes = cc.toArray()
              this.push(re)
              break bigswitch
            }
            t.rewindTo(savedPos)
            this.reuse(re)
            // Ordinary single-character escape.
            this.literal(Parser.parseEscape(t))
            break
          }
          default:
            this.literal(t.pop())
            break
        }
        lastRepeatPos = repeatPos
      }
    }

    this.concat()
    if (this.swapVerticalBar()) {
      this.pop() // pop vertical bar
    }
    this.alternate()
    const n = this.stack.length
    if (n !== 1) {
      throw new RE2JSSyntaxException(Parser.ERR_MISSING_PAREN, this.wholeRegexp)
    }
    this.stack[0].namedGroups = this.namedGroups
    return this.stack[0]
  }

  // parsePerlFlags parses a Perl flag setting or non-capturing group or both,
  // like (?i) or (?: or (?i:.
  // Pre: t at "(?".  Post: t after ")".
  // Sets numCap.
  parsePerlFlags(t) {
    const startPos = t.pos()
    // Check for named captures, first introduced in Python's regexp library.
    // As usual, there are three slightly different syntaxes:
    //
    //   (?P<name>expr)   the original, introduced by Python
    //   (?<name>expr)    the .NET alteration, adopted by Perl 5.10
    //   (?'name'expr)    another .NET alteration, adopted by Perl 5.10
    //
    // Perl 5.10 gave in and implemented the Python version too,
    // but they claim that the last two are the preferred forms.
    // PCRE and languages based on it (specifically, PHP and Ruby)
    // support all three as well.  EcmaScript 4 uses only the Python form.
    //
    // In both the open source world (via Code Search) and the
    // Google source tree, (?P<name>expr) and (?<name>expr) are the
    // dominant forms of named captures and both are supported.
    const s = t.rest()
    if (s.startsWith('(?P<') || s.startsWith('(?<')) {
      // Pull out name.
      const begin = s.charAt(2) === 'P' ? 4 : 3
      const end = s.indexOf('>')
      if (end < 0) {
        throw new RE2JSSyntaxException(Parser.ERR_INVALID_NAMED_CAPTURE, s)
      }
      const name = s.substring(begin, end) // "name"
      t.skipString(name)
      t.skip(begin + 1) // "(?P<>" or "(?<>"
      if (!Parser.isValidCaptureName(name)) {
        // "(?P<name>"
        throw new RE2JSSyntaxException(Parser.ERR_INVALID_NAMED_CAPTURE, s.substring(0, end + 1)) // "(?P<name>" or "(?<name>"
      }
      // Like ordinary capture, but named.
      const re = this.leftParen()
      re.cap = ++this.numCap
      if (this.namedGroups[name]) {
        throw new RE2JSSyntaxException(Parser.ERR_DUPLICATE_NAMED_CAPTURE, name)
      }
      this.namedGroups[name] = this.numCap
      re.name = name
      return
    }
    // Non-capturing group.  Might also twiddle Perl flags.
    t.skip(2) // "(?"

    let flags = this.flags
    let sign = +1
    let sawFlag = false
    loop: while (t.more()) {
      {
        const c = t.pop()
        switch (c) {
          case Codepoint.CODES['i']:
            flags |= RE2Flags.FOLD_CASE
            sawFlag = true
            break
          case Codepoint.CODES['m']:
            flags &= ~RE2Flags.ONE_LINE
            sawFlag = true
            break
          case Codepoint.CODES['s']:
            flags |= RE2Flags.DOT_NL
            sawFlag = true
            break
          case Codepoint.CODES['U']:
            flags |= RE2Flags.NON_GREEDY
            sawFlag = true
            break
          // Switch to negation.
          case Codepoint.CODES['-']:
            if (sign < 0) {
              break loop
            }
            sign = -1
            // Invert flags so that | above turn into &~ and vice versa.
            // We'll invert flags again before using it below.
            flags = ~flags
            sawFlag = false
            break
          // End of flags, starting group or not.
          case Codepoint.CODES[':']:
          case Codepoint.CODES[')']:
            if (sign < 0) {
              if (!sawFlag) {
                break loop
              }
              flags = ~flags
            }
            if (c === Codepoint.CODES[':']) {
              // Open new group
              this.leftParen()
            }
            this.flags = flags
            return
          default:
            // Flags.
            break loop
        }
      }
    }

    throw new RE2JSSyntaxException(Parser.ERR_INVALID_PERL_OP, t.from(startPos))
  }

  // Lookbehinds parsing
  parsePosLookBehind() {
    const re = this.leftParen()
    re.lb = ++this.nlb
    return re
  }

  parseNegLookBehind() {
    const re = this.leftParen()
    re.lb = -++this.nlb
    return re
  }

  // parseVerticalBar handles a | in the input.
  parseVerticalBar() {
    this.concat()
    // The concatenation we just parsed is on top of the stack.
    // If it sits above an opVerticalBar, swap it below
    // (things below an opVerticalBar become an alternation).
    // Otherwise, push a new vertical bar.
    if (!this.swapVerticalBar()) {
      this.op(Regexp.Op.VERTICAL_BAR)
    }
  }

  // If the top of the stack is an element followed by an opVerticalBar
  // swapVerticalBar swaps the two and returns true.
  // Otherwise it returns false.
  swapVerticalBar() {
    const n = this.stack.length
    // If above and below vertical bar are literal or char class,
    // can merge into a single char class.
    if (
      n >= 3 &&
      this.stack[n - 2].op === Regexp.Op.VERTICAL_BAR &&
      Parser.isCharClass(this.stack[n - 1]) &&
      Parser.isCharClass(this.stack[n - 3])
    ) {
      let re1 = this.stack[n - 1]
      let re3 = this.stack[n - 3]
      // Make re3 the more complex of the two.
      if (re1.op > re3.op) {
        const tmp = re3
        re3 = re1
        re1 = tmp
        this.stack[n - 3] = re3
      }
      Parser.mergeCharClass(re3, re1)
      this.reuse(re1)
      this.pop()
      return true
    }
    if (n >= 2) {
      const re1 = this.stack[n - 1]
      const re2 = this.stack[n - 2]
      if (re2.op === Regexp.Op.VERTICAL_BAR) {
        if (n >= 3) {
          // Now out of reach.
          // Clean opportunistically.
          this.cleanAlt(this.stack[n - 3])
        }
        this.stack[n - 2] = re1
        this.stack[n - 1] = re2
        return true
      }
    }
    return false
  }

  // parseRightParen handles a ')' in the input.
  parseRightParen() {
    this.concat()
    if (this.swapVerticalBar()) {
      this.pop() // pop vertical bar
    }
    this.alternate()
    const n = this.stack.length
    if (n < 2) {
      throw new RE2JSSyntaxException(Parser.ERR_UNEXPECTED_PAREN, this.wholeRegexp)
    }

    const re1 = this.pop()
    const re2 = this.pop()
    if (re2.op !== Regexp.Op.LEFT_PAREN) {
      throw new RE2JSSyntaxException(Parser.ERR_UNEXPECTED_PAREN, this.wholeRegexp)
    }
    this.groupDepth--
    // Restore flags at time of paren.
    this.flags = re2.flags

    // Handle lookbehinds
    if (re2.lb !== 0) {
      if (Parser.hasCapture(re1)) {
        throw new RE2JSSyntaxException(Parser.ERR_INVALID_CAPTURE_IN_LOOKBEHIND, this.wholeRegexp)
      }

      if (re2.lb > 0) {
        re2.op = Regexp.Op.PLB
      } else {
        re2.op = Regexp.Op.NLB
      }
      re2.subs = [re1]
      // re2 was measured as the opening parenthesis it was (see forget).
      this.forget(re2)
      this.repush(re2)
      return
    }

    if (re2.cap === 0) {
      // Just for grouping.
      this.repush(re1)
    } else {
      re2.op = Regexp.Op.CAPTURE
      re2.subs = [re1]
      // re2 was measured as the opening parenthesis it was (see forget).
      this.forget(re2)
      this.repush(re2)
    }
  }

  // parsePerlClassEscape parses a leading Perl character class escape like \d
  // from the beginning of |t|.  If one is present, it appends the characters
  // to cc and returns true.  The iterator is advanced past the escape
  // on success, undefined on failure, in which case false is returned.
  parsePerlClassEscape(t, cc) {
    const beforePos = t.pos()
    if (
      (this.flags & RE2Flags.PERL_X) === 0 ||
      !t.more() ||
      t.pop() !== Codepoint.CODES['\\'] ||
      !t.more()
    ) {
      return false
    }
    t.pop() // e.g. advance past 'd' in "\\d"
    const p = t.from(beforePos)
    const g = PERL_GROUPS.has(p) ? PERL_GROUPS.get(p) : null
    if (g === null) {
      return false
    }
    cc.appendGroup(g, (this.flags & RE2Flags.FOLD_CASE) !== 0)
    return true
  }

  // Returns the position of the first ":]" at or after |pos| in the pattern, or -1.
  //
  // Go, RE2 and re2j search the rest of the pattern each time they are at a "[:" inside a
  // class. When no ":]" follows, every one of those searches runs to the end of the pattern and
  // the "[:" is then taken as two literal characters, so a class like [[:a[:a[:a...] costs the
  // square of its length. The answer for one position is also the answer for every position up
  // to the ":]" that was found (for every later position, if there is none), so it is kept and
  // the pattern is searched once.
  posixClassEnd(pos) {
    const str = this.wholeRegexp
    if (this.posixFrom < 0 || (this.posixEnd >= 0 && pos > this.posixEnd)) {
      // Nothing is known yet, or |pos| is past the ":]" that was found.
      this.posixEnd = str.indexOf(':]', pos)
    } else if (pos < this.posixFrom) {
      // Before the part that was searched: only the gap can hold an earlier ":]". It may end
      // on the first character of the searched part.
      const i = str.substring(pos, this.posixFrom + 1).indexOf(':]')
      if (i >= 0) {
        this.posixEnd = pos + i
      }
    } else {
      return this.posixEnd
    }
    this.posixFrom = pos
    return this.posixEnd
  }

  // parseNamedClass parses a leading POSIX named character class like
  // [:alnum:] from the beginning of t.  If one is present, it appends the
  // characters to cc, advances the iterator, and returns true.
  // Pre: t at "[:".  Post: t after ":]".
  // On failure (no class of than name), throws RE2JSSyntaxException.
  // On misparse, returns false; t.pos() is undefined.
  parseNamedClass(t, cc) {
    // (Go precondition check deleted.)
    const start = t.pos()
    // The ":]" is looked for after the "[:", as in Go and RE2: "[:]" is not a name without
    // one, and [[:] is the class of "[" and ":". re2j begins at the ":" of "[:" and takes
    // "[:]" for a name that it then does not know.
    const end = this.posixClassEnd(start + 2)
    if (end < 0) {
      return false
    }

    const name = this.wholeRegexp.substring(start, end + 2) // "[:alnum:]"
    t.skipString(name)
    const g = POSIX_GROUPS.has(name) ? POSIX_GROUPS.get(name) : null
    if (g === null) {
      throw new RE2JSSyntaxException(Parser.ERR_INVALID_CHAR_RANGE, name)
    }
    cc.appendGroup(g, (this.flags & RE2Flags.FOLD_CASE) !== 0)
    return true
  }

  // parseUnicodeClass() parses a leading Unicode character class like \p{Han}
  // from the beginning of t.  If one is present, it appends the characters to
  // to |cc|, advances |t| and returns true.
  //
  // Returns false if such a pattern is not present or UNICODE_GROUPS
  // flag is not enabled; |t.pos()| is not advanced in this case.
  // Indicates error by throwing RE2JSSyntaxException.
  parseUnicodeClass(t, cc) {
    const startPos = t.pos()
    if (
      (this.flags & RE2Flags.UNICODE_GROUPS) === 0 ||
      (!t.lookingAt('\\p') && !t.lookingAt('\\P'))
    ) {
      return false
    }

    t.skip(1) // '\\'
    // Committed to parse or throw exception.
    let sign = +1
    let c = t.pop() // 'p' or 'P'
    if (c === Codepoint.CODES['P']) {
      sign = -1
    }
    if (!t.more()) {
      t.rewindTo(startPos)
      throw new RE2JSSyntaxException(Parser.ERR_INVALID_CHAR_RANGE, t.rest())
    }

    c = t.pop()
    let name

    if (c !== Codepoint.CODES['{']) {
      // Single-letter name.
      name = Utils.runeToString(c)
    } else {
      // Name is in braces.
      const rest = t.rest()
      const end = rest.indexOf('}')
      if (end < 0) {
        t.rewindTo(startPos)
        throw new RE2JSSyntaxException(Parser.ERR_INVALID_CHAR_RANGE, t.rest())
      }
      name = rest.substring(0, end) // e.g. "Han"
      t.skipString(name)
      t.skip(1)
      // Don't use skip(end) because it assumes UTF-16 coding, and
      // StringIterator doesn't guarantee that.
    }
    // Group can have leading negation too.
    //  \p{^Han} == \P{Han}, \P{^Han} == \p{Han}.
    if (!(name.length === 0) && name.codePointAt(0) === Codepoint.CODES['^']) {
      sign = 0 - sign // -sign
      name = name.substring(1)
    }

    const pair = Parser.unicodeTable(name)
    if (pair === null) {
      throw new RE2JSSyntaxException(Parser.ERR_INVALID_CHAR_RANGE, t.from(startPos))
    }
    if (pair.sign < 0) {
      sign = 0 - sign
    }

    const tab = pair.tab
    const fold = pair.fold // fold-equivalent table
    // Variation of CharClass.appendGroup() for tables.
    if ((this.flags & RE2Flags.FOLD_CASE) === 0 || fold === null) {
      cc.appendTableWithSign(tab, sign)
    } else {
      // Merge and clean tab and fold in a temporary buffer.
      // This is necessary for the negative case and just tidy
      // for the positive case.
      const tmp = new CharClass().appendTable(tab).appendTable(fold).cleanClass().toArray()
      cc.appendClassWithSign(Array.from(tmp), sign)
    }
    return true
  }

  // parseClass parses a character class and pushes it onto the parse stack.
  //
  // NOTES:
  // Pre: at '['; Post: after ']'.
  // Mutates stack.  Advances iterator.  May throw.
  parseClass(t) {
    const startPos = t.pos()
    t.skip(1) // '['
    const re = this.newRegexp(Regexp.Op.CHAR_CLASS)
    re.flags = this.flags
    const cc = new CharClass()
    let sign = +1

    if (t.more() && t.lookingAt('^')) {
      sign = -1
      t.skip(1) // '^'
      // If character class does not match \n, add it here,
      // so that negation later will do the right thing.
      if ((this.flags & RE2Flags.CLASS_NL) === 0) {
        cc.appendRange(Codepoint.CODES['\n'], Codepoint.CODES['\n'])
      }
    }

    let first = true // ']' and '-' are okay as first char in class
    while (!t.more() || t.peek() !== Codepoint.CODES[']'] || first) {
      // POSIX: - is only okay unescaped as first or last in class.
      // Perl: - is okay anywhere.
      if (t.more() && t.lookingAt('-') && (this.flags & RE2Flags.PERL_X) === 0 && !first) {
        const s = t.rest()
        if (s === '-' || !s.startsWith('-]')) {
          t.rewindTo(startPos)
          throw new RE2JSSyntaxException(Parser.ERR_INVALID_CHAR_RANGE, t.rest())
        }
      }

      first = false
      const beforePos = t.pos()
      // Look for POSIX [:alnum:] etc.
      if (t.lookingAt('[:')) {
        if (this.parseNamedClass(t, cc)) {
          continue
        }
        t.rewindTo(beforePos)
      }

      // Look for Unicode character group like \p{Han}.
      if (this.parseUnicodeClass(t, cc)) {
        continue
      }

      // Look for Perl character class symbols (extension).
      if (this.parsePerlClassEscape(t, cc)) {
        continue
      }
      t.rewindTo(beforePos)

      // Single character or simple range.
      const lo = Parser.parseClassChar(t, startPos)
      let hi = lo
      if (t.more() && t.lookingAt('-')) {
        t.skip(1)
        if (t.more() && t.lookingAt(']')) {
          // [a-] means (a|-) so check for final ].
          t.skip(-1)
        } else {
          hi = Parser.parseClassChar(t, startPos)
          if (hi < lo) {
            throw new RE2JSSyntaxException(Parser.ERR_INVALID_CHAR_RANGE, t.from(beforePos))
          }
        }
      }
      if ((this.flags & RE2Flags.FOLD_CASE) === 0) {
        cc.appendRange(lo, hi)
      } else {
        cc.appendFoldedRange(lo, hi)
      }
    }
    t.skip(1) // ']'

    cc.cleanClass()
    if (sign < 0) {
      cc.negateClass()
    }
    re.runes = cc.toArray()
    this.push(re)
  }
}

export { Parser }
