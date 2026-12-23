import { Utils } from './Utils.js'
import { Unicode } from './Unicode.js'

/**
 * MachineInput abstracts different representations of the input text supplied to the Machine. It
 * provides one-character lookahead.
 */
class MachineInputBase {
  static EOF() {
    return -1 << 3
  }

  constructor() {
    this.start = 0
    this.end = 0
    // Where the text around the input ends: context() looks at the character at |end| when
    // there is one. It is |end| unless the input is the beginning of a longer text (RE2 keeps
    // the same two things apart as "text" and "context").
    this.contextEnd = 0
  }

  // can we look ahead without losing info?
  canCheckPrefix() {
    return true
  }

  // Returns the end position in the same units as step(), relative to the start of the input
  // like every position the engines use.
  endPos() {
    return this.end - this.start
  }

  indexOfString() {
    return -1
  }

  indexOfAnyString() {
    return -1
  }

  // Helper for the exact-literal fast-path execution router
  prefixLength() {
    return 0
  }
}

// An implementation of MachineInput for UTF-8 byte arrays.
// |pos| and |width| are byte indices.
class MachineUTF8Input extends MachineInputBase {
  // step() result for an invalid byte: U+FFFD (Go's utf8.RuneError) with width 1.
  static RUNE_ERROR_STEP = (Unicode.RUNE_ERROR << 3) | 1

  constructor(bytes, start = 0, end = bytes.length, contextEnd = end) {
    super()
    Utils.checkLength(end)
    this.bytes = bytes
    this.start = start
    this.end = end
    this.contextEnd = contextEnd
  }

  // The position at or after |pos| where the string of |prefilter| first occurs, or -1.
  indexOfString(prefilter, pos) {
    const target = prefilter.bytes
    if (target.length === 0) return pos

    // Reuse the high-speed indexOf method already implemented below
    const idx = this.indexOf(this.bytes, target, this.start + pos)
    return idx !== -1 && idx <= this.end - target.length ? idx - this.start : -1
  }

  // Executes a high-speed, single - pass search for multiple literal strings
  // simultaneously using an Aho-Corasick automaton.
  //
  // Returns a position at or after |pos| such that one of the strings of |prefilter| occurs
  // at or after it (it need not be where that string begins), or -1 if none occurs.
  indexOfAnyString(prefilter, pos) {
    const automaton = prefilter.automaton8()
    const end = automaton.searchUTF8(this.bytes, this.start + pos, this.end)
    // the string that ends at |end| begins at most the longest of them before it
    return end < 0 ? -1 : Math.max(pos, end - automaton.maxLength - this.start)
  }

  // Returns the rune at the specified index; the units are
  // unspecified, but could be UTF-8 byte, UTF-16 char, or rune
  // indices.  Returns the width (in the same units) of the rune in
  // the lower 3 bits, and the rune (Unicode code point) in the high
  // bits.  Never negative, except for EOF which is represented as -1
  // << 3 | 0.
  //
  // Decoding follows Go's utf8.DecodeRune exactly: only the shortest encoding of a code point
  // below U+110000 that is not a surrogate is accepted. Any other byte (overlong forms,
  // surrogates, values above U+10FFFF, stray continuation or lead bytes, a bad continuation
  // byte or a sequence truncated by the end of the input) decodes as U+FFFD with width 1, so
  // the engines never see runes outside the Unicode range and invalid input cannot be read as
  // a different character than a validating decoder would produce.
  step(pos) {
    pos += this.start
    if (pos >= this.end) {
      return MachineInputBase.EOF()
    }

    const c = this.bytes[pos] & 0xff
    if (c < 0x80) {
      return (c << 3) | 1
    }

    // Size of the sequence and the accepted range of its second byte, by lead byte
    // (Go: utf8.first and utf8.acceptRanges).
    let size
    let rune
    let lo = 0x80
    let hi = 0xbf
    if (c >= 0xc2 && c <= 0xdf) {
      size = 2
      rune = c & 0x1f
    } else if (c >= 0xe0 && c <= 0xef) {
      size = 3
      rune = c & 0x0f
      if (c === 0xe0) {
        lo = 0xa0 // rejects overlong 3-byte forms
      } else if (c === 0xed) {
        hi = 0x9f // rejects surrogates U+D800..U+DFFF
      }
    } else if (c >= 0xf0 && c <= 0xf4) {
      size = 4
      rune = c & 0x07
      if (c === 0xf0) {
        lo = 0x90 // rejects overlong 4-byte forms
      } else if (c === 0xf4) {
        hi = 0x8f // rejects values above U+10FFFF
      }
    } else {
      return MachineUTF8Input.RUNE_ERROR_STEP
    }

    if (pos + size > this.end) {
      return MachineUTF8Input.RUNE_ERROR_STEP
    }
    const c1 = this.bytes[pos + 1] & 0xff
    if (c1 < lo || c1 > hi) {
      return MachineUTF8Input.RUNE_ERROR_STEP
    }
    rune = (rune << 6) | (c1 & 0x3f)
    if (size > 2) {
      const c2 = this.bytes[pos + 2] & 0xff
      if ((c2 & 0xc0) !== 0x80) {
        return MachineUTF8Input.RUNE_ERROR_STEP
      }
      rune = (rune << 6) | (c2 & 0x3f)
      if (size > 3) {
        const c3 = this.bytes[pos + 3] & 0xff
        if ((c3 & 0xc0) !== 0x80) {
          return MachineUTF8Input.RUNE_ERROR_STEP
        }
        rune = (rune << 6) | (c3 & 0x3f)
      }
    }
    return (rune << 3) | size
  }

