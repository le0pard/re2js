import { RE2Flags } from './RE2Flags.js'
import { PublicFlags } from './PublicFlags.js'
import { MatcherInput, MatcherInputBase } from './MatcherInput.js'
import { MachineInput } from './MachineInput.js'
import { Matcher } from './Matcher.js'
import { RE2 } from './RE2.js'
import { RE2Set } from './Set.js'
import { Utils } from './Utils.js'
import { TranslateRegExpString } from './TranslateRegExpString.js'
import {
  RE2JSException,
  RE2JSSyntaxException,
  RE2JSCompileException,
  RE2JSGroupException,
  RE2JSFlagsException,
  RE2JSInternalException
} from './exceptions.js'

// The current match of |m| shaped like a JS RegExpExecArray, as exec() and matchAll() return it:
// the match and its groups, index, input and groups (the named groups).
const execResult = (m, input) => {
  const result = m.matchArray()
  result.index = m.start(0)
  result.input = input // the original string or byte array, so that index refers to it
  result.groups = m.namedGroupsObject()
  return result
}

/**
 * A compiled representation of an RE2 regular expression
 *
 * The matching functions take {@code String} arguments instead of the more general Java
 * {@code CharSequence} since the latter doesn't provide UTF-16 decoding.
 *
 *
 * @author rsc@google.com (Russ Cox)
 * @class
 */
class RE2JS {
  /**
   * Flag: case insensitive matching.
   */
  static CASE_INSENSITIVE = PublicFlags.CASE_INSENSITIVE
  /**
   * Flag: dot ({@code .}) matches all characters, including newline.
   */
  static DOTALL = PublicFlags.DOTALL
  /**
   * Flag: multiline matching: {@code ^} and {@code $} match at beginning and end of line, not just
   * beginning and end of input.
   */
  static MULTILINE = PublicFlags.MULTILINE
  /**
   * Flag: Unicode groups (e.g. {@code \p\ Greek\} ) will be syntax errors.
   */
  static DISABLE_UNICODE_GROUPS = PublicFlags.DISABLE_UNICODE_GROUPS
  /**
   * Flag: matches longest possible string.
   */
  static LONGEST_MATCH = PublicFlags.LONGEST_MATCH
  /**
   * Flag: enable linear-time captureless lookbehinds.
   */
  static LOOKBEHINDS = PublicFlags.LOOKBEHINDS

  /**
   * Returns a literal pattern string for the specified string.
   *
   * This method produces a string that can be used to create a <code>RE2JS</code> that would
   * match the string <code>s</code> as if it were a literal pattern.
   *
   * Metacharacters or escape sequences in the input sequence will be given no special meaning.
   *
   * @param {string} str The string to be literalized
   * @returns {string} A literal string replacement
   */
  static quote(str) {
    return Utils.quoteMeta(str)
  }

  /**
   * Quotes '\' and '$' in {@code str}, so that the returned string could be used in
   * replacement methods as a literal replacement of {@code str}.
   *
   * This is a convenience delegation to {@link Matcher.quoteReplacement}.
   *
   * @param {string} str the string to be quoted
   * @param {boolean} [javaMode=false] whether the replacement will be used in javaMode
   * @returns {string} the quoted string
   */
  static quoteReplacement(str, javaMode = false) {
    return Matcher.quoteReplacement(str, javaMode)
  }

  /**
   * Rewrites the parts of a JavaScript regular expression that RE2 writes in another way.
   *
   * This covers named groups, Unicode and control escapes (a surrogate pair of escapes becomes
   * one code point), `/`, the empty classes `[]` and `[^]`, and `\s` and `\S`, which become
   * classes of the JavaScript white space. For a RegExp object the flags `i`, `m` and `s` become
   * a `(?ims)` prefix, and `.` without the `s` flag becomes a class that also excludes `\r`,
   * U+2028 and U+2029. A string has no flags: its `.` is left as it is.
   *
   * It does not turn any JavaScript regular expression into an RE2 one. What RE2 cannot do
   * (backreferences, lookaheads, the class set syntax of the `v` flag) is rejected here or by
   * `RE2JS.compile()`, and some constructs keep their RE2 meaning, such as `^` and `$` with the
   * `m` flag, which see only `\n` as the end of a line. The README lists them.
   *
   * @param {string|RegExp} expr - The JavaScript regular expression, or its source.
   * @returns {string} - The regular expression in RE2 syntax, to pass to `RE2JS.compile()`.
   * @throws {RE2JSSyntaxException} For a named backreference (`\k<name>`), and for the class
   * set syntax of a RegExp with the `v` flag.
   */
  static translateRegExp(expr) {
    return TranslateRegExpString.translate(expr)
  }

