import { Codepoint } from './Codepoint.js'
import { UnicodeTables } from './UnicodeTables.js'
// The index returned by Unicode.foldOrbits(), built on first use.
let foldOrbits = null

/**
 * Utilities for dealing with Unicode better than JS does.
 */
class Unicode {
  // The highest legal rune value.
  static MAX_RUNE = 0x10ffff
  // The "error" rune U+FFFD, which invalid UTF-8 input decodes to (Go: utf8.RuneError).
  static RUNE_ERROR = 0xfffd

  // Reports whether a literal rune cannot be located by a plain string or byte search for its
  // encoding: U+FFFD, which invalid UTF-8 decodes to without containing its encoding, and
  // surrogate code points, whose code unit may sit inside a surrogate pair that the engines
  // read as one rune. Prefix and prefilter searches must not rely on such runes.
  static isUnsearchable(r) {
    return (
      r === Unicode.RUNE_ERROR ||
      (r >= Unicode.MIN_HIGH_SURROGATE && r <= Unicode.MAX_LOW_SURROGATE)
    )
  }
  // The highest legal ASCII value.
  static MAX_ASCII = 0x7f
  // The highest legal Latin-1 value.
  static MAX_LATIN1 = 0xff
  // The highest legal Basic Multilingual Plane (BMP) value.
  static MAX_BMP = 0xffff
  // Minimum and maximum runes involved in folding.
  // Checked during test.
  static MIN_FOLD = 0x0041
  static MAX_FOLD = 0x1e943

  static MIN_HIGH_SURROGATE = 0xd800
  static MAX_HIGH_SURROGATE = 0xdbff
  static MIN_LOW_SURROGATE = 0xdc00
  static MAX_LOW_SURROGATE = 0xdfff
  static MIN_SUPPLEMENTARY_CODE_POINT = 0x10000

  // is32 uses binary search to test whether rune is in the specified
  // slice of 32-bit ranges.
  static is32(ranges, r) {
    // binary search over ranges
    let lo = 0
    let hi = ranges.length
    while (lo < hi) {
      const m = lo + Math.floor((hi - lo) / 2)

      const rlo = ranges.getLo(m)
      const rhi = ranges.getHi(m)
      if (rlo <= r && r <= rhi) {
        const stride = ranges.getStride(m)
        return (r - rlo) % stride === 0
      }
      if (r < rlo) {
        hi = m
      } else {
        lo = m + 1
      }
    }
    return false
  }

  // is tests whether rune is in the specified table of ranges.
  static is(ranges, r) {
    // Fast path for Latin-1 characters using linear search.
    if (r <= Unicode.MAX_LATIN1) {
      for (let i = 0; i < ranges.length; i++) {
        const rhi = ranges.getHi(i)
        if (r > rhi) {
          continue
        }

        const rlo = ranges.getLo(i)
        if (r < rlo) {
          return false
        }

        const stride = ranges.getStride(i)
        return (r - rlo) % stride === 0
      }
      return false
    }

    // Fallback to binary search for runes outside Latin-1
    return ranges.length > 0 && r >= ranges.getLo(0) && Unicode.is32(ranges, r)
  }

  // isPrint reports whether the rune is printable (Unicode L/M/N/P/S or ' ').
  static isPrint(r) {
    if (r <= Unicode.MAX_LATIN1) {
      return (r >= 0x20 && r < Unicode.MAX_ASCII) || (r >= 0xa1 && r !== 0xad)
    }
    return Unicode.is(UnicodeTables.Print, r)
  }

