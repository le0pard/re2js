import { RE2Flags } from './RE2Flags.js'
import { Unicode } from './Unicode.js'
import { Utils } from './Utils.js'
// For an array that toGrowableArray() handed out: the length at which the class it holds is
// cleaned next (see CharClass.cleanAt). A builder made over that array later takes it up again.
const cleanAtOfArray = new WeakMap()

/**
 * A "builder"-style helper class for manipulating character classes represented as an array of
 * pairs of runes [lo, hi], each denoting an inclusive interval.
 *
 * All methods mutate the internal state and return {@code this}, allowing operations to be chained.
 *
 * The array is a list, not a set: appending only merges a range with the last two, and
 * cleanClass() sorts and merges the rest. Go and re2j clean a class once, when it is complete,
 * so a class written as [\pL\pL\pL...] holds every range of \pL once per mention until then:
 * hundreds of megabytes for a few KB of pattern, in a class that ends up as one table, and no
 * limit of the parser sees the list while it grows. Here the list is cleaned whenever it has
 * doubled since it was last clean, so it never holds more than twice the ranges its set took
 * then (or MIN_CLEAN_LENGTH entries), and the cleaning costs a constant factor.
 */
class CharClass {
  // A list shorter than this is not cleaned while it grows. It is more than any single item of
  // a class appends (a case-folded Unicode table comes to about 2,600 entries), so a class of
  // ordinary size is cleaned once, at the end, as before.
  static MIN_CLEAN_LENGTH = 4096

  // Exposed, since useful for debugging CharGroups too.
  static charClassToString(r, len) {
    let result = '['
    for (let i = 0; i < len; i += 2) {
      if (i > 0) {
        result += ' '
      }
      const lo = r[i]
      const hi = r[i + 1]
      if (lo === hi) {
        result += `0x${lo.toString(16)}`
      } else {
        result += `0x${lo.toString(16)}-0x${hi.toString(16)}`
      }
    }
    result += ']'
    return result
  }

  // sortRanges() sorts the first |len| elements of |array|, taken as [lo, hi] pairs, by lo
  // increasing and hi decreasing to break ties (Go: sort.Sort(ranges{rp})). It relies on the
  // runtime's O(n log n) sort instead of a hand-written recursive quicksort, whose recursion
  // depth and comparison count grew linearly and quadratically with adversarial input.
  // Precondition: |len| is even.
  static sortRanges(array, len) {
    const n = len >> 1
    const order = new Array(n)
    for (let i = 0; i < n; i++) {
      order[i] = i
    }
    order.sort((a, b) => array[2 * a] - array[2 * b] || array[2 * b + 1] - array[2 * a + 1])
    const sorted = array.slice(0, len)
    for (let i = 0; i < n; i++) {
      array[2 * i] = sorted[2 * order[i]]
      array[2 * i + 1] = sorted[2 * order[i] + 1]
    }
  }

  /**
   * @param {number[]|Int32Array} [r]
   */
  constructor(r = Utils.emptyInts()) {
    /** @type {number[]|Int32Array} */
    this.r = r // inclusive ranges, pairs of [lo,hi].  r.length is even.
    this.len = r.length // prefix of |r| that is defined.  Even.
    // The length at which the list is cleaned next: twice its length when it was last clean.
    // A list that comes from elsewhere may be anything, so it gets to double once.
    this.cleanAt = cleanAtOfArray.get(r) ?? Math.max(CharClass.MIN_CLEAN_LENGTH, 2 * this.len)
  }

  // Returns the character class as an int array.  Subsequent CharClass
  // operations may mutate this array, so typically this is the last operation
  // performed on a given CharClass instance.
  toArray() {
    if (this.r instanceof Int32Array) {
      return this.len === this.r.length ? this.r : this.r.subarray(0, this.len)
    }

    return new Int32Array(this.len === this.r.length ? this.r : this.r.slice(0, this.len))
  }

  // Returns the character class as a plain array that further CharClass operations can keep
  // appending to, without copying when the class is already backed by one. Used by the parser
  // while a class is being accumulated; toArray() produces the final form.
  //
  // The parser makes a new builder over the array for every alternative it merges in
  // (Parser.mergeCharClass), so the array carries the point of its next cleaning with it.
  toGrowableArray() {
    let array = this.r
    if (Array.isArray(array)) {
      array.length = this.len
    } else {
      array = Array.from(array.subarray(0, this.len))
    }
    cleanAtOfArray.set(array, this.cleanAt)
    return array
  }