  // Returns the index relative to |pos| at which |re2.prefix| is found
  // in this input stream, or a negative value if not found.
  index(re2, pos) {
    pos += this.start
    const i = this.indexOf(this.bytes, re2.prefixUTF8, pos)
    return i < 0 ? i : i - pos
  }

  // Returns a bitmask of EMPTY_* flags.
  context(pos) {
    pos += this.start
    let r1 = -1
    if (pos > this.start && pos <= this.end) {
      // The rune before pos, decoded like Go's utf8.DecodeLastRune.
      let start = pos - 1
      r1 = this.bytes[start--] & 0xff
      if (r1 >= 128) {
        let lim = pos - 4
        if (lim < this.start) {
          lim = this.start
        }
        while (start >= lim && (this.bytes[start] & 192) === 128) {
          start--
        }

        if (start < this.start) {
          start = this.start
        }
        const r = this.step(start - this.start)
        // The rune must end exactly at pos; otherwise the byte before pos is invalid (e.g. a
        // truncated sequence after an ASCII character) and decodes as U+FFFD.
        r1 = start + (r & 7) === pos ? r >> 3 : Unicode.RUNE_ERROR
      }
    }
    let r2 = -1
    if (pos < this.end) {
      r2 = this.step(pos - this.start) >> 3
    } else if (pos < this.contextEnd) {
      // Past the input but inside the text around it. Only an ASCII byte can be a word
      // character or a newline, which is all that the context is about.
      const b = this.bytes[pos] & 0xff
      r2 = b < 0x80 ? b : Unicode.RUNE_ERROR
    }
    return Utils.emptyOpContext(r1, r2)
  }

  // Returns the index of the first occurrence of array |target| within
  // array |source| after |fromIndex|, or -1 if not found.
  indexOf(source, target, fromIndex = 0) {
    let targetLength = target.length
    if (targetLength === 0) {
      return fromIndex <= this.end ? fromIndex : -1
    }

    const firstByte = target[0]
    let limit = this.end - targetLength
    // Feature detection: Native TypedArray indexOf (ES2015)
    const hasNativeIndexOf = typeof source.indexOf === 'function'

    let i = fromIndex
    while (i <= limit) {
      // Fast-forward to the first matching byte using C++ bindings if available
      if (hasNativeIndexOf) {
        i = source.indexOf(firstByte, i)
        if (i === -1 || i > limit) return -1
      } else {
        // Fallback: Manual loop
        while (i <= limit && source[i] !== firstByte) i++
        if (i > limit) return -1
      }

      // First byte matches, verify the rest of the target sequence
      let match = true
      for (let j = 1; j < targetLength; j++) {
        if (source[i + j] !== target[j]) {
          match = false
          break
        }
      }

      if (match) {
        return i
      }
      i++
    }

    return -1
  }

