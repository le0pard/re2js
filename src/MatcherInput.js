import { Utils } from './Utils.js'
import { createEnum } from './helpers.js'

/**
 * Abstract the representations of input text supplied to Matcher.
 */
class MatcherInputBase {
  static Encoding = createEnum(['UTF_16', 'UTF_8'])

  getEncoding() {
    throw Error('not implemented')
  }

  /** @returns {string} */
  asCharSequence() {
    throw Error('not implemented')
  }

  /** @returns {Uint8Array|number[]|null} */
  asBytes() {
    throw Error('not implemented')
  }

  /** @returns {string|Uint8Array|number[]|null} the input as it was given */
  asGiven() {
    throw Error('not implemented')
  }

  /** @returns {number} */
  length() {
    throw Error('not implemented')
  }

  /**
   *
   * @returns {boolean}
   */
  isUTF8Encoding() {
    return this.getEncoding() === MatcherInputBase.Encoding.UTF_8
  }

  /**
   *
   * @returns {boolean}
   */
  isUTF16Encoding() {
    return this.getEncoding() === MatcherInputBase.Encoding.UTF_16
  }
}

class Utf8MatcherInput extends MatcherInputBase {
  /** @param {Uint8Array|number[]|null} bytes */
  constructor(bytes = null) {
    super()
    // What the caller gave: handed back where the input is handed back (a replacer function)
    this.given = bytes
    // A plain array of numbers is read once, here: every search of a Matcher gets the bytes
    /** @type {Uint8Array|null} */
    this.bytes = Utils.toBytes(bytes)
    if (this.bytes !== null) {
      Utils.checkLength(this.bytes.length)
    }
  }

  /** @returns {Uint8Array|number[]|null} the byte array as it was given */
  asGiven() {
    return this.given
  }

  getEncoding() {
    return MatcherInputBase.Encoding.UTF_8
  }
  /**
   *
   * @returns {string}
   */
  asCharSequence() {
    return Utils.utf8ByteArrayToString(this.bytes)
  }

  /**
   *
   * @returns {Uint8Array|null} the bytes that are searched
   */
  asBytes() {
    return this.bytes
  }

  /**
   *
   * @returns {number}
   */
  length() {
    return this.bytes.length
  }
}

class Utf16MatcherInput extends MatcherInputBase {
  /** @param {string|null} charSequence */
  constructor(charSequence = null) {
    super()
    this.charSequence = charSequence
  }

  /** @returns {string|null} */
  asGiven() {
    return this.charSequence
  }

  getEncoding() {
    return MatcherInputBase.Encoding.UTF_16
  }

  /**
   *
   * @returns {string}
   */
  asCharSequence() {
    return this.charSequence
  }

  /**
   *
   * @returns {number[]}
   */
  asBytes() {
    return Utils.stringToUtf8ByteArray(this.charSequence.toString())
  }

  /**
   *
   * @returns {number}
   */
  length() {
    return this.charSequence.length
  }
}

class MatcherInput {
  /**
   * Return the MatcherInput for UTF_16 encoding.
   * @returns {Utf16MatcherInput}
   */
  static utf16(charSequence) {
    Utils.checkStringInput(charSequence)
    return new Utf16MatcherInput(Utils.toText(charSequence))
  }

  /**
   * Return the MatcherInput for UTF_8 encoding.
   * @returns {Utf8MatcherInput}
   */
  static utf8(input) {
    Utils.checkInput(input)
    if (Utils.isByteArray(input)) {
      return new Utf8MatcherInput(input)
    }

    return new Utf8MatcherInput(Utils.stringToUtf8ByteArray(Utils.toText(input)))
  }
}

export { MatcherInput, MatcherInputBase }
