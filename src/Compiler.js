import { Codepoint } from './Codepoint.js'
import { RE2Flags } from './RE2Flags.js'
import { Unicode } from './Unicode.js'
import { Utils } from './Utils.js'
import { Regexp } from './Regexp.js'
import { Inst } from './Inst.js'
import { Prog, PatchList } from './Prog.js'
import { RE2JSCompileException } from './exceptions.js'
import { Parser } from './Parser.js'
import { RegexpWalker } from './RegexpWalker.js'

const ANY_RUNE_NOT_NL = new Int32Array([
  0,
  Codepoint.CODES['\n'] - 1,
  Codepoint.CODES['\n'] + 1,
  Unicode.MAX_RUNE
])
const ANY_RUNE = new Int32Array([0, Unicode.MAX_RUNE])

/**
 * A fragment of a compiled regular expression program.
 *
 * @see http://swtch.com/~rsc/regexp/regexp1.html
 * @class
 */
class Frag {
  constructor(i = 0, out = new PatchList(), nullable = false) {
    this.i = i // an instruction address (pc).
    this.out = out // a patch list; see explanation in Prog.js
    this.nullable = nullable // whether the fragment can match the empty string
  }
}
/**
 * Compiler from {@code Regexp} (RE2 abstract syntax) to {@code RE2} (compiled regular expression).
 *
 * The only entry point is {@link #compileRegexp}.
 */
class Compiler {
  // The instructions of a program that do not come from the regexp: the FAIL instruction at
  // pc 0 and the final MATCH.
  static FIXED_INSTS = 2

  static compileRegexp(re) {
    const c = new Compiler()
    const f = c.compile(re)
    c.prog.patch(f.out, c.newInst(Inst.MATCH).i)
    c.prog.start = f.i
    c.prog.markLookbehindInsts()
    return c.prog
  }

  static compileSet(regexps) {
    const c = new Compiler()

    if (regexps.length === 0) {
      c.prog.start = c.newInst(Inst.FAIL).i
      c.prog.markLookbehindInsts()
      return c.prog
    }

    let starts = []
    for (let i = 0; i < regexps.length; i++) {
      // Each pattern numbers its lookbehinds from 1; in the shared program they follow the
      // previous patterns' ones, so that no two lookbehinds share a slot of the lookbehind table.
      c.lbOffset = c.prog.numLb
      const f = c.compile(regexps[i])
      const m = c.newInst(Inst.MATCH)
      c.prog.getInst(m.i).arg = i // Store the regex index
      c.prog.patch(f.out, m.i)
      starts.push(f.i)
    }

    // Link starts together via ALT
    let start = starts[0]
    for (let i = 1; i < starts.length; i++) {
      const f = c.newInst(Inst.ALT)
      const inst = c.prog.getInst(f.i)
      inst.out = start
      inst.arg = starts[i]
      start = f.i
    }
    c.prog.start = start
    c.prog.markLookbehindInsts()
    return c.prog
  }

  constructor() {
    this.prog = new Prog()
    // The instruction budget of the program (RE2: Compiler::max_ninst_, checked in AllocInst).
    // The parser already rejects a regexp that it estimates above MAX_SIZE, but that is an
    // estimate made on the way, and it does not measure at all while it judges the regexp small.
    // Here the instructions are counted as they are emitted, so the limit holds whatever the
    // parser concluded, and for the combined program of a set.
    //
    // MAX_SIZE is for the instructions of the regexp, which is what the parser estimates (and
    // never by less than the compiler emits). The two instructions that every program has
    // besides come on top, so that a regexp at the parser's limit still compiles.
    this.maxInst = Parser.MAX_SIZE + Compiler.FIXED_INSTS
    this.newInst(Inst.FAIL)
    // Added to the lookbehind numbers of the regexp being compiled (see compileSet)
    this.lbOffset = 0
    // One shared rune array per literal rune, so repeated literals do not allocate one per
    // instruction (RE2 keeps a similar rune_cache_; Go slices the literal's rune array).
    this.runeCache = new Map()
    this.walker = {
      leaf: (re) => this.leaf(re),
      enter: (re) => this.enter(re),
      child: (re, state, result) => this.child(re, state, result),
      leave: (re, state) => this.leave(re, state)
    }
  }

