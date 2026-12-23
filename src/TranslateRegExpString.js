import { Unicode } from './Unicode.js'
import { Utils } from './Utils.js'
import { RE2JSSyntaxException } from './exceptions.js'

// What \s matches in JavaScript, as sorted code point ranges: the WhiteSpace and LineTerminator
// code points of ECMAScript, which are tab to carriage return, U+FEFF and the Unicode space
// separators (category Zs). RE2's \s is only [\t\n\f\r ].
const JS_SPACE_RANGES = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff]
]

// The code points outside the sorted |ranges|, as sorted ranges
const complementRanges = (ranges) => {
  const result = []
  let next = 0
  for (const [lo, hi] of ranges) {
    if (lo > next) result.push([next, lo - 1])
    next = hi + 1
  }
  if (next <= Unicode.MAX_RUNE) result.push([next, Unicode.MAX_RUNE])
  return result
}

const hexEscape = (codePoint) => `\\x{${codePoint.toString(16).toUpperCase()}}`

// The members of an RE2 character class (what goes between its brackets) matching |ranges|
const classMembers = (ranges) =>
  ranges
    .map(([lo, hi]) => (lo === hi ? hexEscape(lo) : `${hexEscape(lo)}-${hexEscape(hi)}`))
    .join('')

const JS_SPACE = classMembers(JS_SPACE_RANGES)
// RE2 has no class syntax for "all but these" inside a larger class, as [a\S] needs
const JS_NOT_SPACE = classMembers(complementRanges(JS_SPACE_RANGES))
// "." without the s flag in JavaScript: any character but its four line terminators. RE2's "."
// leaves out only \n.
const JS_DOT = '[^\\n\\r\\x{2028}\\x{2029}]'

const ERR_NAMED_BACKREFERENCE = 'unsupported named backreference'
const ERR_CLASS_SET = 'unsupported class set syntax of the v flag'

/**
 * Transform JS regex string to RE2 regex string
 */
class TranslateRegExpString {
  static isHexadecimal(ch) {
    return ('0' <= ch && ch <= '9') || ('A' <= ch && ch <= 'F') || ('a' <= ch && ch <= 'f')
  }

  // The UTF-16 code unit of the \uXXXX escape that starts at |pos|, or -1 if there is none
  static unicodeEscapeAt(data, pos) {
    if (data[pos] !== '\\' || data[pos + 1] !== 'u' || pos + 5 >= data.length) return -1
    for (let j = pos + 2; j < pos + 6; j++) {
      if (!TranslateRegExpString.isHexadecimal(data[j])) return -1
    }
    return parseInt(data.substring(pos + 2, pos + 6), 16)
  }

  // Whether the s flag is set inside the group whose "(?" ends just before |pos|, where it is
  // |dotAll| outside: a group can change it with modifiers, as in (?s:...) or (?i-s:...)
  static dotAllInGroup(data, pos, dotAll) {
    let result = dotAll
    let adding = true
    for (let j = pos; j < data.length; j++) {
      const ch = data[j]
      if (ch === ':') return result
      if (ch === '-' && adding) {
        adding = false
      } else if (ch === 's') {
        result = adding
      } else if (ch !== 'i' && ch !== 'm') {
        break // another kind of group: a lookaround or a named capture
      }
    }
    return dotAll
  }

