import { RE2Flags } from './RE2Flags.js'
import { MachineInputBase } from './MachineInput.js'
import { RE2JSInternalException } from './exceptions.js'
import { Utils } from './Utils.js'
import { Inst } from './Inst.js'

// The 'Thread' class wrapper has been entirely removed.
// In a single-threaded runtime environment like V8, allocating separate class objects
// for parallel paths causes significant Garbage Collection thrashing.
// A logical path is now tracked purely by its integer index (slot) inside the Queue's parallel arrays.

// A queue is a 'sparse array' holding pending threads of execution.  See:
// https://research.swtch.com/sparse
class Queue {
  constructor(numInst) {
    this.sparse = new Int32Array(numInst) // may contain stale but in-bounds values.
    this.densePcs = new Int32Array(numInst) // may contain stale pc in slots >= size
    this.denseCaps = null // Allocated on demand based on ncap
    // The threads of the queue: its entries that wait for a character or report a match. Only
    // they have capture slots, |ncap| each, at threadOf[j] * ncap for the entry at dense
    // index j. The other entries are instructions that add() has already followed.
    this.threadOf = new Int32Array(numInst) // may contain stale values for entries without slots
    this.threads = 0
    this.size = 0
    this.ncap = 0
    // Number of queued instructions of the main pattern that can still consume input or report a
    // match. Lookbehind automata are excluded: they stay alive for the whole input and must never
    // keep a search running on their own.
    this.mainThreads = 0
  }

  // Capture slots are kept in one flat array, ncap per thread. It starts small and grows in
  // growCaps() as threads are queued, so memory follows the threads actually queued at a
  // position (Go and RE2 allocate capture arrays per thread, from a pool) rather than costing
  // numInst x ncap integers up front for every program with many groups, or ncap integers for
  // every instruction that a position reaches: a program of nested groups queues hundreds of
  // ALT and CAPTURE instructions for each thread.
  static INITIAL_THREADS = 32

  init(ncap) {
    this.ncap = ncap
    const needed = Math.min(this.densePcs.length, Queue.INITIAL_THREADS) * ncap
    if (!this.denseCaps || this.denseCaps.length < needed) {
      this.denseCaps = new Int32Array(needed)
    }
  }

  // Makes denseCaps at least |needed| long, doubling to keep the total copying linear.
  growCaps(needed) {
    const limit = this.densePcs.length * this.ncap
    const grown = new Int32Array(Math.min(limit, Math.max(needed, 2 * this.denseCaps.length)))
    grown.set(this.denseCaps)
    this.denseCaps = grown
  }

  contains(pc) {
    const j = this.sparse[pc]
    return j < this.size && this.densePcs[j] === pc
  }

  isEmpty() {
    return this.size === 0
  }

  add(pc) {
    const j = this.size++
    this.sparse[pc] = j
    this.densePcs[j] = pc
    return j
  }

  clear() {
    // The sparse set logic safely ignores stale integers in Typed Arrays.
    this.size = 0
    this.threads = 0
    this.mainThreads = 0
  }

  toString() {
    let out = '{'
    for (let i = 0; i < this.size; i++) {
      if (i !== 0) {
        out += ', '
      }
      out += this.densePcs[i]
    }
    out += '}'
    return out
  }
}

// Lookbehind state carried between successive searches over the same input.
//
// Lookbehinds are evaluated by automata that run in lockstep with the main pattern. Because they
// are prefixed with `.*?` (see Compiler.lookBehind) they must be started at the beginning of the
// input and observe every character before the position where the main pattern is searched for.
// Restarting them from offset 0 on every call makes a find() loop quadratic in the input length.
//
// Callers that search the same input repeatedly (Matcher, RE2.allMatches, RE2.replaceAllFunc) keep
// one LookbehindState instead. After each search it holds the live lookbehind threads and the
// lookbehind table at the position where that search started looking for the main pattern; the next
// search resumes from there whenever its own start position is not earlier. The state depends only on
// the program and the input text, so it stays valid for any later search over the same input.
class LookbehindState {
  constructor(prog) {
    // Input position of the saved threads, or -1 when nothing has been saved yet.
    this.pos = -1
    // Live lookbehind instruction pointers at |pos|, in queue (priority) order.
    this.pcs = new Int32Array(prog.numInst())
    this.size = 0
    // Copy of Machine.lbTable at |pos|.
    this.lbTable = new Int32Array(prog.numLb + 1)
  }

  reset() {
    this.pos = -1
    this.size = 0
  }
}