  newInst(op) {
    if (this.prog.numInst() >= this.maxInst) {
      throw new RE2JSCompileException(
        `${Parser.ERR_LARGE}: the program needs more than ${this.maxInst - Compiler.FIXED_INSTS} instructions`
      )
    }
    this.prog.addInst(op)
    return new Frag(this.prog.numInst() - 1, new PatchList(), true)
  }

  // Returns a no-op fragment.  Sometimes unavoidable.
  nop() {
    const f = this.newInst(Inst.NOP)
    f.out = new PatchList(f.i << 1, f.i << 1)
    return f
  }

  fail() {
    return new Frag()
  }

  // Given fragment a, returns (a) capturing as \n.
  // Given a fragment a, returns a fragment with capturing parens around a.
  cap(arg) {
    const f = this.newInst(Inst.CAPTURE)
    f.out = new PatchList(f.i << 1, f.i << 1)
    this.prog.getInst(f.i).arg = arg
    if (this.prog.numCap < arg + 1) {
      this.prog.numCap = arg + 1
    }
    return f
  }

  // Given fragments a and b, returns ab; a|b
  cat(f1, f2) {
    // concat of failure is failure. The other fragment becomes unreachable; its dangling links
    // (a patch list, kept in the out and arg fields of its instructions) are pointed at the FAIL
    // instruction, as code that scans every instruction (OnePass.compile) would otherwise follow
    // them out of the program. (Go never drops such a fragment: its empty class is a RUNE.)
    if (f1.i === 0 || f2.i === 0) {
      this.prog.patch(f1.out, 0)
      this.prog.patch(f2.out, 0)
      return this.fail()
    }
    // oxlint-disable-next-line no-warning-comments
    // TODO(rsc): elide nop
    this.prog.patch(f1.out, f2.i)
    return new Frag(f1.i, f2.out, f1.nullable && f2.nullable)
  }

  // Given fragments for a and b, returns fragment for a|b.
  alt(f1, f2) {
    // alt of failure is other
    if (f1.i === 0) {
      return f2
    }
    if (f2.i === 0) {
      return f1
    }
    const f = this.newInst(Inst.ALT)
    const i = this.prog.getInst(f.i)
    i.out = f1.i
    i.arg = f2.i
    f.out = this.prog.append(f1.out, f2.out)
    f.nullable = f1.nullable || f2.nullable
    return f
  }

  // loop returns the fragment for the main loop of a plus or star.
  // For plus, it can be used directly. with f1.i as the entry.
  // For star, it can be used directly when f1 can't match an empty string.
  // (When f1 can match an empty string, f1* must be implemented as (f1+)?
  // to get the priority match order correct.)
  loop(f1, nongreedy) {
    const f = this.newInst(Inst.ALT)
    const i = this.prog.getInst(f.i)
    if (nongreedy) {
      i.arg = f1.i
      f.out = new PatchList(f.i << 1, f.i << 1)
    } else {
      i.out = f1.i
      f.out = new PatchList((f.i << 1) | 1, (f.i << 1) | 1)
    }
    this.prog.patch(f1.out, f.i)
    return f
  }

  // Given a fragment for a, returns a fragment for a? or a?? (if nongreedy)
  quest(f1, nongreedy) {
    // A failing a (one that cannot match, kept by Simplify inside a capture group) can only be
    // skipped: a? is the empty string (RE2: Compiler::Quest). An ALT into it would make the
    // failure reachable.
    if (f1.i === 0) {
      return this.nop()
    }
    const f = this.newInst(Inst.ALT)
    const i = this.prog.getInst(f.i)
    if (nongreedy) {
      i.arg = f1.i
      f.out = new PatchList(f.i << 1, f.i << 1)
    } else {
      i.out = f1.i
      f.out = new PatchList((f.i << 1) | 1, (f.i << 1) | 1)
    }
    f.out = this.prog.append(f.out, f1.out)
    return f
  }

