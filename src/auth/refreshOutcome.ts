/** Fetch only exposes definite pre-connect failures; an ordinary abort may have sent bytes. */
export function connectorRefreshFetchOutcome(error: unknown, beforeDispatch = false): 'not_dispatched' | 'uncertain' {
  const failure = error as { code?: string; cause?: unknown } | null;
  if (beforeDispatch) return 'not_dispatched';
  if (failure?.cause) return connectorRefreshFetchOutcome(failure.cause);
  return /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|ERR_TLS_.*|ERR_SSL_.*|CERT_.*|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)$/.test(failure?.code ?? '')
    ? 'not_dispatched' : 'uncertain';
}
