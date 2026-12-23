import { RE2Flags } from './RE2Flags.js'
import { MatcherInput, MatcherInputBase } from './MatcherInput.js'
import { Machine, LookbehindState } from './Machine.js'
import { MachineInput } from './MachineInput.js'
import { DFA } from './DFA.js'
import { Backtracker } from './Backtracker.js'
import { OnePass } from './OnePass.js'
import { PrefilterTree, Prefilter, PrefilterState } from './Prefilter.js'
import { Compiler } from './Compiler.js'
import { Simplify } from './Simplify.js'
import { Parser } from './Parser.js'
import { Utils } from './Utils.js'

/**
 * An RE2 class instance is a compiled representation of an RE2 regular expression, independent of
 * the public Java-like Pattern/Matcher API.
 *
 * This class also contains various implementation helpers for RE2 regular expressions.
 *
 * Use the {@link #quoteMeta(String)} utility function to quote all regular expression
 * metacharacters in an arbitrary string.
 *
 */
class RE2 {
  // This is visible for testing.
  static initTest(expr) {
    const re2 = RE2.compile(expr)
    const res = new RE2(re2.expr, re2.prog, re2.numSubexp, re2.longest)
    res.cond = re2.cond
    res.prefix = re2.prefix
    res.prefixUTF8 = re2.prefixUTF8
    res.prefixComplete = re2.prefixComplete
    res.prefixRune = re2.prefixRune
    res.prefilter = re2.prefilter
    res.namedGroups = re2.namedGroups
    return res
  }

  /**
   * Parses a regular expression and returns, if successful, an {@code RE2} instance that can be
   * used to match against text.
   *
   * When matching against text, the regexp returns a match that begins as early as possible in the
   * input (leftmost), and among those it chooses the one that a backtracking search would have
   * found first. This so-called leftmost-first matching is the same semantics that Perl, Python,
   * and other implementations use, although this package implements it without the expense of
   * backtracking. For POSIX leftmost-longest matching, see {@link #compilePOSIX}.
   */
  static compile(expr) {
    return RE2.compileImpl(expr, RE2Flags.PERL, false)
  }

  /**
   * {@code compilePOSIX} is like {@link #compile} but restricts the regular expression to POSIX ERE
   * (egrep) syntax and changes the match semantics to leftmost-longest.
   *
   * That is, when matching against text, the regexp returns a match that begins as early as
   * possible in the input (leftmost), and among those it chooses a match that is as long as
   * possible. This so-called leftmost-longest matching is the same semantics that early regular
   * expression implementations used and that POSIX specifies.
   *
   * However, there can be multiple leftmost-longest matches, with different submatch choices, and
   * here this package diverges from POSIX. Among the possible leftmost-longest matches, this
   * package chooses the one that a backtracking search would have found first, while POSIX
   * specifies that the match be chosen to maximize the length of the first subexpression, then the
   * second, and so on from left to right. The POSIX rule is computationally prohibitive and not
   * even well-defined. See http://swtch.com/~rsc/regexp/regexp2.html#posix
   */
  static compilePOSIX(expr) {
    return RE2.compileImpl(expr, RE2Flags.POSIX, true)
  }

  // Exposed to ExecTests.
  static compileImpl(expr, mode, longest) {
    let re = Parser.parse(expr, mode)
    const maxCap = re.maxCap()
    // Before simplifying, which can drop a named group (e.g. (?P<n>x){0}) but not its number
    const namedGroups = re.namedGroups
    // The prefilter is built from the regexp as it is written. Simplifying writes a counted
    // repetition out as copies (a{1000} becomes a thousand of a), which require what one copy
    // requires: built from that, the prefilter of a 10 KB pattern took 1.4 million visits and
    // 800 MB on the way. RE2 builds from the simplified regexp and gives up after 100,000
    // visits; this way the work is bounded by the length of the pattern instead.
    const prefilter = PrefilterTree.build(re)
    re = Simplify.simplify(re)

    const prog = Compiler.compileRegexp(re)
    const re2 = new RE2(expr, prog, maxCap, longest)

    re2.prefilter = prefilter.type === Prefilter.Type.NONE ? null : prefilter

    const [prefixCompl, prefixStr] = prog.prefix()
    re2.prefixComplete = prefixCompl
    re2.prefix = prefixStr
    re2.prefixUTF8 = Utils.stringToUtf8ByteArray(re2.prefix)

    if (re2.prefix.length > 0) {
      re2.prefixRune = re2.prefix.codePointAt(0)
    }
    re2.namedGroups = namedGroups
    return re2
  }