// A Machine matches an input string of Unicode characters against an
// RE2 instance using a simple NFA.
//
// Called by RE2.doExecute.
class Machine {
  // Up to this many capture slots (15 groups and the match) are copied one by one. With 32
  // slots the loop and a copy in one piece take the same time in V8 and in JavaScriptCore
  // (about 35 ns and 20 ns); the loop takes 4 ns for 2 slots and 8 microseconds for 8,192,
  // the copy in one piece 30 ns and 0.4 microseconds.
  static MAX_LOOP_COPY = 32

  static fromRE2(re2) {
    const m = new Machine()
    m.prog = re2.prog
    m.re2 = re2
    m.q0 = new Queue(m.prog.numInst())
    m.q1 = new Queue(m.prog.numInst())
    // Work stack for add(): at most one entry per ALT or CAPTURE instruction plus the start.
    m.addStack = new Int32Array(2 * (m.prog.numInst() + 1))
    m.matched = false
    // Use Int32Array instead of standard JS array
    m.matchcap = new Int32Array(m.prog.numCap < 2 ? 2 : m.prog.numCap)
    m.ncap = 0
    return m
  }

  constructor() {
    this.prog = null
    this.re2 = null
    this.q0 = null
    this.q1 = null
    this.addStack = null
    this.matched = false
    this.matchcap = null
    this.ncap = 0
    this.lbTable = null
  }

  // init() reinitializes an existing Machine for re-use on a new input.
  init(ncap) {
    this.ncap = ncap
    if (ncap > this.matchcap.length) {
      this.matchcap = new Int32Array(ncap).fill(-1)
    } else {
      this.matchcap.fill(-1)
    }

    this.q0.init(ncap)
    this.q1.init(ncap)

    // Initialize the Lookbehind tracking table
    if (this.prog.numLb > 0) {
      if (!this.lbTable || this.lbTable.length < this.prog.numLb + 1) {
        this.lbTable = new Int32Array(this.prog.numLb + 1)
      }
      this.lbTable.fill(-1)
    }
  }

  submatches() {
    if (this.ncap === 0) {
      return Utils.emptyInts()
    }
    // Use subarray() to create a zero-allocation view before converting
    return Utils.toArray(this.matchcap.subarray(0, this.ncap))
  }

