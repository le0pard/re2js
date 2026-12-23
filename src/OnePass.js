import { Inst } from './Inst.js'
import { Unicode } from './Unicode.js'
import { RE2Flags } from './RE2Flags.js'
import { Utils } from './Utils.js'
import { MachineInputBase } from './MachineInput.js'
import { RE2JSInternalException } from './exceptions.js'

class QueueOnePass {
  constructor(size) {
    this.sparse = new Uint32Array(size)
    this.dense = new Uint32Array(size)
    this.size = 0
    this.nextIndex = 0
  }
  empty() {
    return this.nextIndex >= this.size
  }
  next() {
    return this.dense[this.nextIndex++]
  }
  clear() {
    this.size = 0
    this.nextIndex = 0
  }
  contains(u) {
    return u < this.sparse.length && this.sparse[u] < this.size && this.dense[this.sparse[u]] === u
  }
  insert(u) {
    if (!this.contains(u)) this.insertNew(u)
  }
  insertNew(u) {
    if (u >= this.sparse.length) return
    this.sparse[u] = this.size
    this.dense[this.size] = u
    this.size++
  }
}

const mergeRuneSets = (leftRunes, rightRunes, leftPC, rightPC) => {
  const leftLen = leftRunes.length
  const rightLen = rightRunes.length
  let lx = 0,
    rx = 0
  const merged = []
  const next = []
  let ok = true

  let ix = -1
  const extend = (isLeft) => {
    const newArray = isLeft ? leftRunes : rightRunes
    const low = isLeft ? lx : rx
    const pc = isLeft ? leftPC : rightPC

    if (ix > 0 && newArray[low] <= merged[ix]) return false

    merged.push(newArray[low], newArray[low + 1])
    if (isLeft) lx += 2
    else rx += 2
    ix += 2
    next.push(pc)
    return true
  }

  while (lx < leftLen || rx < rightLen) {
    if (rx >= rightLen) {
      ok = extend(true)
    } else if (lx >= leftLen) {
      ok = extend(false)
    } else if (rightRunes[rx] < leftRunes[lx]) {
      ok = extend(false)
    } else {
      ok = extend(true)
    }
    if (!ok) return null
  }
  return { merged, next }
}

class OnePassProg {
  constructor(prog) {
    this.start = prog.start
    this.numCap = prog.numCap
    this.inst = new Array(prog.inst.length)
    for (let i = 0; i < prog.inst.length; i++) {
      const orig = prog.inst[i]
      const inst = new Inst(orig.op)
      inst.out = orig.out
      inst.arg = orig.arg
      // The rune table is shared with the instruction of the original program, as in Go
      // (onePassCopy copies the Inst structs, not the slices they point to). Nothing writes
      // into a rune table: makeOnePass replaces the reference when it gives an instruction
      // another one. A copy per instruction costs (instructions x size of the class) before
      // anything is known about the program: [class]{n} is n instructions with one table.
      inst.runes = orig.runes ? orig.runes : new Int32Array(0)
      inst.next = null
      this.inst[i] = inst
    }
  }
}

const onePassCopy = (prog) => {
  const p = new OnePassProg(prog)

  // Rewrites one or more common Prog constructs that enable some otherwise
  // non-onepass Progs to be onepass.
  for (let pc = 0; pc < p.inst.length; pc++) {
    const inst = p.inst[pc]
    if (inst.op !== Inst.ALT && inst.op !== Inst.ALT_MATCH) continue

    let pAOther = 'out'
    let pAAlt = 'arg'

    let instAlt = p.inst[inst[pAAlt]]
    if (instAlt.op !== Inst.ALT && instAlt.op !== Inst.ALT_MATCH) {
      pAOther = 'arg'
      pAAlt = 'out'
      instAlt = p.inst[inst[pAAlt]]
      if (instAlt.op !== Inst.ALT && instAlt.op !== Inst.ALT_MATCH) continue
    }

    const instOther = p.inst[inst[pAOther]]
    if (instOther.op === Inst.ALT || instOther.op === Inst.ALT_MATCH) continue

    let pBAlt = 'out'
    let pBOther = 'arg'
    let patch = false

    if (instAlt.out === pc) {
      patch = true
    } else if (instAlt.arg === pc) {
      patch = true
      pBAlt = 'arg'
      pBOther = 'out'
    }

    if (patch) instAlt[pBAlt] = inst[pAOther]
    if (inst[pAOther] === instAlt[pBAlt]) inst[pAAlt] = instAlt[pBOther]
  }
  return p
}