  /**
   * Returns true iff textual regular expression {@code pattern} matches string {@code s}.
   *
   * More complicated queries need to use {@link #compile} and the full {@code RE2} interface.
   */
  // This is visible for testing.
  static match(pattern, s) {
    return RE2.compile(pattern).match(s)
  }

  constructor(expr, prog, numSubexp = 0, longest = 0) {
    this.expr = expr // as passed to Compile
    this.prog = prog // compiled program
    this.numSubexp = numSubexp
    this.longest = longest
    this.cond = prog.startCond() // EMPTY_* bitmask: empty-width conditions
    this.prefix = null // required UTF-16 prefix in unanchored matches
    this.prefixUTF8 = null // required UTF-8 prefix in unanchored matches
    this.prefixComplete = false // true if prefix is the entire regexp
    this.prefixRune = 0 // first rune in prefix
    /** @type {Record<string, number>} */
    this.namedGroups = Object.create(null) // group name -> group number
    this.machinePool = [] // Cache of machines for running regexp
    this.lazyDFA = null // see dfa
    this.onepass = OnePass.compile(this.prog) // compile OnePass
    this.prefilter = null
  }

  // The lazy DFA, built on first use (RE2: Prog::GetDFA). It only answers whether the regexp
  // matches, so a regexp used only for submatches never needs one.
  get dfa() {
    if (this.lazyDFA === null) {
      this.lazyDFA = new DFA(this.prog)
    }
    return this.lazyDFA
  }

  matchPrefixComplete(input, pos, anchor, ncap) {
    // If strictly anchored, execution must start at 0
    if ((anchor === RE2Flags.ANCHOR_START || anchor === RE2Flags.ANCHOR_BOTH) && pos !== 0) {
      return null
    }

    let matchStart = -1
    let matchEnd = -1
    const pLen = input.prefixLength(this)

    if (anchor === RE2Flags.UNANCHORED) {
      const idx = input.index(this, pos)
      if (idx < 0) return null
      matchStart = pos + idx
      matchEnd = matchStart + pLen
    } else if (anchor === RE2Flags.ANCHOR_BOTH) {
      if (input.endPos() !== pLen) return null
      const idx = input.index(this, 0)
      if (idx !== 0) return null
      matchStart = 0
      matchEnd = pLen
    } else if (anchor === RE2Flags.ANCHOR_START) {
      const idx = input.index(this, 0)
      if (idx !== 0) return null
      matchStart = 0
      matchEnd = pLen
    } else if (anchor === RE2Flags.ANCHOR_POS) {
      if (input.index(this, pos) !== 0) return null
      matchStart = pos
      matchEnd = pos + pLen
    }

    if (matchStart < 0) return null

    // If captures are requested (e.g. findSubmatch instead of test), populate bounds
    if (ncap > 0) {
      const matchcap = new Int32Array(ncap).fill(-1)
      matchcap[0] = matchStart
      matchcap[1] = matchEnd
      return Array.from(matchcap)
    }
    return [] // Matched successfully, but no capture data requested
  }

  // Returns a fresh LookbehindState for repeated searches over one input, or null when the
  // regexp has no lookbehinds and needs no such state. See LookbehindState in Machine.js.
  createLookbehindState() {
    return this.prog.numLb > 0 ? new LookbehindState(this.prog) : null
  }

  // Returns a fresh PrefilterState for repeated searches over one input, or null when the
  // regexp has no prefilter. See PrefilterState in Prefilter.js.
  createPrefilterState() {
    return this.prefilter !== null ? new PrefilterState(this.prefilter.slots) : null
  }