  prefixLength(re2) {
    return re2.prefixUTF8.length
  }
}

// |pos| and |width| are in JS "char" units.
class MachineUTF16Input extends MachineInputBase {
  constructor(charSequence, start = 0, end = charSequence.length, contextEnd = end) {
    super()
    this.charSequence = charSequence
    this.start = start
    this.end = end
    this.contextEnd = contextEnd
  }

  // The position at or after |pos| where the string of |prefilter| first occurs, or -1.
  indexOfString(prefilter, pos) {
    const idx = this.charSequence.indexOf(prefilter.str, this.start + pos)
    return idx !== -1 && idx <= this.end - prefilter.str.length ? idx - this.start : -1
  }

  // Executes a high-speed, single - pass search for multiple literal strings
  // simultaneously using an Aho-Corasick automaton.
  //
  // Returns a position at or after |pos| such that one of the strings of |prefilter| occurs
  // at or after it (it need not be where that string begins), or -1 if none occurs.
  indexOfAnyString(prefilter, pos) {
    const automaton = prefilter.automaton16()
    const end = automaton.searchUTF16(this.charSequence, this.start + pos, this.end)
    return end < 0 ? -1 : Math.max(pos, end - automaton.maxLength - this.start)
  }

  // Returns the rune at the specified index; the units are
  // unspecified, but could be UTF-8 byte, UTF-16 char, or rune
  // indices.  Returns the width (in the same units) of the rune in
  // the lower 3 bits, and the rune (Unicode code point) in the high
  // bits.  Never negative, except for EOF which is represented as -1
  // << 3 | 0.
  step(pos) {
    pos += this.start
    if (pos >= this.end) {
      return MachineInputBase.EOF()
    }

    const c1 = this.charSequence.charCodeAt(pos)

    // Fast path: standard BMP character (not a high surrogate)
    if (c1 < Unicode.MIN_HIGH_SURROGATE || c1 > Unicode.MAX_HIGH_SURROGATE || pos + 1 >= this.end) {
      return (c1 << 3) | 1
    }

    // Slow path: Calculate surrogate pair manually
    const c2 = this.charSequence.charCodeAt(pos + 1)
    if (c2 >= Unicode.MIN_LOW_SURROGATE && c2 <= Unicode.MAX_LOW_SURROGATE) {
      const rune =
        (c1 - Unicode.MIN_HIGH_SURROGATE) * 0x400 +
        (c2 - Unicode.MIN_LOW_SURROGATE) +
        Unicode.MIN_SUPPLEMENTARY_CODE_POINT
      return (rune << 3) | 2
    }

    // Invalid surrogate pair fallback
    return (c1 << 3) | 1
  }

  // Returns the index relative to |pos| at which |re2.prefix| is found
  // in this input stream, or a negative value if not found.
  index(re2, pos) {
    pos += this.start
    const i = this.charSequence.indexOf(re2.prefix, pos)

    if (i < 0 || i > this.end - re2.prefix.length) {
      return -1
    }

    return i - pos
  }

  // Returns a bitmask of EMPTY_* flags.
  context(pos) {
    pos += this.start

    // We only care about ASCII word runes and newlines for context boundaries
    const r1 = pos > this.start && pos <= this.end ? this.charSequence.charCodeAt(pos - 1) : -1
    const r2 = pos < this.contextEnd ? this.charSequence.charCodeAt(pos) : -1

    return Utils.emptyOpContext(r1, r2)
  }

  prefixLength(re2) {
    return re2.prefix.length
  }
}

class MachineInput {
  // |contextEnd| is where the text around the input ends, when the input stops before it
  // (see MachineInputBase).
  static fromUTF8(bytes, start = 0, end = bytes.length, contextEnd = end) {
    return new MachineUTF8Input(Utils.toBytes(bytes), start, end, contextEnd)
  }

  static fromUTF16(charSequence, start = 0, end = void 0, contextEnd = void 0) {
    Utils.checkStringInput(charSequence)
    charSequence = Utils.toText(charSequence)
    end = end ?? charSequence.length
    return new MachineUTF16Input(charSequence, start, end, contextEnd ?? end)
  }
}

export { MachineInputBase, MachineInput }