  /**
   * Helper: create new RE2JS with given regex and flags. Flregex is the regex with flags applied.
   * @param {string} regex
   * @param {number} [flags=0]
   * @returns {RE2JS}
   * @throws {RE2JSSyntaxException} if the regular expression is malformed, nests groups more
   * than 250 deep, or is too deep or too large by the parser's measure
   * @throws {RE2JSCompileException} if the compiled program would exceed the instruction budget
   */
  static compile(regex, flags = 0) {
    Utils.checkPattern(regex)
    Utils.checkFlags(flags)
    regex = Utils.toText(regex)
    let fregex = regex
    if ((flags & RE2JS.CASE_INSENSITIVE) !== 0) {
      fregex = `(?i)${fregex}`
    }
    if ((flags & RE2JS.DOTALL) !== 0) {
      fregex = `(?s)${fregex}`
    }
    if ((flags & RE2JS.MULTILINE) !== 0) {
      fregex = `(?m)${fregex}`
    }

    let re2Flags = RE2Flags.PERL
    if ((flags & RE2JS.DISABLE_UNICODE_GROUPS) !== 0) {
      re2Flags &= ~RE2Flags.UNICODE_GROUPS
    }
    if ((flags & RE2JS.LOOKBEHINDS) !== 0) {
      re2Flags |= RE2Flags.LOOKBEHIND
    }

    const p = new RE2JS(regex, flags)
    // The compiled RE2 regexp.
    p.re2Input = RE2.compileImpl(fregex, re2Flags, (flags & RE2JS.LONGEST_MATCH) !== 0)
    return p
  }

  /**
   * Matches a string against a regular expression.
   *
   * @param {string} regex the regular expression
   * @param {string|number[]|Uint8Array} input the input
   * @returns {boolean} true if the regular expression matches the entire input
   * @throws RE2JSSyntaxException if the regular expression is malformed
   */
  static matches(regex, input) {
    return RE2JS.compile(regex).testExact(input)
  }

  /**
   * This is visible for testing.
   * @private
   */
  static initTest(pattern, flags, re2) {
    if (pattern == null) {
      throw new Error('pattern is null')
    }
    if (re2 == null) {
      throw new Error('re2 is null')
    }
    const p = new RE2JS(pattern, flags)
    // The compiled RE2 regexp.
    p.re2Input = re2
    return p
  }

  /**
   *
   * @param {string} pattern
   * @param {number} flags
   */
  constructor(pattern, flags) {
    // The pattern string at construction time.
    this.patternInput = pattern
    // The flags at construction time.
    this.flagsInput = flags
    /** @type {import('./RE2.js').RE2} */
    this.re2Input = null
  }

  /**
   * Releases memory used by internal caches associated with this pattern. Does not change the
   * observable behaviour. Useful for tests that detect memory leaks via allocation tracking.
   */
  reset() {
    this.re2Input.reset()
  }

  /**
   * Returns the flags used in the constructor.
   * @returns {number}
   */
  flags() {
    return this.flagsInput
  }

  /**
   * Returns the pattern used in the constructor.
   * @returns {string}
   */
  pattern() {
    return this.patternInput
  }

  re2() {
    return this.re2Input
  }

  /**
   * Matches a string against a regular expression.
   *
   * @param {string|number[]|Uint8Array} input the input
   * @returns {boolean} true if the regular expression matches the entire input
   */
  matches(input) {
    return this.testExact(input)
  }

  /**
   * Creates a new {@code Matcher} matching the pattern against the input.
   *
   * @param {string|number[]|Uint8Array|MatcherInputBase} input the input string
   * @returns {Matcher}
   */
  matcher(input) {
    if (Utils.isByteArray(input)) {
      input = MatcherInput.utf8(input)
    }

    return new Matcher(this, input)
  }