  // |lbState| (optional) carries the lookbehind automata between successive calls over the same
  // input; only the NFA engine uses it, and it is the only engine that runs regexps with lookbehinds.
  // |pfState| (optional) carries what the prefilter has found in the same input.
  executeEngine(input, pos, anchor, ncap, lbState = null, pfState = null) {
    // LITERAL FAST PATH
    // If the entire regex is just a literal string (and no nested capture boundaries are requested),
    // bypass all state machines and execute via V8's blistering fast native indexOf
    if (this.prefixComplete && (ncap === 0 || this.numSubexp === 0)) {
      return this.matchPrefixComplete(input, pos, anchor, ncap)
    }

    // PREFILTER FAST PATH
    // If the unanchored query requires specific literal strings (e.g. "a.*b"),
    // verify those strings exist using high-speed JS string searches before waking up the state engines.
    //
    // The prefilter looks through the rest of the input. A search that is one of many over
    // the same input brings |pfState|, in which the prefilter keeps what it found, so that
    // all of them together go through the input once (see PrefilterState). Without it only a
    // search that begins at the start of the input asks: asked afresh after every match, the
    // prefilter made a loop over all matches take the square of the input. Not asking is
    // always right, as the prefilter only saves the engines work.
    if (
      this.prefilter !== null &&
      anchor === RE2Flags.UNANCHORED &&
      (pos === 0 || pfState !== null)
    ) {
      if (!this.prefilter.eval(input, pos, pfState)) {
        return null
      }
    }

    // FAST PATH: OnePass DFA engine.
    // If compiled successfully, it perfectly supports capture groups
    // and is blisteringly fast since it skips thread queues completely.
    if (this.onepass !== null) {
      return OnePass.execute(this, input, pos, anchor, ncap)
    }

    // If the user wants capturing groups (ncap > 0), the DFA mathematically CANNOT do it.
    // We must use the NFA.
    if (ncap > 0) {
      // Backtracker bit-state execution bounds check
      if (this.prog.numLb === 0 && input.endPos() <= Backtracker.maxBitStateLen(this.prog)) {
        return Backtracker.execute(this, input, pos, anchor, ncap)
      }
      // NFA execution
      return this.doExecuteNFA(input, pos, anchor, ncap, lbState)
    }

    // The DFA will safely return null (bailout) if it encounters a lookbehind
    if (this.prog.numLb === 0) {
      const dfaResult = this.dfa.match(input, pos, anchor)
      if (dfaResult !== null) {
        // DFA succeeded (returned true or false)
        return dfaResult ? [] : null // Return empty array to signify "matched but no captures"
      }

      // Backtracker bit-state execution bounds check
      if (input.endPos() <= Backtracker.maxBitStateLen(this.prog)) {
        return Backtracker.execute(this, input, pos, anchor, ncap)
      }
    }

    // Fallback to NFA
    return this.doExecuteNFA(input, pos, anchor, ncap, lbState)
  }

  /**
   * Returns the number of parenthesized subexpressions in this regular expression.
   */
  numberOfCapturingGroups() {
    return this.numSubexp
  }

  /**
   * Returns the number of instructions in this compiled regular expression program.
   */
  numberOfInstructions() {
    return this.prog.numInst()
  }

  // get() returns a machine to use for matching |this|.  It uses |this|'s
  // machine cache if possible, to avoid unnecessary allocation.
  get() {
    return this.machinePool.length > 0 ? this.machinePool.pop() : null
  }

  // Clears the memory associated with this machine.
  reset() {
    this.machinePool.length = 0
  }

  // put() returns a machine to |this|'s machine cache.  There is no attempt to
  // limit the size of the cache, so it will grow to the maximum number of
  // simultaneous matches run using |this|.  (The cache empties when |this|
  // gets garbage collected or reset is called.)
  put(m) {
    this.machinePool.push(m)
  }

  toString() {
    return this.expr
  }

  // doExecuteNFA() finds the leftmost match in the input and returns
  // the position of its subexpressions.
  // Derived from exec.go.
  doExecuteNFA(input, pos, anchor, ncap, lbState = null) {
    let m = this.get()
    // The Treiber stack cannot reuse nodes, unless the node to be reused has only ever been at
    // the bottom of the stack (i.e., next == null).
    if (!m) {
      m = Machine.fromRE2(this)
    }

    m.init(ncap)
    const cap = m.match(input, pos, anchor, lbState) ? m.submatches() : null

    this.put(m)
    return cap
  }

  match(s) {
    return this.executeEngine(MachineInput.fromUTF16(s), 0, RE2Flags.UNANCHORED, 0) !== null
  }