  // isClean() reports whether every range in the first |len| elements of |r| begins after the
  // one before it, with a gap. cleanClass() changes nothing in such a list: sorting would move
  // nothing and merging would join nothing.
  static isClean(r, len) {
    for (let i = 2; i < len; i += 2) {
      if (r[i] <= r[i - 2] || r[i] <= r[i - 1] + 1) {
        return false
      }
    }
    return true
  }

  // cleanClass() sorts the ranges (pairs of elements) of this CharClass,
  // merges them, and eliminates duplicates.
  cleanClass() {
    // A list that is clean already is left alone. Most are: the parser cleans a class when it
    // closes it and again when the alternation around it ends (Parser.cleanAlt), and a Unicode
    // table arrives sorted. Go sorts such a list in place for the price of a pass over it;
    // here a sort allocates the order and a copy of the list.
    if (this.len < 4 || CharClass.isClean(this.r, this.len)) {
      return this
    }
    // Sort by lo increasing, hi decreasing to break ties.
    CharClass.sortRanges(this.r, this.len)
    // Merge abutting, overlapping.
    let w = 2 // write index
    for (let i = 2; i < this.len; i += 2) {
      {
        const lo = this.r[i]
        const hi = this.r[i + 1]
        if (lo <= this.r[w - 1] + 1) {
          // merge with previous range
          if (hi > this.r[w - 1]) {
            this.r[w - 1] = hi
          }
          continue
        }
        // new disjoint range
        this.r[w] = lo
        this.r[w + 1] = hi
        w += 2
      }
    }
    this.len = w
    return this
  }

  // appendLiteral() appends the literal |x| to this CharClass.
  appendLiteral(x, flags) {
    return (flags & RE2Flags.FOLD_CASE) !== 0
      ? this.appendFoldedRange(x, x)
      : this.appendRange(x, x)
  }

  // appendRange() appends the range [lo-hi] (inclusive) to this CharClass.
  appendRange(lo, hi) {
    // Expand last range or next to last range if it overlaps or abuts.
    // Checking two ranges helps when appending case-folded
    // alphabets, so that one range can be expanding A-Z and the
    // other expanding a-z.
    if (this.len > 0) {
      for (let i = 2; i <= 4; i += 2) {
        // twice, using i=2, i=4
        if (this.len >= i) {
          const rlo = this.r[this.len - i]
          const rhi = this.r[this.len - i + 1]
          if (lo <= rhi + 1 && rlo <= hi + 1) {
            if (lo < rlo) {
              this.r[this.len - i] = lo
            }
            if (hi > rhi) {
              this.r[this.len - i + 1] = hi
            }
            return this
          }
        }
      }
    }

    if (this.len >= this.cleanAt) {
      // The list has doubled since it was last clean (see the comment on the class).
      this.cleanClass()
      this.cleanAt = Math.max(CharClass.MIN_CLEAN_LENGTH, 2 * this.len)
    }
    this.r[this.len++] = lo
    this.r[this.len++] = hi
    return this
  }

  // appendFoldedRange() appends the range [lo-hi] and its case
  // folding-equivalent runes to this CharClass.
  appendFoldedRange(lo, hi) {
    // Optimizations.
    if (lo <= Unicode.MIN_FOLD && hi >= Unicode.MAX_FOLD) {
      // Range is full: folding can't add more.
      return this.appendRange(lo, hi)
    }
    if (hi < Unicode.MIN_FOLD || lo > Unicode.MAX_FOLD) {
      // Range is outside folding possibilities.
      return this.appendRange(lo, hi)
    }
    if (lo < Unicode.MIN_FOLD) {
      // [lo, minFold-1] needs no folding.
      this.appendRange(lo, Unicode.MIN_FOLD - 1)
      lo = Unicode.MIN_FOLD
    }
    if (hi > Unicode.MAX_FOLD) {
      // [maxFold+1, hi] needs no folding.
      this.appendRange(Unicode.MAX_FOLD + 1, hi)
      hi = Unicode.MAX_FOLD
    }

    // Go and re2j use brute force here: they append every rune of the range and its orbit, one
    // by one. That costs the width of the range, up to 125,000 steps for the six characters of
    // (?i)[B-\x{1e942}], and most of those runes fold to nothing. A class of such ranges took
    // seconds to parse, while it compiles to one instruction that no limit of the parser ever
    // sees.
    //
    // The range is appended once instead, and then the folds of the runes in it that have any,
    // which Unicode.foldOrbits() lists in order. A fold inside the range is already there. The
    // cost is the number of runes with a fold in the range, about 3,000 at most, whatever its
    // width. For a single rune this appends exactly what the loop did, in the same order.
    this.appendRange(lo, hi)
    const { runes, start, partners } = Unicode.foldOrbits()
    // the first rune with a fold that is not below lo
    let i = 0
    let end = runes.length
    while (i < end) {
      const mid = (i + end) >>> 1
      if (runes[mid] < lo) {
        i = mid + 1
      } else {
        end = mid
      }
    }
    for (; i < runes.length && runes[i] <= hi; i++) {
      for (let j = start[i]; j < start[i + 1]; j++) {
        const f = partners[j]
        if (f < lo || f > hi) {
          this.appendRange(f, f)
        }
      }
    }
    return this
  }

