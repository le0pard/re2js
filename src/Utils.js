import { Codepoint } from './Codepoint.js'
import { Unicode } from './Unicode.js'
import { PublicFlags } from './PublicFlags.js'
import { RE2JSFlagsException } from './exceptions.js'
/**
 * Size of the precomputed single-byte lookup table.
 * Covers standard ASCII and Latin-1 characters for fast-path execution.
 */
const FAST_PATH_TABLE_SIZE = 256
/**
 * Precomputed lookup table for Word Boundary (\b, \B) assertions.
 * * By precomputing the boolean results for standard ASCII word ranges
 * ('a'-'z', 'A'-'Z', '0'-'9', '_'), we completely eliminate 4 logical
 * branches from the NFA's hot execution loop. This prevents costly
 * CPU branch mispredictions when scanning large strings.
 */
const WORD_RUNE_TABLE = new Uint8Array(FAST_PATH_TABLE_SIZE)
for (let i = 0; i < FAST_PATH_TABLE_SIZE; i++) {
  WORD_RUNE_TABLE[i] =
    (97 <= i && i <= 122) || // 'a' - 'z'
    (65 <= i && i <= 90) || // 'A' - 'Z'
    (48 <= i && i <= 57) || // '0' - '9'
    i === 95 // '_'
      ? 1
      : 0
}

let cachedNativeEncoder = null
let cachedNativeDecoder = null
/**
 * Various constants and helper utilities.
 */
class Utils {
  static METACHARACTERS = '\\.+*?()|[]{}^$'

  //// EMPTY_* flags
  static EMPTY_BEGIN_LINE = 0x01
  static EMPTY_END_LINE = 0x02
  static EMPTY_BEGIN_TEXT = 0x04
  static EMPTY_END_TEXT = 0x08
  static EMPTY_WORD_BOUNDARY = 0x10
  static EMPTY_NO_WORD_BOUNDARY = 0x20
  static EMPTY_ALL = -1

  static emptyInts() {
    return []
  }

  /**
   * Whether |value| is a string: a primitive, or a String object (from any realm)
   * @param {unknown} value
   * @returns {value is string}
   */
  static isString(value) {
    if (typeof value === 'string') {
      return true
    }
    // Only an object can be a String object; a number (a group index, say) is answered here
    if (typeof value !== 'object' || value === null) {
      return false
    }
    // The tag also recognizes a String object from another realm, but any object can give
    // itself that tag (Symbol.toStringTag); only a String object has a string inside
    if (Object.prototype.toString.call(value) !== '[object String]') {
      return false
    }
    try {
      String.prototype.valueOf.call(value)
      return true
    } catch {
      return false
    }
  }