  /**
   * Matches the regular expression against input starting at position start and ending at position
   * end, with the given anchoring. Records the submatch boundaries in group, which is [start, end)
   * pairs of byte offsets. The number of boundaries needed is inferred from the size of the group
   * array. It is most efficient not to ask for submatch boundaries.
   *
   * @param input the input byte array
   * @param start the beginning position in the input
   * @param end the end position in the input
   * @param anchor the anchoring flag (UNANCHORED, ANCHOR_START, ANCHOR_BOTH)
   * @param group the array to fill with submatch positions
   * @param ngroup the number of array pairs to fill in
   * @param lbState optional state carried between successive matches over the same input (see
   *   createLookbehindState); omit it to evaluate lookbehinds from the beginning of the input
   * @returns true if a match was found
   */
  matchWithGroup(input, start, end, anchor, ngroup, lbState = null) {
    if (!(input instanceof MatcherInputBase)) {
      if (Utils.isByteArray(input)) {
        input = MatcherInput.utf8(input)
      } else {
        input = MatcherInput.utf16(input)
      }
    }

    return this.matchMachineInput(input, start, end, anchor, ngroup, lbState)
  }

  // Returns the positions of the first |ngroup| groups of the match at [start, end) of |input|,
  // or null if there is no match there. The match is one that a search with |anchor| has
  // already found; |contextEnd| is where the text that was searched ends.
  //
  // Only that match is gone over: the search begins at |start| and nowhere else, and the input
  // stops at |end|, while \b, $ and (?m)$ at |end| still see the character that follows. RE2
  // does the same once its DFA has located a match (re2.cc: "subtext1 = match", anchored). Go
  // searches once with every capture slot, and re2j searches again from |start| without an
  // anchor: every position of the match then starts a thread of its own, each with a full set
  // of capture slots, and a regexp of n groups over a match of n characters costs n cubed.
  //
  // It finds the same submatches. Of all the ways to match that begin at |start|, the search
  // took the one that leftmost-first (or leftmost-longest) matching prefers, and that one
  // ends at |end|: cutting the input off there removes none that come before it. A thread
  // that begins later never comes before one that begins at |start|. A search that had to
  // match to the end of the text (ANCHOR_BOTH) began at position 0 and is simply done again.
  submatches(input, start, end, contextEnd, anchor, ngroup, lbState = null) {
    const machineInput = input.isUTF16Encoding()
      ? MachineInput.fromUTF16(input.asCharSequence(), 0, end, contextEnd)
      : MachineInput.fromUTF8(input.asBytes(), 0, end, contextEnd)
    const at = anchor === RE2Flags.ANCHOR_BOTH ? anchor : RE2Flags.ANCHOR_POS
    return this.executeEngine(machineInput, start, at, 2 * ngroup, lbState)
  }

  matchMachineInput(input, start, end, anchor, ngroup, lbState = null, pfState = null) {
    if (start > end) {
      return [false, null]
    }
    const machineInput = input.isUTF16Encoding()
      ? MachineInput.fromUTF16(input.asCharSequence(), 0, end)
      : MachineInput.fromUTF8(input.asBytes(), 0, end)

    const groupMatch = this.executeEngine(machineInput, start, anchor, 2 * ngroup, lbState, pfState)

    if (groupMatch === null) {
      return [false, null]
    }
    return [true, groupMatch]
  }

  /**
   * Returns true iff this regexp matches the UTF-8 byte array {@code b}.
   */
  // This is visible for testing.
  matchUTF8(b) {
    return this.executeEngine(MachineInput.fromUTF8(b), 0, RE2Flags.UNANCHORED, 0) !== null
  }

  /**
   * Returns a copy of {@code src} in which all matches for this regexp have been replaced by
   * {@code repl}. No support is provided for expressions (e.g. {@code \1} or {@code $1}) in the
   * replacement string.
   */
  // This is visible for testing.
  replaceAll(src, repl) {
    return this.replaceAllFunc(src, () => repl, 2 * src.length + 1)
  }

  /**
   * Returns a copy of {@code src} in which only the first match for this regexp has been replaced
   * by {@code repl}. No support is provided for expressions (e.g. {@code \1} or {@code $1}) in the
   * replacement string.
   */
  // This is visible for testing.
  replaceFirst(src, repl) {
    return this.replaceAllFunc(src, () => repl, 1)
  }