  static translate(data) {
    let prefixFlags = ''
    // The s and v flags change what the source means, and only a RegExp says whether they are
    // set. A string has no flags: its "." and its classes are kept as they are, so that the
    // flags it is later compiled with still apply.
    let hasFlags = false
    let dotAll = false
    let unicodeSets = false

    // The tag check also recognizes a RegExp from another realm (an iframe, a vm context)
    if (Object.prototype.toString.call(data) === '[object RegExp]') {
      if (data.ignoreCase) prefixFlags += 'i'
      if (data.multiline) prefixFlags += 'm'
      if (data.dotAll) prefixFlags += 's'

      hasFlags = true
      dotAll = data.dotAll === true
      unicodeSets = data.unicodeSets === true

      // execution flags ('g', 'y') are safely ignored here.
      data = data.source
    }

    // Anything else is handed back as it is (the tests pin this); RE2JS.compile() rejects it
    if (!Utils.isString(data)) {
      return data
    }
    // a String object is translated like the string it holds
    data = Utils.toText(data)

    let result = ''
    let changed = false
    let size = data.length

    if (size === 0) {
      result = '(?:)'
      changed = true
    }

    let inCharClass = false
    let classStart = 0
    // The value of dotAll outside each group that is open
    const dotAllOutside = []
    let hasNamedGroup = false
    let namedBackreference = null
    let i = 0

    while (i < size) {
      let ch = data[i]

      if (ch === '\\') {
        if (i + 1 < size) {
          ch = data[i + 1]
          switch (ch) {
            case '\\': {
              result += '\\\\'
              i += 2
              continue
            }
            case 'c': {
              if (i + 2 < size) {
                let nextCh = data[i + 2]
                let code = nextCh.charCodeAt(0)
                if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
                  let val = code % 32
                  result += '\\x'
                  result += (val >> 4).toString(16).toUpperCase()
                  result += (val & 15).toString(16).toUpperCase()
                  i += 3
                  changed = true
                  continue
                }
              }
              result += 'c'
              i += 2
              changed = true
              continue
            }
            case 'u': {
              if (i + 2 < size) {
                let nextCh = data[i + 2]
                if (nextCh === '{') {
                  // Must have a closing brace and at least one valid hex digit inside
                  let j = i + 3
                  let hasHex = false
                  let closed = false

                  while (j < size) {
                    const hexChar = data[j]
                    if (hexChar === '}') {
                      closed = true
                      break
                    }
                    if (!TranslateRegExpString.isHexadecimal(hexChar)) {
                      break
                    }
                    hasHex = true
                    j++
                  }

                  if (closed && hasHex) {
                    result += '\\x'
                    i += 2
                    changed = true
                    continue
                  }
                } else {
                  const unit = TranslateRegExpString.unicodeEscapeAt(data, i)
                  if (unit >= 0) {
                    // A lead and a trail surrogate escape in a row (D83D, DE00) are one code
                    // point written as its two UTF-16 code units. RE2 matches whole code
                    // points, and none of them is half of a pair.
                    const trail =
                      unit >= 0xd800 && unit <= 0xdbff
                        ? TranslateRegExpString.unicodeEscapeAt(data, i + 6)
                        : -1
                    if (trail >= 0xdc00 && trail <= 0xdfff) {
                      result += hexEscape(((unit - 0xd800) << 10) + (trail - 0xdc00) + 0x10000)
                      i += 12
                    } else {
                      result += '\\x{' + data.substring(i + 2, i + 6) + '}'
                      i += 6
                    }
                    changed = true
                    continue
                  }
                }
              }

              // Graceful degradation for invalid/unclosed \u sequences
              result += 'u'
              i += 2
              changed = true
              continue
            }
            case 'x': {
              let isValidHex = false

              if (i + 2 < size && data[i + 2] === '{') {
                // Must have a closing brace and at least one valid hex digit inside
                let j = i + 3
                let hasHex = false
                let closed = false

                while (j < size) {
                  const hexChar = data[j]
                  if (hexChar === '}') {
                    closed = true
                    break
                  }
                  if (!TranslateRegExpString.isHexadecimal(hexChar)) {
                    break
                  }
                  hasHex = true
                  j++
                }

                if (closed && hasHex) {
                  isValidHex = true
                }
              } else if (
                i + 3 < size &&
                TranslateRegExpString.isHexadecimal(data[i + 2]) &&
                TranslateRegExpString.isHexadecimal(data[i + 3])
              ) {
                isValidHex = true
              }

              if (isValidHex) {
                result += '\\x'
                i += 2
              } else {
                result += 'x'
                i += 2
                changed = true
              }
              continue
            }
            case 's':
            case 'S': {
              const members = ch === 's' ? JS_SPACE : JS_NOT_SPACE
              if (inCharClass) {
                // The members join the class. In JS a "-" beside a class escape is a literal,
                // which has to be said here: the members start and end with a code point, and
                // RE2 would read "a-" before it or "-a" after it as a range. The "-" before
                // it is escaped where it is read, below.
                result += members
                i += 2
                if (data[i] === '-' && !unicodeSets) {
                  result += '\\-'
                  i += 1
                }
              } else {
                result += (ch === 's' ? '[' : '[^') + JS_SPACE + ']'
                i += 2
              }
              changed = true
              continue
            }
            case 'k': {
              // A named backreference if the pattern has a named group, which may come later:
              // decided after the loop. Without one, JS reads \k as the letter k.
              if (!inCharClass && namedBackreference === null) {
                const end = data[i + 2] === '<' ? data.indexOf('>', i + 3) : -1
                namedBackreference = end < 0 ? '\\k' : data.substring(i, end + 1)
              }
              result += 'k'
              i += 2
              changed = true
              continue
            }
            // Whitelist of valid RE2/JS alphanumeric escapes
            case 'n':
            case 'r':
            case 't':
            case 'a':
            case 'f':
            case 'v':
            case 'd':
            case 'D':
            case 'w':
            case 'W':
            case 'b':
            case 'B':
            case 'p':
            case 'P':
            case 'A':
            case 'z':
            case 'Q':
            case 'E':
            case '0':
            case '1':
            case '2':
            case '3':
            case '4':
            case '5':
            case '6':
            case '7': {
              result += '\\' + ch
              i += 2
              continue
            }
            default: {
              if (ch === 'q' && inCharClass && unicodeSets) {
                // [\q{abc}] matches a whole string
                throw new RE2JSSyntaxException(ERR_CLASS_SET, data.substring(classStart))
              }
              let cp = data.codePointAt(i + 1)
              let isAlphaNum =
                (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122)

              if (isAlphaNum) {
                // Invalid JS alphanumeric escape sequence (e.g. \8, \9, \e, \K)
                // Gracefully degrade to the literal character to prevent RE2 syntax crashes
                let symSize = Utils.charCount(cp)
                result += data.substring(i + 1, i + 1 + symSize)
                i += symSize + 1
                changed = true
              } else {
                // Escaped symbol (e.g. \., \*, \])
                result += '\\'
                let symSize = Utils.charCount(cp)
                result += data.substring(i + 1, i + 1 + symSize)
                i += symSize + 1
              }
              continue
            }
          }
        }
      } else if (ch === '/') {
        result += '\\/'
        i += 1
        changed = true
        continue
      } else if (ch === '.' && !inCharClass && hasFlags && !dotAll) {
        result += JS_DOT
        i += 1
        changed = true
        continue
      } else if (
        inCharClass &&
        unicodeSets &&
        (ch === '[' || ((ch === '-' || ch === '&') && data[i + 1] === ch))
      ) {
        // With the v flag a class can hold other classes, and subtract (--) or intersect (&&)
        // them. RE2 has none of that, and reads the same text as a class of other characters.
        throw new RE2JSSyntaxException(ERR_CLASS_SET, data.substring(classStart))
      } else if (
        inCharClass &&
        ch === '-' &&
        data[i + 1] === '\\' &&
        (data[i + 2] === 's' || data[i + 2] === 'S')
      ) {
        // The literal "-" before a \s or \S of a class (see where they are translated)
        result += '\\-'
        i += 1
        changed = true
        continue
      } else if (ch === '[') {
        // JS's empty class [] matches nothing and [^] any character. RE2 has no empty class: to
        // it a ] right after [ or [^ is a member, so both would start a longer class.
        if (!inCharClass && data[i + 1] === ']') {
          result += '[^\\x00-\\x{10FFFF}]'
          i += 2
          changed = true
          continue
        }
        if (!inCharClass && data[i + 1] === '^' && data[i + 2] === ']') {
          result += '[\\x00-\\x{10FFFF}]'
          i += 3
          changed = true
          continue
        }
        // Track entry into a character class (protects syntax inside)
        if (!inCharClass) classStart = i
        inCharClass = true
      } else if (ch === ']') {
        // Track exit of a character class
        inCharClass = false
      } else if (!inCharClass && ch === '(') {
        dotAllOutside.push(dotAll)
        if (data[i + 1] === '?') {
          if (data[i + 2] === '<' && i + 3 < size && !'=!>)'.includes(data[i + 3])) {
            hasNamedGroup = true
            result += '(?P<'
            i += 3
            changed = true
            continue
          }
          dotAll = TranslateRegExpString.dotAllInGroup(data, i + 2, dotAll)
        }
      } else if (!inCharClass && ch === ')') {
        if (dotAllOutside.length > 0) dotAll = dotAllOutside.pop()
      }

      let cp = data.codePointAt(i)
      let symSize = Utils.charCount(cp)
      result += data.substring(i, i + symSize)
      i += symSize
    }

    if (hasNamedGroup && namedBackreference !== null) {
      throw new RE2JSSyntaxException(ERR_NAMED_BACKREFERENCE, namedBackreference)
    }

    const finalResult = changed ? result : data

    // Append any extracted inline flags
    if (prefixFlags.length > 0) {
      return `(?${prefixFlags})${finalResult}`
    }

    return finalResult
  }
}

export { TranslateRegExpString }
