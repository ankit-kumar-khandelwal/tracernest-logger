'use strict';

const assert = require('node:assert');
const { createFuzzedDataProvider } = require('./_fdp');
const { TraceContextManager } = require('../dist/core/trace-context');
const { cleanIp, isTrustedProxy, extractClientIp } = require('../dist/security/client-ip');

const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;

/**
 * OSS-Fuzz / Jazzer.js harness for W3C Trace Context parsers and proxy/IP extraction.
 * @param {Buffer} data
 */
module.exports.fuzz = function (data) {
  if (!data || data.length === 0) return;

  const provider = createFuzzedDataProvider(data);
  const traceparent = provider.consumeString(160, 'utf8');
  const tracestate = provider.consumeString(512, 'utf8');
  const baggage = provider.consumeString(1024, 'utf8');
  const remoteIp = provider.consumeString(128, 'utf8');
  const forwarded = provider.consumeRemainingAsString('utf8');

  const parsedTp = TraceContextManager.parseTraceparent(traceparent);
  if (parsedTp) {
    assert.notStrictEqual(parsedTp.version, 'ff');
    assert.notStrictEqual(parsedTp.traceId, '00000000000000000000000000000000');
    assert.notStrictEqual(parsedTp.parentSpanId, '0000000000000000');
  }

  const parsedTs = TraceContextManager.parseTracestate(tracestate);
  if (parsedTs !== undefined) {
    assert.ok(parsedTs.length <= 512, 'tracestate must respect 512-char bound');
    assert.strictEqual(CONTROL_CHAR_RE.test(parsedTs), false, 'tracestate must reject control chars');
  }

  const parsedBag = TraceContextManager.parseBaggage(baggage);
  if (parsedBag) {
    assert.strictEqual(Object.prototype.hasOwnProperty.call(parsedBag, '__proto__'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(parsedBag, 'constructor'), false);
  }

  const ctx = TraceContextManager.extractFromHeaders({
    traceparent,
    tracestate,
    baggage
  });
  assert.strictEqual(typeof ctx.traceId, 'string');
  assert.strictEqual(typeof ctx.spanId, 'string');

  const injected = TraceContextManager.injectHeaders({}, ctx);
  assert.strictEqual(typeof injected.traceparent, 'string');

  assert.strictEqual(typeof cleanIp(remoteIp), 'string');
  assert.strictEqual(typeof isTrustedProxy(remoteIp, ['10.0.0.0/8', 'loopback']), 'boolean');

  const mockReq = {
    socket: { remoteAddress: remoteIp || '127.0.0.1' },
    headers: {
      'x-forwarded-for': forwarded,
      'x-real-ip': remoteIp
    }
  };
  const extracted = extractClientIp(mockReq, 'private');
  assert.strictEqual(typeof extracted, 'string');
};
