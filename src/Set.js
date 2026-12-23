import { Compiler } from './Compiler.js'
import { Parser } from './Parser.js'
import { Simplify } from './Simplify.js'
import { DFA } from './DFA.js'
import { Machine } from './Machine.js'
import { MachineInput } from './MachineInput.js'
import { RE2Flags } from './RE2Flags.js'
import { PublicFlags } from './PublicFlags.js'
import { Utils } from './Utils.js'
import { RE2JSCompileException, RE2JSFlagsException } from './exceptions.js'

class RE2Set {
  /** @type {number} */
  static UNANCHORED = RE2Flags.UNANCHORED
  /** @type {number} */
  static ANCHOR_START = RE2Flags.ANCHOR_START
  /** @type {number} */
  static ANCHOR_BOTH = RE2Flags.ANCHOR_BOTH

  /**
   * Constructs a new RE2Set with the specified anchor mode and flags.
   * @param {number} [anchor=RE2Set.UNANCHORED] - The anchoring mode (e.g., RE2Set.UNANCHORED).
   * @param {number} [flags=0] - The public flags to apply to all patterns in the set.
   * @param {number} [maxMem=8388608] - The maximum memory in bytes to use for the DFA (default 8MB).
   */
  constructor(anchor = RE2Set.UNANCHORED, flags = 0, maxMem = 8388608) {
    // An unknown anchor used to be accepted and searched as UNANCHORED
    if (![RE2Set.UNANCHORED, RE2Set.ANCHOR_START, RE2Set.ANCHOR_BOTH].includes(anchor)) {
      throw new RE2JSFlagsException(
        'The anchor should be RE2Set.UNANCHORED, RE2Set.ANCHOR_START or RE2Set.ANCHOR_BOTH'
      )
    }
    Utils.checkFlags(flags)
    // NaN is what a missing setting turns into, and it is no budget at all: no comparison
    // with it holds, so nothing would ever be over it
    if (typeof maxMem !== 'number' || Number.isNaN(maxMem) || maxMem < 0) {
      throw new TypeError(
        `maxMem must be a number of bytes, not ${typeof maxMem === 'number' ? maxMem : Utils.typeName(maxMem)}`
      )
    }
    this.anchor = anchor
    this.jsFlags = flags
    this.maxMem = maxMem

    let re2Flags = RE2Flags.PERL
    if ((flags & PublicFlags.DISABLE_UNICODE_GROUPS) !== 0) {
      re2Flags &= ~RE2Flags.UNICODE_GROUPS
    }
    if ((flags & PublicFlags.LOOKBEHINDS) !== 0) {
      re2Flags |= RE2Flags.LOOKBEHIND
    }
    this.re2Flags = re2Flags

    this.regexps = []
    this.prog = null
    this.dfa = null
    this.dummyRe2 = null
  }

  /**
   * Adds a new regular expression pattern to the set.
   * Patterns cannot be added after the set has been compiled.
   * @param {string} pattern - The regular expression pattern to add.
   * @returns {number} The integer index assigned to the added pattern.
   * @throws {RE2JSCompileException} If patterns are added after compilation.
   */
  add(pattern) {
    if (this.prog) {
      throw new RE2JSCompileException('Cannot add patterns after compile')
    }
    Utils.checkPattern(pattern)
    pattern = Utils.toText(pattern)

    let fregex = pattern
    if ((this.jsFlags & PublicFlags.CASE_INSENSITIVE) !== 0) {
      fregex = `(?i)${fregex}`
    }
    if ((this.jsFlags & PublicFlags.DOTALL) !== 0) {
      fregex = `(?s)${fregex}`
    }
    if ((this.jsFlags & PublicFlags.MULTILINE) !== 0) {
      fregex = `(?m)${fregex}`
    }

    const re = Parser.parse(fregex, this.re2Flags)
    this.regexps.push(Simplify.simplify(re))
    return this.regexps.length - 1
  }

  /**
   * Compiles the added patterns into a single state machine.
   * This is automatically called on the first match if not called explicitly.
   * @returns {void}
   */
  compile() {
    if (this.prog) return
    // Each pattern is bounded by the parser, but their combined program is not; the compiler
    // applies the instruction budget of a single regexp to the set as a whole (RE2 compiles a
    // set under max_mem) and throws RE2JSCompileException when it runs out.
    this.prog = Compiler.compileSet(this.regexps)
    this.dfa = new DFA(this.prog, this.maxMem)
    this.dummyRe2 = {
      prog: this.prog,
      cond: this.prog.startCond(),
      prefix: '',
      prefixRune: 0,
      longest: false
    }
  }

  /**
   * Matches the input against the compiled set of regular expressions.
   * @param {string|number[]|Uint8Array} input - The input string or UTF-8 byte array to match against.
   * @returns {number[]} An array of indices representing the patterns that successfully matched the input.
   */
  match(input) {
    if (!this.prog) this.compile()

    const machineInput = Utils.isByteArray(input)
      ? MachineInput.fromUTF8(input)
      : MachineInput.fromUTF16(input)

    let internalAnchor = RE2Flags.UNANCHORED
    if (this.anchor === RE2Set.ANCHOR_START) {
      internalAnchor = RE2Flags.ANCHOR_START
    } else if (this.anchor === RE2Set.ANCHOR_BOTH) {
      internalAnchor = RE2Flags.ANCHOR_BOTH
    }

    // Fast path: Try the blistering fast DFA
    const dfaResult = this.dfa.matchSet(machineInput, 0, internalAnchor)
    if (dfaResult !== null) return dfaResult

    // Safe Fallback: Handle boundaries (\b) or massive state explosions via NFA
    const machine = Machine.fromRE2(this.dummyRe2)
    machine.init(0)
    return machine.matchSet(machineInput, 0, internalAnchor)
  }
}

export { RE2Set }