  /**
   * Tests whether the regular expression matches any part of the input string.
   * Performance Note: This method is highly optimized. Because it only returns
   * a boolean and does not extract capture groups, it bypasses the `Matcher` overhead
   * and guarantees execution on the high-speed DFA engine whenever possible.
   *
   * @param {string|number[]|Uint8Array} input - The input string or UTF-8 byte array to test against.
   * @returns {boolean} `true` if the pattern is found anywhere in the input, `false` otherwise.
   */
  test(input) {
    if (Utils.isByteArray(input)) {
      // Reuse the existing UTF-8 fast-path method
      return this.re2Input.matchUTF8(input)
    }

    // Reuse the existing UTF-16 fast-path method
    return this.re2Input.match(input)
  }

  /**
   * Tests whether the regular expression matches the ENTIRE input string.
   * * **Performance Note:** This operates identically to `.matches()`, but is significantly
   * faster because it does not request capture group data. By requesting 0 capture groups,
   * it securely routes execution through the DFA fast-path.
   *
   * @param {string|number[]|Uint8Array} input - The input string or UTF-8 byte array to test against.
   * @returns {boolean} `true` if the exact input string fully matches the pattern, `false` otherwise.
   */
  testExact(input) {
    const machineInput = Utils.isByteArray(input)
      ? MachineInput.fromUTF8(input)
      : MachineInput.fromUTF16(input)

    return this.re2Input.executeEngine(machineInput, 0, RE2Flags.ANCHOR_BOTH, 0) !== null
  }

  /**
   * Executes a search for a match in a specified string.
   * Returns a result array, or null if no match is found.
   * The returned array perfectly mirrors standard JavaScript `RegExpExecArray`,
   * including `.index`, `.input`, and `.groups` properties.
   *
   * @param {string|number[]|Uint8Array} input the input string or byte array
   * @returns {Array|null} the match array with index, input, and groups properties, or null
   */
  exec(input) {
    const m = this.matcher(input)
    return m.find() ? execResult(m, input) : null
  }

  /**
   * Splits input around instances of the regular expression. It returns an array giving the strings
   * that occur before, between, and after instances of the regular expression.
   *
   * If {@code limit <= 0}, there is no limit on the size of the returned array. If
   * {@code limit == 0}, empty strings that would occur at the end of the array are omitted. If
   * {@code limit > 0}, at most limit strings are returned. The final string contains the remainder
   * of the input, possibly including additional matches of the pattern.
   *
   * @param {string|number[]|Uint8Array} input the input string or byte array to be split
   * @param {number} [limit=0] the limit, an integer: at most that many pieces if it is positive;
   *   as many as there are otherwise, without trailing empty strings if it is 0
   * @throws {TypeError} if the limit is not an integer
   * @returns {string[]} the split strings
   */
  split(input, limit = 0) {
    // A limit that is not an integer was compared as it came: '2' counted as 2, true as 1,
    // and null, NaN or 1.5 as "no limit, keep trailing empty strings"
    if (!Number.isInteger(limit)) {
      throw new TypeError(
        `The limit must be an integer, not ${typeof limit === 'number' ? limit : Utils.typeName(limit)}`
      )
    }
    const m = this.matcher(input)

    const result = []
    let emptiesSkipped = 0
    let last = 0

    while (m.find()) {
      if (last === 0 && m.end() === 0) {
        // Zero-width match at the beginning, skip
        last = m.end()
        continue
      }

      if (limit > 0 && result.length === limit - 1) {
        // no more room for matches
        break
      }

      if (last === m.start()) {
        // Empty match, may or may not be trailing.
        if (limit === 0) {
          emptiesSkipped += 1
          last = m.end()
          continue
        }
      } else {
        // If emptiesSkipped > 0 then limit == 0 and we have non-trailing empty matches to add before
        // this non-empty match.
        while (emptiesSkipped > 0) {
          result.push('')
          emptiesSkipped -= 1
        }
      }

      result.push(m.substring(last, m.start()))
      last = m.end()
    }

    if (limit === 0 && last !== m.inputLength()) {
      // Unlimited match, no more delimiters but we have a non-empty input at the end. Catch up any skipped empty
      // matches, then emit the final match.
      while (emptiesSkipped > 0) {
        result.push('')
        emptiesSkipped -= 1
      }

      result.push(m.substring(last, m.inputLength()))
    }

    if (limit !== 0 || (result.length === 0 && !(last === m.inputLength() && last > 0))) {
      result.push(m.substring(last, m.inputLength()))
    }

    return result
  }