  // A short description of |value| for error messages: "number", "null", "RegExp", ...
  static typeName(value) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
      return value === null ? 'null' : typeof value
    }
    return Object.prototype.toString.call(value).slice(8, -1)
  }

  // |value| as an error message shows it: a number or a string as it is, anything else by its
  // type. A template would throw a TypeError of its own for a symbol or an object that has no
  // toString, in place of the error it was written for.
  static describe(value) {
    return typeof value === 'number' || typeof value === 'string'
      ? `${value}`
      : Utils.typeName(value)
  }

  // Throws unless |pattern| is a string. Anything else (a RegExp object, a number) used to be
  // read as an empty pattern, which matches every input.
  static checkPattern(pattern) {
    if (!Utils.isString(pattern)) {
      throw new TypeError(
        `The pattern must be a string, not ${Utils.typeName(pattern)} (RE2JS.translateRegExp() converts a RegExp)`
      )
    }
  }

  // Throws unless |input| is a string, where UTF-16 text is asked for. A byte array is text to
  // match too, but as UTF-8 (MatcherInput.utf8); taken for a string here it was searched as
  // the string of its numbers.
  static checkStringInput(input) {
    Utils.checkInput(input)
    if (!Utils.isString(input)) {
      throw new TypeError('The input must be a string here, not a byte array (bytes are UTF-8)')
    }
  }

  // Throws unless |input| is text to match: a string, or UTF-8 bytes (see isByteArray)
  static checkInput(input) {
    if (!Utils.isString(input) && !Utils.isByteArray(input)) {
      throw new TypeError(
        `The input must be a string or a byte array (Uint8Array or number[]), not ${Utils.typeName(input)}`
      )
    }
  }

  // The bytes of a byte array that is given as input. A plain array of numbers is read once,
  // each number as the byte that a Uint8Array would hold (modulo 256, so that -61 is 0xC3, as
  // re2j reads the signed bytes of Java). Every part of the engines then sees the same bytes:
  // read where they were used, a number outside 0..255 was a byte to one part and not to
  // another, and "abc" was not found in [120, 353, 98, 99].
  /**
   * @param {Uint8Array|number[]|null} input
   * @returns {Uint8Array|null}
   */
  static toBytes(input) {
    if (!Array.isArray(input)) {
      return input
    }
    // Refused before it is copied, not after. The copy is made with a loop: Uint8Array.from()
    // takes about 17 bytes for each element of an array with holes while it works, which is
    // gigabytes for an array that is mostly holes.
    Utils.checkLength(input.length)
    const bytes = new Uint8Array(input.length)
    for (let i = 0; i < input.length; i++) {
      const value = input[i]
      bytes[i] = typeof value === 'number' ? value : Utils.toByte(value, i)
    }
    return bytes
  }

  // The number that an element of a byte array stands for when it is not a number: a hole is
  // 0, '98' is 98, as a Uint8Array would take them. What cannot be a number is refused by name.
  static toByte(value, index) {
    try {
      return Number(value)
    } catch {
      throw new TypeError(
        `A byte array holds numbers: the element at ${index} is ${Utils.typeName(value)}`
      )
    }
  }

  // The text of a string that is given as a pattern or as input. A String object
  // (new String('a')) is read as the string it holds, so that nothing further in has to know
  // the two apart (typeof says "object" for one of them, and === compares them unequal).
  // The string inside is taken, not what the object's toString() says, which it may have
  // replaced.
  static toText(value) {
    return typeof value === 'string' ? value : String.prototype.valueOf.call(value)
  }

  // Positions in an input are kept as 32-bit integers, as in re2j (capture slots, the table
  // of lookbehinds). A string cannot be too long for that, a Uint8Array can: past 2^31 bytes a
  // match was reported at a negative index, or reading its groups threw.
  static MAX_INPUT_LENGTH = 0x7fffffff

  // Throws if an input of |length| is longer than positions can address.
  static checkLength(length) {
    if (length > Utils.MAX_INPUT_LENGTH) {
      throw new RangeError(
        `The input is too long: ${length} bytes, and at most ${Utils.MAX_INPUT_LENGTH} can be searched`
      )
    }
  }

  // Throws unless |value| is a string. |what| names it in the message: "The text to quote".
  static checkString(value, what) {
    if (!Utils.isString(value)) {
      throw new TypeError(`${what} must be a string, not ${Utils.typeName(value)}`)
    }
  }

  // Throws unless |replacement| is a replacement string or a replacer function.
  static checkReplacement(replacement) {
    if (typeof replacement !== 'function' && !Utils.isString(replacement)) {
      throw new TypeError(
        `The replacement must be a string or a function, not ${Utils.typeName(replacement)}`
      )
    }
  }

  // Throws unless |flags| is a combination of the public flags. A string such as 'i' used to be
  // accepted and ignored, as a bitwise operation turns it into 0.
  static checkFlags(flags) {
    const known =
      PublicFlags.MULTILINE |
      PublicFlags.DOTALL |
      PublicFlags.CASE_INSENSITIVE |
      PublicFlags.DISABLE_UNICODE_GROUPS |
      PublicFlags.LONGEST_MATCH |
      PublicFlags.LOOKBEHINDS
    // Compared as numbers: a bitwise test alone only sees the low 32 bits, and 2 ** 40 passed
    if (!Number.isInteger(flags) || (flags & known) !== flags) {
      throw new RE2JSFlagsException(
        'Flags should only be a combination of MULTILINE, DOTALL, CASE_INSENSITIVE, DISABLE_UNICODE_GROUPS, LONGEST_MATCH, LOOKBEHINDS'
      )
    }
  }

  static isByteArray(input) {
    // The tag check also accepts a Uint8Array from another realm (an iframe, a vm context),
    // for which instanceof is false, and Node's Buffer, which is a Uint8Array.
    // ArrayBuffer.isView is true only for a real view: an object that merely gives itself the
    // tag (Symbol.toStringTag) is not a byte array.
    return (
      Array.isArray(input) ||
      (ArrayBuffer.isView(input) && Object.prototype.toString.call(input) === '[object Uint8Array]')
    )
  }

  // Returns true iff |c| is an ASCII letter or decimal digit.
  static isalnum(c) {
    return (
      (Codepoint.CODES['0'] <= c && c <= Codepoint.CODES['9']) ||
      (Codepoint.CODES['a'] <= c && c <= Codepoint.CODES['z']) ||
      (Codepoint.CODES['A'] <= c && c <= Codepoint.CODES['Z'])
    )
  }

  // If |c| is an ASCII hex digit, returns its value, otherwise -1.
  static unhex(c) {
    if (Codepoint.CODES['0'] <= c && c <= Codepoint.CODES['9']) {
      return c - Codepoint.CODES['0']
    }
    if (Codepoint.CODES['a'] <= c && c <= Codepoint.CODES['f']) {
      return c - Codepoint.CODES['a'] + 10
    }
    if (Codepoint.CODES['A'] <= c && c <= Codepoint.CODES['F']) {
      return c - Codepoint.CODES['A'] + 10
    }
    return -1
  }

  // Appends a RE2 literal to |out| for rune |rune|,
  // with regexp metacharacters escaped.
  static escapeRune(rune) {
    let out = ''
    if (Unicode.isPrint(rune)) {
      if (Utils.METACHARACTERS.indexOf(String.fromCodePoint(rune)) >= 0) {
        out += '\\'
      }
      out += String.fromCodePoint(rune)
    } else {
      switch (rune) {
        case Codepoint.CODES['"']: // '"'
          out += '\\"'
          break
        case Codepoint.CODES['\\']: // '\\'
          out += '\\\\'
          break
        case Codepoint.CODES['\t']: // '\t'
          out += '\\t'
          break
        case Codepoint.CODES['\n']: // '\n'
          out += '\\n'
          break
        case Codepoint.CODES['\r']: // '\r'
          out += '\\r'
          break
        case Codepoint.CODES['\b']: // '\b'
          out += '\\b'
          break
        case Codepoint.CODES['\f']: // '\f'
          out += '\\f'
          break
        default: {
          let s = rune.toString(16)
          if (rune < 0x100) {
            out += '\\x'
            if (s.length === 1) {
              out += '0'
            }
            out += s
          } else {
            out += `\\x{${s}}`
          }
          break
        }
      }
    }
    return out
  }

  // Returns the array of runes in the specified JS UTF-16 string.
  static stringToRunes(str) {
    const string = String(str)
    const runes = []
    let i = 0

    while (i < string.length) {
      const cp = string.codePointAt(i)
      runes.push(cp)
      // Surrogate pairs (Emojis, etc.) are > 0xFFFF
      i += cp > Unicode.MAX_BMP ? 2 : 1
    }

    return new Int32Array(runes)
  }

  // Returns the JS UTF-16 string containing the single rune |r|.
  static runeToString(r) {
    return String.fromCodePoint(r)
  }

  // isWordRune reports whether r is consider a ``word character''
  // during the evaluation of the \b and \B zero-width assertions.
  // These assertions are ASCII-only: the word characters are [A-Za-z0-9_].
  static isWordRune(r) {
    return r < FAST_PATH_TABLE_SIZE ? WORD_RUNE_TABLE[r] === 1 : false
  }

  // emptyOpContext returns the zero-width assertions satisfied at the position
  // between the runes r1 and r2, a bitmask of EMPTY_* flags.
  // Passing r1 == -1 indicates that the position is at the beginning of the
  // text.
  // Passing r2 == -1 indicates that the position is at the end of the text.
  // oxlint-disable-next-line no-warning-comments
  // TODO(adonovan): move to Machine.
  static emptyOpContext(r1, r2) {
    let op = 0

    if (r1 < 0) {
      op |= Utils.EMPTY_BEGIN_TEXT | Utils.EMPTY_BEGIN_LINE
    }
    // Hardcode 10 for '\n'
    if (r1 === 10) {
      op |= Utils.EMPTY_BEGIN_LINE
    }
    if (r2 < 0) {
      op |= Utils.EMPTY_END_TEXT | Utils.EMPTY_END_LINE
    }

    // Hardcode 10 for '\n'
    if (r2 === 10) {
      op |= Utils.EMPTY_END_LINE
    }
    if (Utils.isWordRune(r1) !== Utils.isWordRune(r2)) {
      op |= Utils.EMPTY_WORD_BOUNDARY
    } else {
      op |= Utils.EMPTY_NO_WORD_BOUNDARY
    }
    return op
  }

  /**
   * Returns a string that quotes all regular expression metacharacters inside the argument text;
   * the returned string is a regular expression matching the literal text. For example,
   * {@code quoteMeta("[foo]").equals("\\[foo\\]")}.
   * @param {string} str
   * @returns {string}
   */
  static quoteMeta(str) {
    Utils.checkString(str, 'The text to quote')
    return Utils.toText(str)
      .split('') // A char loop is correct because all metacharacters fit in one UTF-16 code.
      .map((s) => {
        if (Utils.METACHARACTERS.indexOf(s) >= 0) {
          return `\\${s}`
        }
        return s
      })
      .join('')
  }

  static charCount(codePoint) {
    return codePoint > Unicode.MAX_BMP ? 2 : 1
  }

  /**
   * High-speed conversion from TypedArrays to standard JS Arrays.
   * Bypasses the expensive Symbol.iterator overhead of Array.from()
   */
  static toArray(typedArray) {
    const len = typedArray.length
    const res = new Array(len)
    for (let i = 0; i < len; i++) {
      res[i] = typedArray[i]
    }
    return res
  }

  static stringToUtf8ByteArray(str) {
    if (globalThis.TextEncoder) {
      if (!cachedNativeEncoder) cachedNativeEncoder = new TextEncoder()

      return cachedNativeEncoder.encode(str)
    } else {
      // fallback, if no TextEncoder
      let out = [],
        p = 0
      for (let i = 0; i < str.length; i++) {
        let c = str.charCodeAt(i)
        if (c < 128) {
          out[p++] = c
        } else if (c < 2048) {
          out[p++] = (c >> 6) | 192
          out[p++] = (c & 63) | 128
        } else if (
          (c & 0xfc00) === Unicode.MIN_HIGH_SURROGATE &&
          i + 1 < str.length &&
          (str.charCodeAt(i + 1) & 0xfc00) === Unicode.MIN_LOW_SURROGATE
        ) {
          // Surrogate Pair
          c =
            Unicode.MIN_SUPPLEMENTARY_CODE_POINT +
            ((c & 0x03ff) << 10) +
            (str.charCodeAt(++i) & 0x03ff)
          out[p++] = (c >> 18) | 240
          out[p++] = ((c >> 12) & 63) | 128
          out[p++] = ((c >> 6) & 63) | 128
          out[p++] = (c & 63) | 128
        } else {
          out[p++] = (c >> 12) | 224
          out[p++] = ((c >> 6) & 63) | 128
          out[p++] = (c & 63) | 128
        }
      }
      return out
    }
  }

  static utf8ByteArrayToString(bytes) {
    if (globalThis.TextDecoder) {
      if (!cachedNativeDecoder) cachedNativeDecoder = new TextDecoder('utf-8')

      const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
      return cachedNativeDecoder.decode(view)
    } else {
      // fallback, if no TextDecoder
      let out = [],
        pos = 0,
        c = 0
      while (pos < bytes.length) {
        let c1 = bytes[pos++]
        if (c1 < 128) {
          out[c++] = String.fromCharCode(c1)
        } else if (c1 > 191 && c1 < 224) {
          let c2 = bytes[pos++]
          out[c++] = String.fromCharCode(((c1 & 31) << 6) | (c2 & 63))
        } else if (c1 > 239 && c1 < 365) {
          // Surrogate Pair
          let c2 = bytes[pos++]
          let c3 = bytes[pos++]
          let c4 = bytes[pos++]
          let u =
            (((c1 & 7) << 18) | ((c2 & 63) << 12) | ((c3 & 63) << 6) | (c4 & 63)) -
            Unicode.MIN_SUPPLEMENTARY_CODE_POINT
          out[c++] = String.fromCharCode(Unicode.MIN_HIGH_SURROGATE + (u >> 10))
          out[c++] = String.fromCharCode(Unicode.MIN_LOW_SURROGATE + (u & 1023))
        } else {
          let c2 = bytes[pos++]
          let c3 = bytes[pos++]
          out[c++] = String.fromCharCode(((c1 & 15) << 12) | ((c2 & 63) << 6) | (c3 & 63))
        }
      }
      return out.join('')
    }
  }
}

export { Utils }