  // Runs the NFA over |input| and reports whether the main pattern matched; submatches() returns
  // the capture positions afterwards. The search for the main pattern starts at |pos|. When the
  // program contains lookbehinds, their automata are either resumed from |lbState| (saved by an
  // earlier search over the same input) or started at the beginning of the input, and the state at
  // |pos| is saved back into |lbState| for the next search.
  match(input, pos, anchor, lbState = null) {
    const startCond = this.re2.cond
    if (startCond === Utils.EMPTY_ALL) {
      return false
    }
    if ((anchor === RE2Flags.ANCHOR_START || anchor === RE2Flags.ANCHOR_BOTH) && pos !== 0) {
      return false
    }
    this.matched = false
    this.matchcap.fill(-1)
    const hasLookbehinds = this.prog.numLb > 0
    // The main pattern is only spawned once the scan reaches the requested start position.
    const matchStartPos = pos
    // Lookbehind automata must have observed every character before matchStartPos. Resume them
    // from the saved state when it is not past the requested start, otherwise start them at the
    // beginning of the input.
    let currentPos = pos
    let resumeLookbehinds = false
    if (hasLookbehinds) {
      if (lbState !== null && lbState.pos >= 0 && lbState.pos <= pos) {
        currentPos = lbState.pos
        resumeLookbehinds = true
      } else {
        currentPos = 0
      }
    }
    let saveLookbehinds = hasLookbehinds && lbState !== null

    let runq = this.q0
    let nextq = this.q1
    let r = input.step(currentPos)
    let rune = r >> 3
    let width = r & 7
    let rune1 = -1
    let width1 = 0

    if (r !== MachineInputBase.EOF()) {
      r = input.step(currentPos + width)
      rune1 = r >> 3
      width1 = r & 7
    }

    // The input may be the beginning of a longer text (see MachineInputBase.contextEnd), so the
    // context is asked of the input also at position 0, where Go builds it from the first rune.
    let flag = input.context(currentPos)

    // Lookbehind threads are queued before any main-pattern thread. The main pattern relies on this
    // order: lookbehind writes for a position happen before the checks that read them, and a match
    // only cuts off the lower-priority threads that follow it in the queue.
    if (hasLookbehinds) {
      if (resumeLookbehinds) {
        this.restoreLookbehinds(lbState, runq, flag)
      } else {
        this.spawnLookbehinds(runq, currentPos, flag)
      }
    }

    while (true) {
      // Only the main pattern's threads decide whether the search may stop or skip ahead; the
      // lookbehind automata stay alive until the end of the input.
      if (runq.mainThreads === 0) {
        if ((startCond & Utils.EMPTY_BEGIN_TEXT) !== 0 && currentPos !== 0) {
          break
        }
        // An anchored match begins where the search does (position 0, except for ANCHOR_POS),
        // and nothing is left of it. Before that position only lookbehind automata run.
        if (anchor !== RE2Flags.UNANCHORED && currentPos > matchStartPos) {
          break
        }
        if (this.matched) {
          break
        }
        // Prefix acceleration jumps the string pointer to the next occurrence of the literal prefix.
        // It is disabled when the regex contains lookbehinds, whose automata must observe every
        // character, and it requires a completely empty queue: stale epsilon entries would shadow
        // the threads spawned at the new position.
        if (
          this.prog.numLb === 0 &&
          runq.isEmpty() &&
          !(this.re2.prefix.length === 0) &&
          rune1 !== this.re2.prefixRune &&
          input.canCheckPrefix()
        ) {
          const advance = input.index(this.re2, currentPos)
          if (advance < 0) {
            break
          }
          currentPos += advance
          r = input.step(currentPos)
          rune = r >> 3
          width = r & 7
          r = input.step(currentPos + width)
          rune1 = r >> 3
          width1 = r & 7
          flag = input.context(currentPos)
        }
      }

      // ONLY spawn the main pattern once we have reached the requested search start boundary
      if (currentPos >= matchStartPos) {
        if (saveLookbehinds) {
          this.saveLookbehinds(lbState, runq, currentPos)
          saveLookbehinds = false
        }
        if (!this.matched && (currentPos === matchStartPos || anchor === RE2Flags.UNANCHORED)) {
          if (this.ncap > 0) {
            this.matchcap[0] = currentPos
          }
          this.add(runq, this.prog.start, currentPos, this.matchcap, 0, flag)
        }
      }

      const nextPos = currentPos + width
      flag = input.context(nextPos)
      this.step(runq, nextq, currentPos, nextPos, rune, flag, anchor, currentPos === input.endPos())

      if (width === 0) {
        break
      }
      if (this.ncap === 0 && this.matched) {
        break
      }

      currentPos += width
      rune = rune1
      width = width1
      if (rune !== -1) {
        r = input.step(currentPos + width)
        rune1 = r >> 3
        width1 = r & 7
      }
      const tmpq = runq
      runq = nextq
      nextq = tmpq
    }
    // The search may stop while lookbehind threads are still queued.
    runq.clear()
    nextq.clear()
    return this.matched
  }

  matchSet(input, pos, anchor) {
    const startCond = this.re2.cond
    if (startCond === Utils.EMPTY_ALL) return []
    if ((anchor === RE2Flags.ANCHOR_START || anchor === RE2Flags.ANCHOR_BOTH) && pos !== 0) {
      return []
    }

    // Lookbehinds must scan from the beginning of the string to build their state table,
    // even if the main pattern search is requested to start mid-string.
    let currentPos = this.prog.numLb > 0 ? 0 : pos
    let matchStartPos = pos

    let runq = this.q0
    let nextq = this.q1
    let r = input.step(currentPos)
    let rune = r >> 3
    let width = r & 7
    let rune1 = -1
    let width1 = 0

    if (r !== MachineInputBase.EOF()) {
      r = input.step(currentPos + width)
      rune1 = r >> 3
      width1 = r & 7
    }

    let flag = currentPos === 0 ? Utils.emptyOpContext(-1, rune) : input.context(currentPos)
    const matches = new Set()

    if (this.prog.numLb > 0) {
      this.spawnLookbehinds(runq, currentPos, flag)
    }

    while (true) {
      if (runq.mainThreads === 0) {
        if ((startCond & Utils.EMPTY_BEGIN_TEXT) !== 0 && currentPos !== 0) break
        if (
          (anchor === RE2Flags.ANCHOR_START || anchor === RE2Flags.ANCHOR_BOTH) &&
          currentPos !== 0
        ) {
          break
        }
      }

      if (currentPos === 0 || anchor === RE2Flags.UNANCHORED) {
        // ONLY spawn the main pattern if we have reached the requested search start boundary
        if (currentPos >= matchStartPos) {
          this.add(runq, this.prog.start, currentPos, this.matchcap, 0, flag)
        }
      }

      const nextPos = currentPos + width
      flag = input.context(nextPos)

      for (let j = 0; j < runq.size; j++) {
        const pc = runq.densePcs[j]
        const i = this.prog.inst[pc]
        if (i.op !== Inst.MATCH && !Inst.isRuneOp(i.op)) {
          continue
        }
        const capOffset = runq.threadOf[j] * this.ncap

        let add = false
        switch (i.op) {
          case Inst.MATCH:
            if (anchor === RE2Flags.ANCHOR_BOTH && currentPos !== input.endPos()) break
            matches.add(i.arg) // Record the matched Set ID
            break
          case Inst.RUNE:
            add = i.matchRune(rune)
            break
          case Inst.RUNE1:
            add = rune === i.runes[0]
            break
          case Inst.RUNE_ANY:
            add = true
            break
          case Inst.RUNE_ANY_NOT_NL:
            add = rune !== 10 // codepoint for '\n'
            break
          default:
            continue // Ignored by step, as handled by add()
        }
        if (add) {
          this.add(nextq, i.out, nextPos, runq.denseCaps, capOffset, flag)
        }
      }
      runq.clear()

      if (width === 0) break

      currentPos += width
      rune = rune1
      width = width1
      if (rune !== -1) {
        r = input.step(currentPos + width)
        rune1 = r >> 3
        width1 = r & 7
      }
      const tmpq = runq
      runq = nextq
      nextq = tmpq
    }
    nextq.clear()
    return Array.from(matches).sort((a, b) => a - b)
  }

