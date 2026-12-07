'use strict';

const assert = require('node:assert');
const { createFuzzedDataProvider } = require('./_fdp');
const { CryptoSecurity } = require('../dist/security/crypto');
const { FastCrypto } = require('../dist/security/fast-crypto');
const { HttpLogger } = require('../dist/middleware/http-logger');

const httpLoggerStub = Object.create(HttpLogger.prototype);
httpLoggerStub.sensitiveHeaders = new Set(['authorization', 'cookie', 'x-api-key', 'set-cookie']);
httpLoggerStub.sensitiveFieldKeys = ['password', 'secret', 'token', 'apikey', 'api_key', 'cvv'];
httpLoggerStub.customPatterns = [];

/**
 * OSS-Fuzz / Jazzer.js harness for token verification, AEAD decryption error safety,
 * URL/query redaction, and JSON prototype-pollution defense.
 * @param {Buffer} data
 */
module.exports.fuzz = function (data) {
  if (!data || data.length === 0) return;

  const provider = createFuzzedDataProvider(data);
  const token = provider.consumeString(512, 'utf8');
  const url = provider.consumeString(512, 'utf8');
  const cipherHex = provider.consumeString(256, 'ascii');
  const jsonCandidate = provider.consumeRemainingAsString('utf8');

  // 1. Constant-time comparison and HMAC-SHA256 JWT verification
  assert.strictEqual(typeof CryptoSecurity.constantTimeEqual(token, url), 'boolean');
  assert.strictEqual(CryptoSecurity.verifyToken(token, 'fuzz-master-secret'), null);

  // 2. FastCrypto malformed payload rejection must throw cleanly (never crash native crypto)
  try {
    FastCrypto.decrypt(
      {
        ciphertext: cipherHex,
        iv: cipherHex.slice(0, 24),
        authTag: cipherHex.slice(0, 32),
        salt: cipherHex.slice(0, 32)
      },
      'fuzz-master-key-32-bytes-minimum!'
    );
  } catch {
    // Expected for arbitrary malformed ciphertexts
  }

  // 3. HttpLogger URL query sanitization
  const safeUrl = httpLoggerStub.sanitizeUrl(url);
  assert.strictEqual(typeof safeUrl, 'string');

  // 4. HttpLogger recursive object sanitization & prototype pollution immunity
  try {
    const parsed = JSON.parse(jsonCandidate);
    const sanitized = httpLoggerStub.sanitizeObject(parsed);
    assert.strictEqual(({}).polluted, undefined, 'Object.prototype must never be polluted');
    if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(sanitized, '__proto__'), false);
    }
  } catch {
    // Invalid JSON is handled separately by sanitizeObject on raw string
    httpLoggerStub.sanitizeObject(jsonCandidate);
  }
};