  // appendClass() appends the class |x| to this CharClass.
  // It assumes |x| is clean.  Does not mutate |x|.
  appendClass(x) {
    for (let i = 0; i < x.length; i += 2) {
      this.appendRange(x[i], x[i + 1])
    }
    return this
  }

  // appendFoldedClass() appends the case folding of the class |x| to this
  // CharClass.  Does not mutate |x|.
  appendFoldedClass(x) {
    for (let i = 0; i < x.length; i += 2) {
      this.appendFoldedRange(x[i], x[i + 1])
    }
    return this
  }

  // appendNegatedClass() append the negation of the class |x| to this
  // CharClass.  It assumes |x| is clean.  Does not mutate |x|.
  appendNegatedClass(x) {
    let nextLo = 0
    for (let i = 0; i < x.length; i += 2) {
      const lo = x[i]
      const hi = x[i + 1]
      if (nextLo <= lo - 1) {
        this.appendRange(nextLo, lo - 1)
      }
      nextLo = hi + 1
    }
    if (nextLo <= Unicode.MAX_RUNE) {
      this.appendRange(nextLo, Unicode.MAX_RUNE)
    }
    return this
  }

  // appendTable() appends the Unicode range table |table| to this CharClass.
  // Does not mutate |table|.
  appendTable(table) {
    for (let i = 0; i < table.length; ++i) {
      const lo = table.getLo(i)
      const hi = table.getHi(i)
      const stride = table.getStride(i)
      if (stride === 1) {
        this.appendRange(lo, hi)
        continue
      }
      for (let c = lo; c <= hi; c += stride) {
        this.appendRange(c, c)
      }
    }
    return this
  }

  // appendNegatedTable() returns the result of appending the negation of range
  // table |table| to this CharClass.  Does not mutate |table|.
  appendNegatedTable(table) {
    let nextLo = 0
    for (let i = 0; i < table.length; ++i) {
      const lo = table.getLo(i)
      const hi = table.getHi(i)
      const stride = table.getStride(i)
      if (stride === 1) {
        if (nextLo <= lo - 1) {
          this.appendRange(nextLo, lo - 1)
        }
        nextLo = hi + 1
        continue
      }
      for (let c = lo; c <= hi; c += stride) {
        if (nextLo <= c - 1) {
          this.appendRange(nextLo, c - 1)
        }
        nextLo = c + 1
      }
    }
    if (nextLo <= Unicode.MAX_RUNE) {
      this.appendRange(nextLo, Unicode.MAX_RUNE)
    }
    return this
  }

  // appendTableWithSign() calls append{,Negated}Table depending on sign.
  // Does not mutate |table|.
  appendTableWithSign(table, sign) {
    return sign < 0 ? this.appendNegatedTable(table) : this.appendTable(table)
  }

  // negateClass() negates this CharClass, which must already be clean.
  negateClass() {
    let nextLo = 0 // lo end of next class to add
    let w = 0 // write index
    for (let i = 0; i < this.len; i += 2) {
      const lo = this.r[i]
      const hi = this.r[i + 1]
      if (nextLo <= lo - 1) {
        this.r[w] = nextLo
        this.r[w + 1] = lo - 1
        w += 2
      }
      nextLo = hi + 1
    }
    this.len = w
    if (nextLo <= Unicode.MAX_RUNE) {
      this.r[this.len++] = nextLo
      this.r[this.len++] = Unicode.MAX_RUNE
    }
    return this
  }

  // appendClassWithSign() calls appendClass() if sign is +1 or
  // appendNegatedClass if sign is -1.  Does not mutate |x|.
  appendClassWithSign(x, sign) {
    return sign < 0 ? this.appendNegatedClass(x) : this.appendClass(x)
  }

  // appendGroup() appends CharGroup |g| to this CharClass, folding iff
  // |foldCase|.  Does not mutate |g|.
  appendGroup(g, foldCase) {
    let cls = g.cls
    if (foldCase) {
      cls = new CharClass().appendFoldedClass(cls).cleanClass().toArray()
    }
    return this.appendClassWithSign(cls, g.sign)
  }

  toString() {
    return CharClass.charClassToString(this.r, this.len)
  }
}

export { CharClass }
