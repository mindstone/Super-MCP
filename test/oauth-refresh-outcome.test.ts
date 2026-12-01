import { describe, expect, it } from 'vitest';
import { connectorRefreshFetchOutcome } from '../src/auth/refreshOutcome.js';

const notSpent = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'];
const uncertain = ['ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT'];
describe('refresh fetch failure classification', () => {
  it.each(notSpent)('releases an undici fetch failed wrapping %s', code => {
    expect(connectorRefreshFetchOutcome(new TypeError('fetch failed', { cause: Object.assign(new Error(), { code }) }))).toBe('not_dispatched');
  });
  it.each(uncertain)('keeps possible dispatch %s uncertain', code => {
    expect(connectorRefreshFetchOutcome(new TypeError('fetch failed', { cause: { code } }))).toBe('uncertain');
  });
  it('distinguishes an abort before dispatch from one after send, and malformed success', () => {
    const abort = new DOMException('aborted', 'AbortError');
    expect(connectorRefreshFetchOutcome(abort, true)).toBe('not_dispatched');
    expect(connectorRefreshFetchOutcome(abort)).toBe('uncertain');
    expect(connectorRefreshFetchOutcome(new SyntaxError('invalid JSON'))).toBe('uncertain');
  });
});