  // Given a fragment a, returns a fragment for a* or a*? (if nongreedy)
  star(f1, nongreedy) {
    // As for quest: a failing a can only repeat zero times
    if (f1.i === 0) {
      return this.nop()
    }
    if (f1.nullable) {
      return this.quest(this.plus(f1, nongreedy), nongreedy)
    }
    return this.loop(f1, nongreedy)
  }

  // Given a fragment for a, returns a fragment for a+ or a+? (if nongreedy)
  plus(f1, nongreedy) {
    // a+ needs one a: a failing a fails
    if (f1.i === 0) {
      return this.fail()
    }
    return new Frag(f1.i, this.loop(f1, nongreedy).out, f1.nullable)
  }

  // op is a bitmask of EMPTY_* flags.
  empty(op) {
    const f = this.newInst(Inst.EMPTY_WIDTH)
    this.prog.getInst(f.i).arg = op
    f.out = new PatchList(f.i << 1, f.i << 1)
    return f
  }

  // flags : parser flags
  rune(runes, flags) {
    const f = this.newInst(Inst.RUNE)
    f.nullable = false
    const i = this.prog.getInst(f.i)
    i.runes = runes
    flags &= RE2Flags.FOLD_CASE
    if (runes.length !== 1 || Unicode.simpleFold(runes[0]) === runes[0]) {
      flags &= ~RE2Flags.FOLD_CASE
    }
    i.arg = flags
    f.out = new PatchList(f.i << 1, f.i << 1)
    if (
      ((flags & RE2Flags.FOLD_CASE) === 0 && runes.length === 1) ||
      (runes.length === 2 && runes[0] === runes[1])
    ) {
      i.op = Inst.RUNE1
    } else if (runes.length === 2 && runes[0] === 0 && runes[1] === Unicode.MAX_RUNE) {
      i.op = Inst.RUNE_ANY
    } else if (
      runes.length === 4 &&
      runes[0] === 0 &&
      runes[1] === Codepoint.CODES['\n'] - 1 &&
      runes[2] === Codepoint.CODES['\n'] + 1 &&
      runes[3] === Unicode.MAX_RUNE
    ) {
      i.op = Inst.RUNE_ANY_NOT_NL
    }
    return f
  }

  lookBehind(a, parsedLb) {
    // The number keeps its sign (negative for a negative lookbehind)
    const lb = Math.sign(parsedLb) * (Math.abs(parsedLb) + this.lbOffset)
    const id = this.newInst(Inst.LB_WRITE)
    this.prog.getInst(id.i).arg = lb

    // Create the prefix wildcard `.*` for the lookbehind automaton
    const any = this.rune(ANY_RUNE, 0)
    const dotStar = this.star(any, true) // nongreedy = true
    const lbAutomaton = this.cat(dotStar, a)

    this.prog.patch(lbAutomaton.out, id.i)

    const checkId = this.newInst(Inst.LB_CHECK)
    this.prog.getInst(checkId.i).arg = lb

    // Save the starting point of this lookbehind automaton
    this.prog.lbStarts.push(lbAutomaton.i)
    if (Math.abs(lb) > this.prog.numLb) {
      this.prog.numLb = Math.abs(lb)
    }

    checkId.out = new PatchList(checkId.i << 1, checkId.i << 1)
    return checkId
  }

  // compile returns the fragment for re. The tree is walked bottom-up without recursion (see
  // RegexpWalker); enter/child/leave are the handler. Instructions are allocated in the same
  // order as a recursive compile would allocate them: a capture's opening instruction before its
  // body, and an alternation's ALT after each branch.
  compile(re) {
    return RegexpWalker.walk(re, this.walker)
  }