  step(runq, nextq, pos, nextPos, c, nextCond, anchor, atEnd) {
    const longest = this.re2.longest
    for (let j = 0; j < runq.size; j++) {
      const pc = runq.densePcs[j]
      const i = this.prog.inst[pc]
      // Only a thread has capture slots (see Queue); add() has followed everything else.
      if (i.op !== Inst.MATCH && !Inst.isRuneOp(i.op)) {
        continue
      }
      const capOffset = runq.threadOf[j] * this.ncap

      if (
        longest &&
        this.matched &&
        this.ncap > 0 &&
        this.matchcap[0] < runq.denseCaps[capOffset]
      ) {
        continue
      }

      let add = false
      switch (i.op) {
        case Inst.MATCH:
          if (anchor === RE2Flags.ANCHOR_BOTH && !atEnd) {
            break
          }
          if (this.ncap > 0 && (!longest || !this.matched || this.matchcap[1] < pos)) {
            runq.denseCaps[capOffset + 1] = pos
            this.copyCaps(this.matchcap, 0, runq.denseCaps, capOffset)
          }
          if (!longest) {
            // First-match mode: cut off all lower-priority threads.
            runq.size = 0 // Clear the queue by resetting size, skipping remaining items
          }

          this.matched = true
          break
        case Inst.RUNE:
          add = i.matchRune(c)
          break
        case Inst.RUNE1:
          add = c === i.runes[0]
          break
        case Inst.RUNE_ANY:
          add = true
          break
        case Inst.RUNE_ANY_NOT_NL:
          add = c !== 10 // codepoint for '\n'
          break
        default:
          continue // Ignored by step, as handled by add()
      }
      if (add) {
        this.add(nextq, i.out, nextPos, runq.denseCaps, capOffset, nextCond)
      }
    }
    runq.clear()
  }

  // Starts one automaton per lookbehind at |pos|. The compiler prefixes them with `.*?`, so a
  // single start is enough for them to begin matching at any later position.
  spawnLookbehinds(q, pos, flag) {
    for (let i = 0; i < this.prog.lbStarts.length; i++) {
      this.add(q, this.prog.lbStarts[i], pos, this.matchcap, 0, flag)
    }
  }

  // Re-queues the lookbehind threads recorded by saveLookbehinds(), in their original order.
  restoreLookbehinds(lbState, q, flag) {
    this.lbTable.set(lbState.lbTable)
    for (let j = 0; j < lbState.size; j++) {
      this.add(q, lbState.pcs[j], lbState.pos, this.matchcap, 0, flag)
    }
  }