const makeOnePass = (p) => {
  const instQueue = new QueueOnePass(p.inst.length)
  const visitQueue = new QueueOnePass(p.inst.length)
  const onePassRunes = new Array(p.inst.length)
  const m = new Array(p.inst.length).fill(false)

  // Every instruction gets a rune table and a next table with an entry per range, and an
  // instruction that consumes nothing gets a copy of the table of the one it leads to. That is
  // (instructions x size of the class) again: [class]{990} is 990 tables, and 900 empty groups
  // in front of a class are 900 copies of it. The tables are therefore built against a budget
  // (see OnePass.MAX_TABLE_BYTES); a program that needs more is not run in one pass.
  let tableBytes = 0
  // reserve accounts for a rune table of the given length and its next table, before they are
  // built. It returns false once the budget is spent.
  const reserve = (runes) => {
    tableBytes += 4 * (runes + (runes >> 1) + 1)
    return tableBytes <= OnePass.MAX_TABLE_BYTES
  }

  // checkInst computes the match flag, the rune set and the next table of the instruction pc,
  // once the instructions it leads to without consuming a rune have theirs. It returns false
  // if the program is not one-pass.
  const checkInst = (pc) => {
    const inst = p.inst[pc]
    switch (inst.op) {
      case Inst.ALT:
      case Inst.ALT_MATCH: {
        let matchOut = m[inst.out]
        let matchArg = m[inst.arg]
        if (matchOut && matchArg) return false

        if (matchArg) {
          const tempOut = inst.out
          inst.out = inst.arg
          inst.arg = tempOut
          const tempMatch = matchOut
          matchOut = matchArg
          matchArg = tempMatch
        }
        if (matchOut) {
          m[pc] = true
          inst.op = Inst.ALT_MATCH
        }

        const leftRunes = onePassRunes[inst.out] || []
        const rightRunes = onePassRunes[inst.arg] || []
        if (!reserve(leftRunes.length + rightRunes.length)) return false
        const mergeRes = mergeRuneSets(leftRunes, rightRunes, inst.out, inst.arg)

        if (!mergeRes) return false

        onePassRunes[pc] = new Int32Array(mergeRes.merged)
        inst.next = new Uint32Array(mergeRes.next)
        break
      }
      case Inst.CAPTURE:
      case Inst.EMPTY_WIDTH:
      case Inst.NOP: {
        m[pc] = m[inst.out]

        if (!reserve(onePassRunes[inst.out] ? onePassRunes[inst.out].length : 0)) return false
        onePassRunes[pc] = onePassRunes[inst.out]
          ? new Int32Array(onePassRunes[inst.out])
          : new Int32Array(0)

        inst.next = new Uint32Array(Math.floor(onePassRunes[pc].length / 2) + 1).fill(inst.out)
        break
      }
      case Inst.MATCH:
      case Inst.FAIL: {
        m[pc] = inst.op === Inst.MATCH
        break
      }
      case Inst.RUNE: {
        m[pc] = false
        if (inst.next && inst.next.length > 0) break
        instQueue.insert(inst.out)
        if (!inst.runes || inst.runes.length === 0) {
          if (!reserve(0)) return false
          onePassRunes[pc] = new Int32Array(0)
          inst.next = new Uint32Array([inst.out])
          break
        }
        let runes = []
        if (inst.runes.length === 1 && (inst.arg & RE2Flags.FOLD_CASE) !== 0) {
          const r0 = inst.runes[0]
          runes.push(r0, r0)
          for (let r1 = Unicode.simpleFold(r0); r1 !== r0; r1 = Unicode.simpleFold(r1)) {
            runes.push(r1, r1)
          }
          runes.sort((a, b) => a - b)
          if (!reserve(runes.length)) return false
        } else {
          if (!reserve(inst.runes.length)) return false
          for (let j = 0; j < inst.runes.length; j++) {
            runes.push(inst.runes[j])
          }
        }
        onePassRunes[pc] = new Int32Array(runes)
        inst.next = new Uint32Array(Math.floor(runes.length / 2) + 1).fill(inst.out)
        inst.op = Inst.RUNE
        break
      }
      case Inst.RUNE1: {
        m[pc] = false
        if (inst.next && inst.next.length > 0) break
        instQueue.insert(inst.out)
        let runes = []
        if ((inst.arg & RE2Flags.FOLD_CASE) !== 0) {
          const r0 = inst.runes[0]
          runes.push(r0, r0)
          for (let r1 = Unicode.simpleFold(r0); r1 !== r0; r1 = Unicode.simpleFold(r1)) {
            runes.push(r1, r1)
          }
          runes.sort((a, b) => a - b)
        } else {
          runes.push(inst.runes[0], inst.runes[0])
        }
        if (!reserve(runes.length)) return false
        onePassRunes[pc] = new Int32Array(runes)
        inst.next = new Uint32Array(Math.floor(runes.length / 2) + 1).fill(inst.out)
        inst.op = Inst.RUNE
        break
      }
      case Inst.RUNE_ANY: {
        m[pc] = false
        if (inst.next && inst.next.length > 0) break
        instQueue.insert(inst.out)
        if (!reserve(2)) return false
        onePassRunes[pc] = new Int32Array([0, Unicode.MAX_RUNE])
        inst.next = new Uint32Array([inst.out])
        break
      }
      case Inst.RUNE_ANY_NOT_NL: {
        m[pc] = false
        if (inst.next && inst.next.length > 0) break
        instQueue.insert(inst.out)
        if (!reserve(4)) return false
        onePassRunes[pc] = new Int32Array([0, 9, 11, Unicode.MAX_RUNE]) // \n is 10
        inst.next = new Uint32Array(Math.floor(onePassRunes[pc].length / 2) + 1).fill(inst.out)
        break
      }
    }
    return true
  }

  // check verifies the instructions reachable from start without consuming a rune, each one
  // after the instructions it leads to (out, then arg for an alternation), and reports whether
  // all of them passed. Go's check calls itself for those; here the instructions that wait for
  // their branches are kept on an explicit stack, so the walk does not depend on the size of
  // the JS call stack. A failed instruction fails the whole program, so the walk stops there.
  const check = (start) => {
    const stack = [start]
    const entered = [0] // number of branches of stack[i] that have been entered
    while (stack.length > 0) {
      const top = stack.length - 1
      const pc = stack[top]
      const inst = p.inst[pc]
      if (entered[top] === 0) {
        if (visitQueue.contains(pc)) {
          stack.pop()
          entered.pop()
          continue
        }
        visitQueue.insert(pc)
      }

      let branches = 0
      switch (inst.op) {
        case Inst.ALT:
        case Inst.ALT_MATCH:
          branches = 2
          break
        case Inst.CAPTURE:
        case Inst.EMPTY_WIDTH:
        case Inst.NOP:
          branches = 1
          break
      }
      if (entered[top] < branches) {
        stack.push(entered[top] === 0 ? inst.out : inst.arg)
        entered[top]++
        entered.push(0)
        continue
      }

      stack.pop()
      entered.pop()
      if (!checkInst(pc)) return false
    }
    return true
  }

  instQueue.clear()
  instQueue.insert(p.start)

  while (!instQueue.empty()) {
    visitQueue.clear()
    const pc = instQueue.next()
    if (!check(pc)) return null
  }

  for (let i = 0; i < p.inst.length; i++) {
    if (onePassRunes[i]) p.inst[i].runes = onePassRunes[i]
  }
  return p
}

