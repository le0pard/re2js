import { Codepoint } from './Codepoint.js'
import { RE2Flags } from './RE2Flags.js'
import { Unicode } from './Unicode.js'
import { Utils } from './Utils.js'
import { createEnum } from './helpers.js'

/**
 * Regular expression abstract syntax tree. Produced by parser, used by compiler. NB, this
 * corresponds to {@code syntax.regexp} in the Go implementation; Go's {@code regexp} is called
 * {@code RE2} in Java.
 */
export class Regexp {
  static Op = createEnum([
    'NO_MATCH', // Matches no strings.
    'EMPTY_MATCH', // Matches empty string.
    'LITERAL', // Matches runes[] sequence
    'CHAR_CLASS', // Matches Runes interpreted as range pair list
    'ANY_CHAR_NOT_NL', // Matches any character except '\n'
    'ANY_CHAR', // Matches any character
    'BEGIN_LINE', // Matches empty string at end of line
    'END_LINE', // Matches empty string at end of line
    'BEGIN_TEXT', // Matches empty string at beginning of text
    'END_TEXT', // Matches empty string at end of text
    'WORD_BOUNDARY', // Matches word boundary `\b`
    'NO_WORD_BOUNDARY', // Matches word non-boundary `\B`
    'CAPTURE', // Capturing subexpr with index cap, optional name name
    'STAR', // Matches subs[0] zero or more times.
    'PLUS', // Matches subs[0] one or more times.
    'QUEST', // Matches subs[0] zero or one times.
    'REPEAT', // Matches subs[0] [min, max] times; max=-1 => no limit.
    'CONCAT', // Matches concatenation of subs[]
    'ALTERNATE', // Matches union of subs[]
    'PLB', // Positive LookBehind
    'NLB', // Negative LookBehind
    // Pseudo ops, used internally by Parser for parsing stack:
    'LEFT_PAREN',
    'VERTICAL_BAR'
  ])

  static isPseudoOp(op) {
    return op >= Regexp.Op.LEFT_PAREN
  }

  static emptySubs() {
    return []
  }

  static quoteIfHyphen(rune) {
    if (rune === Codepoint.CODES['-']) {
      return '\\'
    }
    return ''
  }

  static fromRegexp(re) {
    const regex = new Regexp(re.op)
    regex.flags = re.flags
    regex.subs = re.subs
    regex.runes = re.runes
    regex.cap = re.cap
    regex.min = re.min
    regex.max = re.max
    regex.name = re.name
    regex.namedGroups = re.namedGroups
    regex.lb = re.lb // Track lookbehind index
    return regex
  }

  constructor(op) {
    this.op = op // operator
    this.flags = 0 // bitmap of parse flags
    // subexpressions, if any.  Never null.
    // subs[0] is used as the freelist.
    this.subs = Regexp.emptySubs()
    this.runes = new Int32Array(0) // matched runes, for LITERAL, CHAR_CLASS
    this.min = 0 // min for REPEAT
    this.max = 0 // max for REPEAT
    this.cap = 0 // capturing index, for CAPTURE
    this.name = null // capturing name, for CAPTURE
    this.namedGroups = Object.create(null) // map of group name -> capturing index
    this.lb = 0 // Lookbehind index tracking
  }

  reinit() {
    this.flags = 0
    this.subs = Regexp.emptySubs()
    this.runes = new Int32Array(0)
    this.cap = 0
    this.min = 0
    this.max = 0
    this.name = null
    this.namedGroups = Object.create(null)
    this.lb = 0
  }

  toString() {
    return this.appendTo()
  }