  // Records the lookbehind threads of |q|, which holds the threads at |pos|, together with the
  // lookbehind table. Only rune instructions are kept: they are the complete live state, whereas
  // restoring epsilon entries would re-run their closures (LB_WRITE/LB_CHECK) out of order.
  saveLookbehinds(lbState, q, pos) {
    let size = 0
    for (let j = 0; j < q.size; j++) {
      const pc = q.densePcs[j]
      if (this.prog.lbInst[pc] === 1 && Inst.isRuneOp(this.prog.inst[pc].op)) {
        lbState.pcs[size++] = pc
      }
    }
    lbState.size = size
    lbState.pos = pos
    lbState.lbTable.set(this.lbTable)
  }

  // Copies the capture slots of a thread: |ncap| integers from src[srcOffset] to dst[dstOffset].
  //
  // Every thread that is queued gets a copy of all the slots, so with many groups this is
  // where a search for submatches spends its time (threads times groups for each character).
  // Many slots are copied in one piece; a few are copied one by one, which is faster than
  // making the view that the copy in one piece needs.
  copyCaps(dst, dstOffset, src, srcOffset) {
    const ncap = this.ncap
    if (ncap > Machine.MAX_LOOP_COPY) {
      dst.set(src.subarray(srcOffset, srcOffset + ncap), dstOffset)
      return
    }
    for (let c = 0; c < ncap; c++) {
      dst[dstOffset + c] = src[srcOffset + c]
    }
  }

  // add() follows all empty arrows from |pc| and enqueues every instruction reached, in the
  // same order as a depth-first walk: the left branch of an ALT before its right branch, and a
  // capture slot restored once everything below the CAPTURE has been queued.
  //
  // Like RE2's AddToThreadq it keeps its own stack instead of recursing (Go recurses but can
  // grow its goroutine stack): an alternation of n branches compiles to a chain of n ALT
  // instructions and n nested groups to n CAPTUREs, either of which would otherwise recurse n
  // frames deep and overflow the JS stack. Stack entries are pairs: a pc to visit next, or a
  // negative value -slot-1 together with the saved position to restore into capture |slot|.
  add(q, pc, pos, capArray, capOffset, cond) {
    const stk = this.addStack
    let nstk = 0
    for (;;) {
      // Follow the path from pc until it ends or is already queued.
      while (pc !== 0 && !q.contains(pc)) {
        const d = q.add(pc)
        const inst = this.prog.inst[pc]
        switch (inst.op) {
          case Inst.FAIL:
            pc = 0
            break
          case Inst.ALT:
          case Inst.ALT_MATCH:
            // Explore out first; arg waits on the stack.
            stk[nstk++] = inst.arg
            stk[nstk++] = 0
            pc = inst.out
            break
          case Inst.EMPTY_WIDTH:
            pc = (inst.arg & ~cond) === 0 ? inst.out : 0
            break
          case Inst.NOP:
            pc = inst.out
            break
          case Inst.CAPTURE:
            if (inst.arg < this.ncap) {
              // Record the position and arrange for the old value to be restored afterwards.
              stk[nstk++] = -inst.arg - 1
              stk[nstk++] = capArray[capOffset + inst.arg]
              capArray[capOffset + inst.arg] = pos
            }
            pc = inst.out
            break
          case Inst.LB_WRITE:
            this.lbTable[Math.abs(inst.arg)] = pos
            pc = inst.out
            break
          case Inst.LB_CHECK:
            if (inst.arg > 0) {
              // Positive Lookbehind
              pc = this.lbTable[inst.arg] === pos ? inst.out : 0
            } else {
              // Negative Lookbehind
              pc = this.lbTable[-inst.arg] !== pos ? inst.out : 0
            }
            break
          case Inst.MATCH:
          case Inst.RUNE:
          case Inst.RUNE1:
          case Inst.RUNE_ANY:
          case Inst.RUNE_ANY_NOT_NL:
            if (this.prog.lbInst[pc] === 0) {
              q.mainThreads++
            }
            if (this.ncap > 0) {
              // A thread: it gets the next free capture slots of the queue.
              const destOffset = q.threads * this.ncap
              q.threadOf[d] = q.threads++
              if (destOffset + this.ncap > q.denseCaps.length) {
                q.growCaps(destOffset + this.ncap)
              }
              this.copyCaps(q.denseCaps, destOffset, capArray, capOffset)
            }
            pc = 0
            break
          default:
            throw new RE2JSInternalException('unhandled')
        }
      }

      // The path ended: resume the most recent pending entry, if any.
      if (nstk === 0) {
        return
      }
      nstk -= 2
      const entry = stk[nstk]
      if (entry < 0) {
        capArray[capOffset - entry - 1] = stk[nstk + 1]
        pc = 0
      } else {
        pc = entry
      }
    }
  }
}

export { Machine, LookbehindState }