  /**
   * Returns an iterator of all results matching a string against the regular expression,
   * including capturing groups.
   *
   * @param {string|number[]|Uint8Array} input the input string or byte array
   * @returns {IterableIterator<RegExpMatchArray>}
   */
  *matchAll(input) {
    const m = this.matcher(input)
    while (m.find()) {
      yield execResult(m, input)
    }
  }

  /**
   *
   * @returns {string}
   */
  toString() {
    return this.patternInput
  }

  /**
   * Returns the program size of this pattern.
   *
   * <p>
   * Similar to the C++ implementation, the program size is a very approximate measure of a regexp's
   * "cost". Larger numbers are more expensive than smaller numbers.
   * </p>
   *
   * @returns {number} the program size of this pattern
   */
  programSize() {
    return this.re2Input.numberOfInstructions()
  }

  /**
   * Returns the number of capturing groups in this matcher's pattern. Group zero denotes the entire
   * pattern and is excluded from this count.
   *
   * @returns {number} the number of capturing groups in this pattern
   */
  groupCount() {
    return this.re2Input.numberOfCapturingGroups()
  }

  /**
   * Return a map of the capturing groups in this matcher's pattern, where key is the name and value
   * is the index of the group in the pattern.
   * @returns {Record<string, number>}
   */
  namedGroups() {
    return this.re2Input.namedGroups
  }

  /**
   *
   * @param {*} other
   * @returns {boolean}
   */
  equals(other) {
    if (this === other) {
      return true
    }
    if (other === null || this.constructor !== other.constructor) {
      return false
    }

    return this.flagsInput === other.flagsInput && this.patternInput === other.patternInput
  }
}

/**
 * Creates an RE2JS regex directly from a template literal.
 * @overload
 * @param {TemplateStringsArray} stringsOrFlags - The raw string segments of the template literal.
 * @param {...any} values - The interpolated values.
 * @returns {RE2JS}
 */
/**
 * Creates a template literal tag function with specific RE2JS flags.
 * @overload
 * @param {number} stringsOrFlags - The RE2JS flags to apply (e.g., RE2JS.CASE_INSENSITIVE).
 * @returns {(strings: TemplateStringsArray, ...tagValues: any[]) => RE2JS}
 */
/**
 * Implementation signature
 * @param {TemplateStringsArray | number} stringsOrFlags
 * @param {...any} values
 * @returns {RE2JS | ((strings: TemplateStringsArray, ...tagValues: any[]) => RE2JS)}
 */
// A declaration, not an arrow function: TypeScript (from version 7) applies JSDoc @overload
// tags only to declarations, and otherwise publishes a union return type for both forms.
// oxlint-disable-next-line func-style
function re(stringsOrFlags, ...values) {
  if (Array.isArray(stringsOrFlags) && 'raw' in stringsOrFlags) {
    const pattern = String.raw(stringsOrFlags, ...values)
    return RE2JS.compile(pattern)
  }

  // re() and re(undefined) mean no flags. Anything else that is not a combination of the flags
  // is refused here, as RE2JS.compile() refuses it: re('i') used to be taken for no flags.
  const flags = /** @type {number} */ (stringsOrFlags === void 0 ? 0 : stringsOrFlags)
  Utils.checkFlags(flags)

  return (strings, ...tagValues) => {
    const pattern = String.raw(strings, ...tagValues)
    return RE2JS.compile(pattern, flags)
  }
}

export {
  re,
  RE2JS,
  RE2Set,
  Matcher,
  MatcherInput,
  MatcherInputBase,
  RE2JSException,
  RE2JSSyntaxException,
  RE2JSCompileException,
  RE2JSGroupException,
  RE2JSFlagsException,
  RE2JSInternalException
}