  // appendTo() appends the Perl syntax for |this| regular expression to out
  appendTo() {
    let out = ''
    switch (this.op) {
      case Regexp.Op.NO_MATCH:
        out += '[^\\x00-\\x{10FFFF}]'
        break
      case Regexp.Op.EMPTY_MATCH:
        out += '(?:)'
        break
      case Regexp.Op.STAR:
      case Regexp.Op.PLUS:
      case Regexp.Op.QUEST:
      case Regexp.Op.REPEAT: {
        const sub = this.subs[0]
        if (sub.op > Regexp.Op.CAPTURE || (sub.op === Regexp.Op.LITERAL && sub.runes.length > 1)) {
          out += `(?:${sub.appendTo()})`
        } else {
          out += sub.appendTo()
        }
        switch (this.op) {
          case Regexp.Op.STAR:
            out += '*'
            break
          case Regexp.Op.PLUS:
            out += '+'
            break
          case Regexp.Op.QUEST:
            out += '?'
            break
          case Regexp.Op.REPEAT:
            out += `{${this.min}`
            if (this.min !== this.max) {
              out += ','
              if (this.max >= 0) {
                out += this.max
              }
            }
            out += '}'
            break
        }
        if ((this.flags & RE2Flags.NON_GREEDY) !== 0) {
          out += '?'
        }
        break
      }

      case Regexp.Op.CONCAT: {
        for (let sub of this.subs) {
          if (sub.op === Regexp.Op.ALTERNATE) {
            out += `(?:${sub.appendTo()})`
          } else {
            out += sub.appendTo()
          }
        }
        break
      }

      case Regexp.Op.ALTERNATE: {
        let sep = ''
        for (let sub of this.subs) {
          out += sep
          sep = '|'
          out += sub.appendTo()
        }
        break
      }

      case Regexp.Op.LITERAL:
        if ((this.flags & RE2Flags.FOLD_CASE) !== 0) {
          out += '(?i:'
        }
        for (let rune of this.runes) {
          out += Utils.escapeRune(rune)
        }
        if ((this.flags & RE2Flags.FOLD_CASE) !== 0) {
          out += ')'
        }
        break
      case Regexp.Op.ANY_CHAR_NOT_NL:
        out += '(?-s:.)'
        break
      case Regexp.Op.ANY_CHAR:
        out += '(?s:.)'
        break
      case Regexp.Op.PLB:
        out += `(?<=${this.subs[0].appendTo()})`
        break
      case Regexp.Op.NLB:
        out += `(?<!${this.subs[0].appendTo()})`
        break
      case Regexp.Op.CAPTURE:
        if (this.name === null || this.name.length === 0) {
          out += '('
        } else {
          out += `(?P<${this.name}>`
        }
        if (this.subs[0].op !== Regexp.Op.EMPTY_MATCH) {
          out += this.subs[0].appendTo()
        }
        out += ')'
        break
      case Regexp.Op.BEGIN_TEXT:
        out += '\\A'
        break
      case Regexp.Op.END_TEXT:
        if ((this.flags & RE2Flags.WAS_DOLLAR) !== 0) {
          out += '(?-m:$)'
        } else {
          out += '\\z'
        }
        break
      case Regexp.Op.BEGIN_LINE:
        out += '^'
        break
      case Regexp.Op.END_LINE:
        out += '$'
        break
      case Regexp.Op.WORD_BOUNDARY:
        out += '\\b'
        break
      case Regexp.Op.NO_WORD_BOUNDARY:
        out += '\\B'
        break
      case Regexp.Op.CHAR_CLASS:
        if (this.runes.length % 2 !== 0) {
          out += '[invalid char class]'
          break
        }

        out += '['
        if (this.runes.length === 0) {
          out += '^\\x00-\\x{10FFFF}'
        } else if (this.runes[0] === 0 && this.runes[this.runes.length - 1] === Unicode.MAX_RUNE) {
          out += '^'

          for (let i = 1; i < this.runes.length - 1; i += 2) {
            const lo = this.runes[i] + 1
            const hi = this.runes[i + 1] - 1

            out += Regexp.quoteIfHyphen(lo)
            out += Utils.escapeRune(lo)
            if (lo !== hi) {
              out += '-'
              out += Regexp.quoteIfHyphen(hi)
              out += Utils.escapeRune(hi)
            }
          }
        } else {
          for (let i = 0; i < this.runes.length; i += 2) {
            const lo = this.runes[i]
            const hi = this.runes[i + 1]
            out += Regexp.quoteIfHyphen(lo)
            out += Utils.escapeRune(lo)
            if (lo !== hi) {
              out += '-'
              out += Regexp.quoteIfHyphen(hi)
              out += Utils.escapeRune(hi)
            }
          }
        }
        out += ']'
        break
      default:
        out += this.op
        break
    }
    return out
  }

