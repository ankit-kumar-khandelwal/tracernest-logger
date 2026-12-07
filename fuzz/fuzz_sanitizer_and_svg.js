'use strict';

const assert = require('node:assert');
const { createFuzzedDataProvider } = require('./_fdp');
const { Sanitizer } = require('../dist/security/sanitizer');
const { sanitizeSvg } = require('../dist/ui/dashboard-html');

/**
 * OSS-Fuzz / Jazzer.js harness for PII redaction, ANSI-to-HTML sanitization, and SVG XSS guard.
 * @param {Buffer} data
 */
module.exports.fuzz = function (data) {
  if (!data || data.length === 0) return;

  const provider = createFuzzedDataProvider(data);
  const input = provider.consumeString(2048, 'utf8');
  const svgInput = provider.consumeRemainingAsString('utf8') || input;

  const stripped = Sanitizer.stripAnsi(input);
  assert.strictEqual(typeof stripped, 'string');

  const redacted = Sanitizer.redactSensitive(input);
  assert.strictEqual(typeof redacted, 'string');

  const escaped = Sanitizer.escapeHtml(input);
  assert.strictEqual(escaped.includes('<'), false, 'escapeHtml must neutralize raw <');
  assert.strictEqual(escaped.includes('>'), false, 'escapeHtml must neutralize raw >');

  const safeHtml = Sanitizer.ansiToSafeHtml(input);
  assert.strictEqual(/<script\b/i.test(safeHtml), false, 'ansiToSafeHtml must never emit <script');

  const cleanedSvg = sanitizeSvg(svgInput);
  assert.strictEqual(typeof cleanedSvg, 'string');
  if (cleanedSvg.length > 0) {
    assert.strictEqual(/<script\b/i.test(cleanedSvg), false, 'sanitizeSvg must block <script');
    assert.strictEqual(/<foreignObject\b/i.test(cleanedSvg), false, 'sanitizeSvg must block <foreignObject');
  }
};