  // simpleFold iterates over Unicode code points equivalent under
  // the Unicode-defined simple case folding.  Among the code points
  // equivalent to rune (including rune itself), SimpleFold returns the
  // smallest r >= rune if one exists, or else the smallest r >= 0.
  //
  // For example:
  //      SimpleFold('A') = 'a'
  //      SimpleFold('a') = 'A'
  //
  //      SimpleFold('K') = 'k'
  //      SimpleFold('k') = '\u212A' (Kelvin symbol, K)
  //      SimpleFold('\u212A') = 'K'
  //
  //      SimpleFold('1') = '1'
  //
  // Derived from Go's unicode.SimpleFold.
  //
  static simpleFold(r) {
    // Consult caseOrbit table for special cases.
    if (UnicodeTables.CASE_ORBIT.has(r)) {
      return UnicodeTables.CASE_ORBIT.get(r)
    }

    // ASCII letters fold to their other case through static tables (Go: asciiFold). K, k, S and s
    // are in the table above, as their orbits include the Kelvin sign and the long s.
    if (r <= Unicode.MAX_ASCII) {
      const l = Codepoint.toLowerCase(r)
      return l !== r ? l : Codepoint.toUpperCase(r)
    }

    // The generated table holds every other case-folding pair, so the rune folds only to itself.
    // Like Go, which uses only its own tables, the JS runtime's case mapping (and its Unicode
    // version) never decides a fold.
    return r
  }

  // foldOrbits returns the runes that simpleFold maps to another rune, with the rest of the
  // orbit of each:
  //   runes     those runes, in ascending order
  //   partners  the other members of the orbit of runes[i], in simpleFold order, at
  //             partners[start[i]] up to partners[start[i + 1] - 1]
  //
  // There are about 3,000 such runes among the 125,000 between MIN_FOLD and MAX_FOLD. Code that
  // folds a range goes through this index rather than through every rune of the range (see
  // CharClass.appendFoldedRange). It is built on first use from what simpleFold itself answers,
  // so the two cannot disagree: a rune folds to another one only if it is in the orbit table or
  // is an ASCII letter.
  static foldOrbits() {
    if (foldOrbits === null) {
      const candidates = Array.from(UnicodeTables.CASE_ORBIT.keys())
      for (let r = 0; r <= Unicode.MAX_ASCII; r++) {
        if (!UnicodeTables.CASE_ORBIT.has(r)) {
          candidates.push(r)
        }
      }
      const runes = candidates.filter((r) => Unicode.simpleFold(r) !== r).sort((a, b) => a - b)
      const start = new Int32Array(runes.length + 1)
      const partners = []
      for (let i = 0; i < runes.length; i++) {
        start[i] = partners.length
        for (let f = Unicode.simpleFold(runes[i]); f !== runes[i]; f = Unicode.simpleFold(f)) {
          partners.push(f)
        }
      }
      start[runes.length] = partners.length
      foldOrbits = { runes: Int32Array.from(runes), start, partners: Int32Array.from(partners) }
    }
    return foldOrbits
  }

  // equalsIgnoreCase performs case-insensitive equality comparison
  // on the given runes |r1| and |r2|, with special consideration
  // for the likely scenario where both runes are ASCII characters.
  // If non-ASCII, Unicode case folding will be performed on |r1|
  // to compare it to |r2|.
  // -1 is interpreted as the end-of-file mark.
  static equalsIgnoreCase(r1, r2) {
    // Runes already match
    if (r1 === r2) {
      return true
    }

    // Safely fail if either is EOF (and they didn't explicitly match above)
    if (r1 < 0 || r2 < 0) {
      return false
    }

    // Fast path for the common case where both runes are ASCII characters.
    // Coerces both runes to lowercase if applicable.
    if (r1 <= Unicode.MAX_ASCII && r2 <= Unicode.MAX_ASCII) {
      // 65 is 'A', 90 is 'Z'
      if (65 <= r1 && r1 <= 90) {
        r1 |= 0x20
      }
      // 65 is 'A', 90 is 'Z'
      if (65 <= r2 && r2 <= 90) {
        r2 |= 0x20
      }

      return r1 === r2
    }

    // Fall back to full Unicode case folding otherwise.
    // Invariant: r1 must be non-negative
    for (let r = Unicode.simpleFold(r1); r !== r1; r = Unicode.simpleFold(r)) {
      if (r === r2) {
        return true
      }
    }

    return false
  }
}

export { Unicode }