const cleanupOnePass = (p, original) => {
  for (let ix = 0; ix < original.inst.length; ix++) {
    const instOriginal = original.inst[ix]
    switch (instOriginal.op) {
      case Inst.ALT:
      case Inst.ALT_MATCH:
      case Inst.RUNE:
        break
      case Inst.CAPTURE:
      case Inst.EMPTY_WIDTH:
      case Inst.NOP:
      case Inst.MATCH:
      case Inst.FAIL:
        p.inst[ix].next = null
        break
      case Inst.RUNE1:
      case Inst.RUNE_ANY:
      case Inst.RUNE_ANY_NOT_NL:
        p.inst[ix].next = null
        p.inst[ix].op = instOriginal.op
        p.inst[ix].runes = instOriginal.runes ? instOriginal.runes : new Int32Array(0)
        break
    }
  }
}

export class OnePass {
  // If the machine is very long, it's not worth the time to check if we can use one pass.
  // (Go tests this in makeOnePass, after onePassCopy; here it comes before anything is built.)
  static MAX_INST = 1000

  // The memory, in bytes, that the rune and next tables of a one-pass program may take while
  // it is built: the same 8 MB that the DFA gets for its cache by default. Go has no such
  // budget; RE2 gives its one-pass tables a quarter of what its DFA gets and does not run a
  // program in one pass if they would not fit (Prog::IsOnePass).
  static MAX_TABLE_BYTES = 8 << 20