  /**
   * Returns a copy of {@code src} in which at most {@code maxReplaces} matches for this regexp have
   * been replaced by the return value of of function {@code repl} (whose first argument is the
   * matched string). No support is provided for expressions (e.g. {@code \1} or {@code $1}) in the
   * replacement string.
   */
  // This is visible for testing.
  replaceAllFunc(src, replFunc, maxReplaces) {
    let lastMatchEnd = 0
    let searchPos = 0
    let out = ''

    const input = MachineInput.fromUTF16(src)
    const lbState = this.createLookbehindState()
    const pfState = this.createPrefilterState()
    let numReplaces = 0
    while (searchPos <= src.length) {
      const a = this.executeEngine(input, searchPos, RE2Flags.UNANCHORED, 2, lbState, pfState)
      if (a === null || a.length === 0) {
        break
      }
      out += src.substring(lastMatchEnd, a[0])

      if (a[1] > lastMatchEnd || a[0] === 0) {
        out += replFunc(src.substring(a[0], a[1]))
        numReplaces++
      }

      lastMatchEnd = a[1]
      const width = input.step(searchPos) & 7
      if (searchPos + width > a[1]) {
        searchPos += width
      } else if (searchPos + 1 > a[1]) {
        searchPos++
      } else {
        searchPos = a[1]
      }
      if (numReplaces >= maxReplaces) {
        break
      }
    }

    out += src.substring(lastMatchEnd)
    return out
  }

  // The number of capture values in the program may correspond
  // to fewer capturing expressions than are in the regexp.
  // For example, "(a){0}" turns into an empty program, so the
  // maximum capture in the program is 0 but we need to return
  // an expression for \1.  Pad returns a with -1s appended as needed;
  // the result may alias a.
  pad(a) {
    if (a === null) {
      return null
    }

    let n = (1 + this.numSubexp) * 2

    if (a.length < n) {
      let a2 = new Array(n).fill(-1)
      for (let i = 0; i < a.length; i++) {
        a2[i] = a[i]
      }
      a = a2
    }
    return a
  }

  // Find matches in input.
  allMatches(input, n, deliverFun = (v) => v) {
    let result = []
    const end = input.endPos()
    if (n < 0) {
      n = end + 1
    }

    let pos = 0
    let i = 0
    let prevMatchEnd = -1
    const lbState = this.createLookbehindState()
    const pfState = this.createPrefilterState()
    while (i < n && pos <= end) {
      const matches = this.executeEngine(
        input,
        pos,
        RE2Flags.UNANCHORED,
        this.prog.numCap,
        lbState,
        pfState
      )
      if (matches === null || matches.length === 0) {
        break
      }

      let accept = true
      if (matches[1] === pos) {
        if (matches[0] === prevMatchEnd) {
          accept = false
        }
        const r = input.step(pos)
        if (r < 0) {
          pos = end + 1
        } else {
          pos += r & 7
        }
      } else {
        pos = matches[1]
      }
      prevMatchEnd = matches[1]

      if (accept) {
        result.push(deliverFun(this.pad(matches)))
        i++
      }
    }
    return result
  }

  // Legacy Go-style interface; preserved (package-private) for better
  // test coverage.
  //
  // There are 16 methods of RE2 that match a regular expression and
  // identify the matched text.  Their names are matched by this regular
  // expression:
  //
  //    find(All)?(UTF8)?(Submatch)?(Index)?
  //
  // If 'All' is present, the routine matches successive non-overlapping
  // matches of the entire expression.  Empty matches abutting a
  // preceding match are ignored.  The return value is an array
  // containing the successive return values of the corresponding
  // non-All routine.  These routines take an extra integer argument, n;
  // if n >= 0, the function returns at most n matches/submatches.
  //
  // If 'UTF8' is present, the argument is a UTF-8 encoded byte[] array;
  // otherwise it is a UTF-16 encoded js string; return values
  // are adjusted as appropriate.
  //
  // If 'Submatch' is present, the return value is an list identifying
  // the successive submatches of the expression.  Submatches are
  // matches of parenthesized subexpressions within the regular
  // expression, numbered from left to right in order of opening
  // parenthesis.  Submatch 0 is the match of the entire expression,
  // submatch 1 the match of the first parenthesized subexpression, and
  // so on.
  //
  // If 'Index' is present, matches and submatches are identified by
  // byte index pairs within the input string: result[2*n:2*n+1]
  // identifies the indexes of the nth submatch.  The pair for n==0
  // identifies the match of the entire expression.  If 'Index' is not
  // present, the match is identified by the text of the match/submatch.
  // If an index is negative, it means that subexpression did not match
  // any string in the input.