  // maxCap() walks the regexp to find the maximum capture index.
  // The walk keeps the pending subexpressions on an explicit stack rather than
  // recursing, so it does not depend on the size of the JS call stack.
  maxCap() {
    let m = 0
    const stack = [this]
    while (stack.length > 0) {
      const re = stack.pop()
      if (re.op === Regexp.Op.CAPTURE && m < re.cap) {
        m = re.cap
      }
      if (re.subs !== null) {
        for (let i = 0; i < re.subs.length; i++) {
          stack.push(re.subs[i])
        }
      }
    }
    return m
  }

  // equals() returns true if this and that have identical structure.
  // Like Go's Equal it compares a regexp before its subexpressions and those from left to
  // right, and stops at the first difference; factoring relies on that to tell alternatives
  // apart by how they begin. The regexps whose subexpressions are being compared wait on an
  // explicit stack rather than in recursive calls, for the same reason as in maxCap().
  equals(that) {
    const xs = [this]
    const ys = [that]
    const next = [-1] // index of the next pair of subexpressions; -1 before the regexps themselves
    while (xs.length > 0) {
      const top = xs.length - 1
      const x = xs[top]
      const y = ys[top]
      if (next[top] < 0) {
        if (!Regexp.sameNode(x, y)) {
          return false
        }
        next[top] = 0
      }
      const i = next[top]
      if (i < Regexp.comparedSubs(x)) {
        next[top] = i + 1
        xs.push(x.subs[i])
        ys.push(y.subs[i])
        next.push(-1)
        continue
      }
      xs.pop()
      ys.pop()
      next.pop()
    }
    return true
  }

  // comparedSubs returns how many subexpressions of re equals() compares.
  static comparedSubs(re) {
    switch (re.op) {
      case Regexp.Op.ALTERNATE:
      case Regexp.Op.CONCAT:
        return re.subs.length
      case Regexp.Op.STAR:
      case Regexp.Op.PLUS:
      case Regexp.Op.QUEST:
      case Regexp.Op.REPEAT:
      case Regexp.Op.CAPTURE:
      case Regexp.Op.PLB:
      case Regexp.Op.NLB:
        return 1
    }
    return 0
  }

  // sameNode reports whether x and y are the same kind of regexp with the same attributes
  // and the same number of subexpressions. It does not look into the subexpressions.
  static sameNode(x, y) {
    if (!(y !== null && y instanceof Regexp)) {
      return false
    }
    if (x.op !== y.op) {
      return false
    }
    switch (x.op) {
      case Regexp.Op.END_TEXT: {
        if ((x.flags & RE2Flags.WAS_DOLLAR) !== (y.flags & RE2Flags.WAS_DOLLAR)) {
          return false
        }
        break
      }
      case Regexp.Op.LITERAL:
      case Regexp.Op.CHAR_CLASS: {
        if ((x.flags & RE2Flags.FOLD_CASE) !== (y.flags & RE2Flags.FOLD_CASE)) {
          return false
        }
        if (x.runes === null && y.runes === null) {
          break
        }
        if (x.runes === null || y.runes === null) {
          return false
        }
        if (x.runes.length !== y.runes.length) {
          return false
        }
        for (let i = 0; i < x.runes.length; i++) {
          if (x.runes[i] !== y.runes[i]) {
            return false
          }
        }
        break
      }
      case Regexp.Op.ALTERNATE:
      case Regexp.Op.CONCAT: {
        if (x.subs.length !== y.subs.length) {
          return false
        }
        break
      }
      case Regexp.Op.STAR:
      case Regexp.Op.PLUS:
      case Regexp.Op.QUEST: {
        if ((x.flags & RE2Flags.NON_GREEDY) !== (y.flags & RE2Flags.NON_GREEDY)) {
          return false
        }
        break
      }
      case Regexp.Op.REPEAT: {
        if (
          (x.flags & RE2Flags.NON_GREEDY) !== (y.flags & RE2Flags.NON_GREEDY) ||
          x.min !== y.min ||
          x.max !== y.max
        ) {
          return false
        }
        break
      }
      case Regexp.Op.CAPTURE: {
        if (x.cap !== y.cap || (x.name === null ? y.name !== null : x.name !== y.name)) {
          return false
        }
        break
      }
      case Regexp.Op.PLB:
      case Regexp.Op.NLB: {
        if (x.lb !== y.lb) {
          return false
        }
        break
      }
    }
    return true
  }
}
