const crypto = require('crypto');

function base64urlJSON(value) {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
}

function bearerMatches(header, expected) {
  if (typeof header !== 'string' || !expected || !header.startsWith('Bearer ')) return false;
  const provided = header.slice('Bearer '.length);
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) return false;
  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

function createFederationAuthenticator(options = {}) {
  const serviceToken = options.serviceToken ?? process.env.ORGPULSE_FEDERATION_SERVICE_TOKEN;
  const jwksUrl = options.jwksUrl ?? process.env.ORGPULSE_FEDERATION_JWKS_URL;
  const audience = options.audience ?? process.env.ORGPULSE_FEDERATION_AUDIENCE;
  const issuer = options.issuer ?? process.env.ORGPULSE_FEDERATION_ISSUER ?? 'orgpulse';
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const cacheTTL = options.cacheTTL ?? 5 * 60 * 1000;
  const jwksTimeout = options.jwksTimeout ?? 10_000;
  let cachedKeys = null;
  let cacheExpiresAt = 0;
  let keysRequest = null;

  async function getKeys(forceRefresh = false) {
    if (!forceRefresh && cachedKeys && now() < cacheExpiresAt) return cachedKeys;
    if (keysRequest) return keysRequest;
    if (!jwksUrl) throw new Error('federation JWKS URL is not configured');
    keysRequest = (async function() {
      const response = await fetchImpl(jwksUrl, { signal: AbortSignal.timeout(jwksTimeout) });
      if (!response.ok) throw new Error(`federation JWKS returned ${response.status}`);
      const payload = await response.json();
      if (!Array.isArray(payload.keys)) throw new Error('federation JWKS is invalid');
      cachedKeys = payload.keys;
      cacheExpiresAt = now() + cacheTTL;
      return cachedKeys;
    })();
    try {
      return await keysRequest;
    } finally {
      keysRequest = null;
    }
  }

  async function verifyDelegation(token) {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('invalid federation delegation');
    const header = base64urlJSON(parts[0]);
    const claims = base64urlJSON(parts[1]);
    if (header.alg !== 'EdDSA' || !header.kid) throw new Error('unsupported federation delegation');
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience || claims.iss !== issuer || !audiences.includes(audience) ||
        !Array.isArray(claims.scope) || !claims.scope.includes('dashboard:view')) {
      throw new Error('federation delegation claims are invalid');
    }
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= now()) throw new Error('federation delegation expired');
    if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf * 1000 > now())) {
      throw new Error('federation delegation is not yet valid');
    }
    if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('federation delegation subject is missing');

    let keys = await getKeys();
    let jwk = keys.find(key => key.kid === header.kid && key.kty === 'OKP' && key.crv === 'Ed25519');
    if (!jwk) {
      keys = await getKeys(true);
      jwk = keys.find(key => key.kid === header.kid && key.kty === 'OKP' && key.crv === 'Ed25519');
    }
    if (!jwk) throw new Error('federation signing key is unavailable');
    const signature = Buffer.from(parts[2], 'base64url');
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    if (!crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), key, signature)) {
      throw new Error('federation delegation signature is invalid');
    }
    return claims;
  }

  return async function federationAuthenticator(req, res, next) {
    const delegation = req.headers['x-orgpulse-delegation'];
    if (!delegation) return next();
    if (!bearerMatches(req.headers.authorization, serviceToken)) {
      return res.status(401).json({ error: 'Invalid federation service credential' });
    }
    try {
      req.federationIdentity = await verifyDelegation(delegation);
      req.authMethod = 'federation';
      req.federationScopes = req.federationIdentity.scope;
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        return res.status(403).json({ error: 'Federation delegations are read-only' });
      }
      return next();
    } catch (err) {
      console.warn(`[federation] authentication failed: ${err.message}`);
      return res.status(401).json({ error: 'Invalid federation delegation' });
    }
  };
}

module.exports = { createFederationAuthenticator };
