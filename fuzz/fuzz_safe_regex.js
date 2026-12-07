'use strict';

const assert = require('node:assert');
const { createFuzzedDataProvider } = require('./_fdp');
const { SafeRegex } = require('../dist/security/safe-regex');
const { HttpLogger } = require('../dist/middleware/http-logger');

const httpLoggerStub = Object.create(HttpLogger.prototype);
httpLoggerStub.sensitiveHeaders = new Set(['authorization', 'cookie', 'x-api-key']);
httpLoggerStub.sensitiveFieldKeys = ['password', 'secret', 'token', 'apikey', 'api_key'];
httpLoggerStub.customPatterns = [];

/**
 * OSS-Fuzz / Jazzer.js harness for SafeRegex Thompson NFA compiler and HttpLogger linear glob matcher.
 * @param {Buffer} data
 */
module.exports.fuzz = function (data) {
  if (!data || data.length === 0) return;

  const provider = createFuzzedDataProvider(data);
  const pattern = provider.consumeString(160, 'utf8');
  const flags = provider.consumeBoolean() ? 'i' : '';
  const candidate = provider.consumeRemainingAsString('utf8');

  const safeCheck = SafeRegex.isSafe(pattern);
  const compiled = SafeRegex.safeCompile(pattern, flags);

  if (!safeCheck) {
    assert.strictEqual(compiled, null, 'Unsafe pattern must never compile');
  }

  if (compiled) {
    const startNs = process.hrtime.bigint();
    const matched = SafeRegex.test(compiled, candidate);
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    assert.strictEqual(typeof matched, 'boolean');
    assert.ok(elapsedMs < 250, `SafeRegex evaluation exceeded 250ms (${elapsedMs.toFixed(2)}ms)`);
  }

  // Exercise HttpLogger's linear-time route glob matcher against fuzzed glob/path pairs
  const globMatched = httpLoggerStub.matchGlobLinear(pattern.slice(0, 512), candidate.slice(0, 2048));
  assert.strictEqual(typeof globMatched, 'boolean');
};