  /**
   * Returns an array holding the text of the leftmost match in {@code b} of this regular
   * expression.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findUTF8(b) {
    const a = this.executeEngine(MachineInput.fromUTF8(b), 0, RE2Flags.UNANCHORED, 2)
    if (a === null) {
      return null
    }
    return b.slice(a[0], a[1])
  }

  /**
   * Returns a two-element array of integers defining the location of the leftmost match in
   * {@code b} of this regular expression. The match itself is at {@code b[loc[0]...loc[1]]}.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findUTF8Index(b) {
    const a = this.executeEngine(MachineInput.fromUTF8(b), 0, RE2Flags.UNANCHORED, 2)
    if (a === null) {
      return null
    }
    return a.slice(0, 2)
  }

  /**
   * Returns a string holding the text of the leftmost match in {@code s} of this regular
   * expression.
   *
   * If there is no match, the return value is an empty string, but it will also be empty if the
   * regular expression successfully matches an empty string. Use {@link #findIndex} or
   * {@link #findSubmatch} if it is necessary to distinguish these cases.
   */
  // This is visible for testing.
  find(s) {
    const a = this.executeEngine(MachineInput.fromUTF16(s), 0, RE2Flags.UNANCHORED, 2)
    if (a === null) {
      return ''
    }
    return s.substring(a[0], a[1])
  }

  /**
   * Returns a two-element array of integers defining the location of the leftmost match in
   * {@code s} of this regular expression. The match itself is at
   * {@code s.substring(loc[0], loc[1])}.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findIndex(s) {
    return this.executeEngine(MachineInput.fromUTF16(s), 0, RE2Flags.UNANCHORED, 2)
  }

  /**
   * Returns an array of arrays the text of the leftmost match of the regular expression in
   * {@code b} and the matches, if any, of its subexpressions, as defined by the <a
   * href='#submatch'>Submatch</a> description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findUTF8Submatch(b) {
    const a = this.executeEngine(MachineInput.fromUTF8(b), 0, RE2Flags.UNANCHORED, this.prog.numCap)
    if (a === null) {
      return null
    }

    const ret = new Array(1 + this.numSubexp).fill(null)
    for (let i = 0; i < ret.length; i++) {
      if (2 * i < a.length && a[2 * i] >= 0) {
        ret[i] = b.slice(a[2 * i], a[2 * i + 1])
      }
    }
    return ret
  }

  /**
   * Returns an array holding the index pairs identifying the leftmost match of this regular
   * expression in {@code b} and the matches, if any, of its subexpressions, as defined by the the
   * <a href='#submatch'>Submatch</a> and <a href='#index'>Index</a> descriptions above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findUTF8SubmatchIndex(b) {
    return this.pad(
      this.executeEngine(MachineInput.fromUTF8(b), 0, RE2Flags.UNANCHORED, this.prog.numCap)
    )
  }

  /**
   * Returns an array of strings holding the text of the leftmost match of the regular expression in
   * {@code s} and the matches, if any, of its subexpressions, as defined by the <a
   * href='#submatch'>Submatch</a> description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findSubmatch(s) {
    const a = this.executeEngine(
      MachineInput.fromUTF16(s),
      0,
      RE2Flags.UNANCHORED,
      this.prog.numCap
    )
    if (a === null) {
      return null
    }

    const ret = new Array(1 + this.numSubexp).fill(null)
    for (let i = 0; i < ret.length; i++) {
      if (2 * i < a.length && a[2 * i] >= 0) {
        ret[i] = s.substring(a[2 * i], a[2 * i + 1])
      }
    }
    return ret
  }

  /**
   * Returns an array holding the index pairs identifying the leftmost match of this regular
   * expression in {@code s} and the matches, if any, of its subexpressions, as defined by the <a
   * href='#submatch'>Submatch</a> description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findSubmatchIndex(s) {
    return this.pad(
      this.executeEngine(MachineInput.fromUTF16(s), 0, RE2Flags.UNANCHORED, this.prog.numCap)
    )
  }

  /**
   * {@code findAllUTF8()} is the <a href='#all'>All</a> version of {@link #findUTF8}; it returns a
   * list of up to {@code n} successive matches of the expression, as defined by the <a
   * href='#all'>All</a> description above.
   *
   * A return value of null indicates no match.
   *
   * TODO(adonovan): think about defining a byte slice view class, like a read-only Go slice backed
   * by |b|.
   */
  // This is visible for testing.
  findAllUTF8(b, n) {
    const result = this.allMatches(MachineInput.fromUTF8(b), n, (match) =>
      b.slice(match[0], match[1])
    )
    if (result.length === 0) {
      return null
    }
    return result
  }