  // leaf returns the fragment for a node without subexpressions.
  leaf(re) {
    switch (re.op) {
      case Regexp.Op.NO_MATCH:
        return this.fail()
      case Regexp.Op.EMPTY_MATCH:
        return this.nop()
      case Regexp.Op.LITERAL: {
        if (re.runes.length === 0) {
          return this.nop()
        }
        let f = null
        for (let r of re.runes) {
          let singleRune = this.runeCache.get(r)
          if (singleRune === void 0) {
            singleRune = new Int32Array([r])
            this.runeCache.set(r, singleRune)
          }
          const f1 = this.rune(singleRune, re.flags)
          f = f === null ? f1 : this.cat(f, f1)
        }
        return f
      }
      case Regexp.Op.CHAR_CLASS:
        return this.rune(re.runes, re.flags)
      case Regexp.Op.ANY_CHAR_NOT_NL:
        return this.rune(ANY_RUNE_NOT_NL, 0)
      case Regexp.Op.ANY_CHAR:
        return this.rune(ANY_RUNE, 0)
      case Regexp.Op.BEGIN_LINE:
        return this.empty(Utils.EMPTY_BEGIN_LINE)
      case Regexp.Op.END_LINE:
        return this.empty(Utils.EMPTY_END_LINE)
      case Regexp.Op.BEGIN_TEXT:
        return this.empty(Utils.EMPTY_BEGIN_TEXT)
      case Regexp.Op.END_TEXT:
        return this.empty(Utils.EMPTY_END_TEXT)
      case Regexp.Op.WORD_BOUNDARY:
        return this.empty(Utils.EMPTY_WORD_BOUNDARY)
      case Regexp.Op.NO_WORD_BOUNDARY:
        return this.empty(Utils.EMPTY_NO_WORD_BOUNDARY)
      case Regexp.Op.CONCAT:
      case Regexp.Op.ALTERNATE:
        return this.nop()
      default:
        throw new RE2JSCompileException('regexp: unhandled case in compile')
    }
  }

  // enter returns the walk state for a node with subexpressions. Every state has a result
  // of its own, undefined: this walk never ends one early (see RegexpWalker).
  enter(re) {
    switch (re.op) {
      case Regexp.Op.PLB:
      case Regexp.Op.NLB:
      case Regexp.Op.STAR:
      case Regexp.Op.PLUS:
      case Regexp.Op.QUEST:
        return { result: void 0, sub: null }
      case Regexp.Op.CAPTURE:
        return { result: void 0, bra: this.cap(re.cap << 1), sub: null }
      case Regexp.Op.CONCAT:
      case Regexp.Op.ALTERNATE:
        return { result: void 0, f: null }
      default:
        throw new RE2JSCompileException('regexp: unhandled case in compile')
    }
  }

  child(re, state, f1) {
    if (re.op === Regexp.Op.CONCAT) {
      state.f = state.f === null ? f1 : this.cat(state.f, f1)
    } else if (re.op === Regexp.Op.ALTERNATE) {
      state.f = state.f === null ? f1 : this.alt(state.f, f1)
    } else {
      state.sub = f1
    }
  }

  leave(re, state) {
    switch (re.op) {
      case Regexp.Op.PLB:
      case Regexp.Op.NLB:
        return this.lookBehind(state.sub, re.lb)
      case Regexp.Op.CAPTURE: {
        const ket = this.cap((re.cap << 1) | 1)
        return this.cat(this.cat(state.bra, state.sub), ket)
      }
      case Regexp.Op.STAR:
        return this.star(state.sub, (re.flags & RE2Flags.NON_GREEDY) !== 0)
      case Regexp.Op.PLUS:
        return this.plus(state.sub, (re.flags & RE2Flags.NON_GREEDY) !== 0)
      case Regexp.Op.QUEST:
        return this.quest(state.sub, (re.flags & RE2Flags.NON_GREEDY) !== 0)
      case Regexp.Op.CONCAT:
      case Regexp.Op.ALTERNATE:
        return state.f
      default:
        throw new RE2JSCompileException('regexp: unhandled case in compile')
    }
  }
}

export { Compiler }
