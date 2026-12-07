'use strict';

let NativeFuzzedDataProvider = null;
try {
  ({ FuzzedDataProvider: NativeFuzzedDataProvider } = require('@jazzer.js/core'));
} catch {
  // Optional in standalone regression mode; falls back to built-in Buffer reader.
}

class FallbackFuzzedDataProvider {
  constructor(data) {
    this._buf = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
    this._offset = 0;
  }

  get remainingBytes() {
    return Math.max(0, this._buf.length - this._offset);
  }

  consumeBoolean() {
    if (this._offset >= this._buf.length) return false;
    return (this._buf[this._offset++] & 1) === 1;
  }

  consumeIntegralInRange(min, max) {
    if (min >= max) return min;
    const span = max - min + 1;
    let val = 0;
    for (let i = 0; i < 4 && this._offset < this._buf.length; i++) {
      val = (val * 256 + this._buf[this._offset++]) >>> 0;
    }
    return min + (val % span);
  }

  consumeString(maxLength = 1024, encoding = 'utf8') {
    if (this._offset >= this._buf.length || maxLength <= 0) return '';
    const avail = Math.min(maxLength, this._buf.length - this._offset);
    const slice = this._buf.subarray(this._offset, this._offset + avail);
    this._offset += avail;
    return slice.toString(encoding === 'ascii' ? 'latin1' : 'utf8');
  }

  consumeRemainingAsString(encoding = 'utf8') {
    if (this._offset >= this._buf.length) return '';
    const slice = this._buf.subarray(this._offset);
    this._offset = this._buf.length;
    return slice.toString(encoding === 'ascii' ? 'latin1' : 'utf8');
  }
}

function createFuzzedDataProvider(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
  if (NativeFuzzedDataProvider) {
    return new NativeFuzzedDataProvider(buf);
  }
  return new FallbackFuzzedDataProvider(buf);
}

module.exports = { createFuzzedDataProvider };