  /**
   * {@code findAllUTF8Index} is the <a href='#all'>All</a> version of {@link #findUTF8Index}; it
   * returns a list of up to {@code n} successive matches of the expression, as defined by the <a
   * href='#all'>All</a> description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findAllUTF8Index(b, n) {
    const result = this.allMatches(MachineInput.fromUTF8(b), n, (match) => match.slice(0, 2))
    if (result.length === 0) {
      return null
    }
    return result
  }

  /**
   * {@code findAll} is the <a href='#all'>All</a> version of {@link #find}; it returns a list of up
   * to {@code n} successive matches of the expression, as defined by the <a href='#all'>All</a>
   * description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findAll(s, n) {
    const result = this.allMatches(MachineInput.fromUTF16(s), n, (match) =>
      s.substring(match[0], match[1])
    )
    if (result.length === 0) {
      return null
    }
    return result
  }

  /**
   * {@code findAllIndex} is the <a href='#all'>All</a> version of {@link #findIndex}; it returns a
   * list of up to {@code n} successive matches of the expression, as defined by the <a
   * href='#all'>All</a> description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findAllIndex(s, n) {
    const result = this.allMatches(MachineInput.fromUTF16(s), n, (match) => match.slice(0, 2))
    if (result.length === 0) {
      return null
    }
    return result
  }

  /**
   * {@code findAllUTF8Submatch} is the <a href='#all'>All</a> version of {@link #findUTF8Submatch};
   * it returns a list of up to {@code n} successive matches of the expression, as defined by the <a
   * href='#all'>All</a> description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findAllUTF8Submatch(b, n) {
    const result = this.allMatches(MachineInput.fromUTF8(b), n, (match) => {
      let slice = new Array((match.length / 2) | 0).fill(null)
      for (let j = 0; j < slice.length; j++) {
        if (match[2 * j] >= 0) {
          slice[j] = b.slice(match[2 * j], match[2 * j + 1])
        }
      }
      return slice
    })
    if (result.length === 0) {
      return null
    }
    return result
  }

  /**
   * {@code findAllUTF8SubmatchIndex} is the <a href='#all'>All</a> version of
   * {@link #findUTF8SubmatchIndex}; it returns a list of up to {@code n} successive matches of the
   * expression, as defined by the <a href='#all'>All</a> description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findAllUTF8SubmatchIndex(b, n) {
    const result = this.allMatches(MachineInput.fromUTF8(b), n)
    if (result.length === 0) {
      return null
    }
    return result
  }

  /**
   * {@code findAllSubmatch} is the <a href='#all'>All</a> version of {@link #findSubmatch}; it
   * returns a list of up to {@code n} successive matches of the expression, as defined by the <a
   * href='#all'>All</a> description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findAllSubmatch(s, n) {
    const result = this.allMatches(MachineInput.fromUTF16(s), n, (match) => {
      let slice = new Array((match.length / 2) | 0).fill(null)
      for (let j = 0; j < slice.length; j++) {
        if (match[2 * j] >= 0) {
          slice[j] = s.substring(match[2 * j], match[2 * j + 1])
        }
      }
      return slice
    })
    if (result.length === 0) {
      return null
    }
    return result
  }

  /**
   * {@code findAllSubmatchIndex} is the <a href='#all'>All</a> version of
   * {@link #findSubmatchIndex}; it returns a list of up to {@code n} successive matches of the
   * expression, as defined by the <a href='#all'>All</a> description above.
   *
   * A return value of null indicates no match.
   */
  // This is visible for testing.
  findAllSubmatchIndex(s, n) {
    const result = this.allMatches(MachineInput.fromUTF16(s), n)
    if (result.length === 0) {
      return null
    }
    return result
  }
}

export { RE2 }