  static compile(prog) {
    if (prog.start === 0) return null
    if (prog.inst.length >= OnePass.MAX_INST) return null
    // OnePass cannot evaluate Lookbehinds
    if (prog.numLb > 0) return null

    const startInst = prog.inst[prog.start]
    // onepass regexps must be strictly anchored
    if (startInst.op !== Inst.EMPTY_WIDTH || (startInst.arg & Utils.EMPTY_BEGIN_TEXT) === 0) {
      return null
    }

    let hasAlt = false
    for (let i = 0; i < prog.inst.length; i++) {
      if (prog.inst[i].op === Inst.ALT || prog.inst[i].op === Inst.ALT_MATCH) {
        hasAlt = true
        break
      }
    }

    for (let i = 0; i < prog.inst.length; i++) {
      const inst = prog.inst[i]
      const opOut = prog.inst[inst.out].op
      switch (inst.op) {
        case Inst.ALT:
        case Inst.ALT_MATCH:
          if (opOut === Inst.MATCH || prog.inst[inst.arg].op === Inst.MATCH) {
            return null
          }
          break
        case Inst.EMPTY_WIDTH:
          if (opOut === Inst.MATCH) {
            if ((inst.arg & Utils.EMPTY_END_TEXT) === Utils.EMPTY_END_TEXT) {
              continue
            }
            return null
          }
          break
        default:
          if (opOut === Inst.MATCH && hasAlt) {
            return null
          }
          break
      }
    }

    let p = onePassCopy(prog)
    p = makeOnePass(p)
    if (p !== null) {
      cleanupOnePass(p, prog)
    }
    return p
  }

  static next(inst, r) {
    const nextIdx = inst.matchRunePos(r)
    if (nextIdx >= 0) return inst.next[nextIdx]
    if (inst.op === Inst.ALT_MATCH) return inst.out
    return 0 // fail
  }

  static execute(re2, input, pos, anchor, ncap) {
    const onepass = re2.onepass
    if (!onepass) return null

    const matchcap = new Int32Array(ncap).fill(-1)
    let matched = false

    let r = input.step(pos)
    let rune = r >> 3
    let width = r & 7
    let r1 = MachineInputBase.EOF()
    let rune1 = -1
    let width1 = 0

    if (r !== MachineInputBase.EOF()) {
      r1 = input.step(pos + width)
      if (r1 !== MachineInputBase.EOF()) {
        rune1 = r1 >> 3
        width1 = r1 & 7
      }
    }

    // The context is the input's to give: where the input ends, the text may go on
    // (MachineInputBase.contextEnd), as it does when the input is a match whose groups are
    // looked for (RE2.submatches).
    let flag = input.context(pos)
    let pc = onepass.start
    let inst

    while (true) {
      inst = onepass.inst[pc]
      pc = inst.out

      switch (inst.op) {
        case Inst.MATCH: {
          // Verify ANCHOR_BOTH constraint before accepting the match
          if (anchor === RE2Flags.ANCHOR_BOTH && pos !== input.endPos()) {
            return null
          }

          matched = true
          if (matchcap.length > 0) {
            matchcap[0] = 0
            matchcap[1] = pos
          }
          return ncap === 0 ? [] : Utils.toArray(matchcap)
        }
        case Inst.RUNE:
          if (!inst.matchRune(rune)) return null
          break
        case Inst.RUNE1:
          if (rune !== inst.runes[0]) return null
          break
        case Inst.RUNE_ANY:
          break
        case Inst.RUNE_ANY_NOT_NL:
          if (rune === 10) return null // '\n'
          break
        case Inst.ALT:
        case Inst.ALT_MATCH:
          pc = OnePass.next(inst, rune)
          continue
        case Inst.FAIL:
          return null
        case Inst.NOP:
          continue
        case Inst.EMPTY_WIDTH:
          if ((inst.arg & ~flag) !== 0) return null
          continue
        case Inst.CAPTURE:
          if (inst.arg < matchcap.length) {
            matchcap[inst.arg] = pos
          }
          continue
        default:
          throw new RE2JSInternalException('bad inst')
      }

      if (width === 0) break

      pos += width
      // Between two runes that were read, the context is theirs (as in Go). Where the input
      // ends it is asked of the input.
      flag = rune1 === -1 ? input.context(pos) : Utils.emptyOpContext(rune, rune1)
      rune = rune1
      width = width1

      if (rune !== -1) {
        r1 = input.step(pos + width)
        if (r1 !== MachineInputBase.EOF()) {
          rune1 = r1 >> 3
          width1 = r1 & 7
        } else {
          rune1 = -1
          width1 = 0
        }
      }
    }

    if (!matched) return null

    return ncap === 0 ? [] : Utils.toArray(matchcap)
  }
}
