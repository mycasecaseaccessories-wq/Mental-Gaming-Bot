/**
 * OutlineService — thin HTTP wrapper around the Outline Access Server Management API.
 *
 * The Outline server uses a self-signed TLS certificate. We connect with
 * rejectUnauthorized: false and rely on the stored certSha256 for identity.
 *
 * API reference: https://redocly.github.io/redoc/?url=https://raw.githubusercontent.com/Jigsaw-Code/outline-server/master/src/shadowbox/server/api.yaml
 */

const axios = require('axios');
const https = require('https');

// One shared HTTPS agent that ignores self-signed cert errors.
// The Outline server's identity is verified via the stored certSha256 at setup time.
const _agent = new https.Agent({ rejectUnauthorized: false });
const _pinnedAgents = new Map();

function _normFingerprint(fp) {
  return String(fp || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
}

/**
 * HTTPS agent that pins the Outline server's self-signed certificate by
 * SHA-256 fingerprint. Without a stored fingerprint we fall back to the
 * unpinned agent (legacy servers); admin setup always stores one.
 */
function _agentFor(certSha256) {
  const want = _normFingerprint(certSha256);
  if (!want) {
    // Fail closed: unpinned TLS would accept any MITM certificate while the
    // request URL contains the Outline management secret.
    throw new Error('Outline server certSha256 is not configured');
  }
  if (!_pinnedAgents.has(want)) {
    _pinnedAgents.set(want, new https.Agent({
      rejectUnauthorized: false, // self-signed; identity checked below
      checkServerIdentity: (_host, cert) => {
        const got = _normFingerprint(cert.fingerprint256);
        if (got !== want) {
          return new Error(`Outline cert fingerprint mismatch (got ${got || 'none'})`);
        }
        return undefined;
      },
    }));
  }
  return _pinnedAgents.get(want);
}

/**
 * Error text from the Outline API must never carry credentials into logs,
 * admin alerts or DB error fields: the management apiUrl has its secret
 * in the URL path and access keys are ss:// URLs. Strip both.
 */
function redactOutlineError(value) {
  return String(value?.message || value || '')
    .replace(/ss:\/\/[^\s"'`]+/gi, 'ss://[redacted]')
    .replace(/(https?:\/\/[^\s"'`/]+)\/[^\s"'`]+/gi, '$1/[redacted]');
}

function _client(apiUrl, certSha256) {
  return axios.create({
    baseURL: apiUrl.replace(/\/$/, ''),
    httpsAgent: _agentFor(certSha256),
    timeout: 15_000,
  });
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function _gb(gb) {
  return Math.round(gb * 1024 * 1024 * 1024);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  for (const u of units) {
    if (v < 1024) return `${v.toFixed(2)} ${u}`;
    v /= 1024;
  }
  return `${v.toFixed(2)} PB`;
}

// ── Connection test ──────────────────────────────────────────────────────────

/**
 * Verify that the API URL is reachable and returns access keys.
 * @returns {{ ok: boolean, error: string }}
 */
async function testConnection(apiUrl, certSha256) {
  try {
    await _client(apiUrl, certSha256).get('/access-keys');
    return { ok: true, error: '' };
  } catch (err) {
    return { ok: false, error: redactOutlineError(err) };
  }
}

// ── Keys ────────────────────────────────────────────────────────────────────

/**
 * List all keys on the server.
 * @returns {{ ok: boolean, keys: Array, error: string }}
 */
async function listKeys(apiUrl, certSha256) {
  try {
    const res = await _client(apiUrl, certSha256).get('/access-keys');
    return { ok: true, keys: res.data?.accessKeys || [], error: '' };
  } catch (err) {
    return { ok: false, keys: [], error: redactOutlineError(err) };
  }
}

/**
 * Create a new access key.
 * @param {string} apiUrl
 * @param {string} name  Display name for the key
 * @param {number|null} dataLimitGb  GB cap (null = no limit)
 * @returns {{ ok: boolean, key: object|null, error: string }}
 */
async function createKey(apiUrl, name, dataLimitGb = null, certSha256) {
  try {
    const client = _client(apiUrl, certSha256);

    // Create key
    const createRes = await client.post('/access-keys', {});
    const key = createRes.data;
    const keyId = String(key.id);

    // Rename
    await client.put(`/access-keys/${keyId}/name`, { name }).catch(() => {});

    // Set data limit if specified. Failure must not leave an unlimited key
    // recorded as limited: delete the key and report failure.
    if (dataLimitGb !== null && dataLimitGb > 0) {
      try {
        await client.put(`/access-keys/${keyId}/data-limit`, { limit: { bytes: _gb(dataLimitGb) } });
      } catch (err) {
        await client.delete(`/access-keys/${keyId}`).catch(() => {});
        return { ok: false, key: null, error: `data-limit failed: ${redactOutlineError(err)}` };
      }
    }

    return { ok: true, key: { ...key, id: keyId }, error: '' };
  } catch (err) {
    return { ok: false, key: null, error: redactOutlineError(err) };
  }
}

/**
 * Delete an access key.
 * @returns {{ ok: boolean, error: string }}
 */
async function deleteKey(apiUrl, keyId, certSha256) {
  try {
    await _client(apiUrl, certSha256).delete(`/access-keys/${keyId}`);
    return { ok: true, error: '' };
  } catch (err) {
    // 404 = key already gone on the server; that is the desired end
    // state, not a failure cron should retry forever.
    if (err.response && err.response.status === 404) return { ok: true, error: '' };
    return { ok: false, error: redactOutlineError(err) };
  }
}

/**
 * Rename a key.
 * @returns {{ ok: boolean, error: string }}
 */
async function renameKey(apiUrl, keyId, name, certSha256) {
  try {
    await _client(apiUrl, certSha256).put(`/access-keys/${keyId}/name`, { name });
    return { ok: true, error: '' };
  } catch (err) {
    return { ok: false, error: redactOutlineError(err) };
  }
}

/**
 * Set (or remove) a data limit on a key.
 * @param {number|null} dataLimitGb  null removes the limit
 * @returns {{ ok: boolean, error: string }}
 */
async function setDataLimit(apiUrl, keyId, dataLimitGb, certSha256) {
  try {
    const client = _client(apiUrl, certSha256);
    if (dataLimitGb === null) {
      await client.delete(`/access-keys/${keyId}/data-limit`);
    } else {
      await client.put(`/access-keys/${keyId}/data-limit`, {
        limit: { bytes: _gb(dataLimitGb) },
      });
    }
    return { ok: true, error: '' };
  } catch (err) {
    return { ok: false, error: redactOutlineError(err) };
  }
}

// ── Usage ────────────────────────────────────────────────────────────────────

/**
 * Get per-key data usage.
 * @returns {{ ok: boolean, usage: Record<string,number>, error: string }}
 */
async function getUsage(apiUrl, certSha256) {
  try {
    const res = await _client(apiUrl, certSha256).get('/metrics/transfer');
    const raw = res.data?.bytesTransferredByUserId || {};
    // Normalise keys to string
    const usage = {};
    for (const [k, v] of Object.entries(raw)) usage[String(k)] = v;
    return { ok: true, usage, error: '' };
  } catch (err) {
    return { ok: false, usage: {}, error: redactOutlineError(err) };
  }
}

// ── Brand label helper ───────────────────────────────────────────────────────

/**
 * Append a brand label as the URL fragment so it shows as the key name
 * inside the customer's Outline app.
 */
function applyBrand(accessUrl, brand) {
  if (!brand || !accessUrl) return accessUrl;
  const base = accessUrl.split('#')[0];
  return `${base}#${encodeURIComponent(brand)}`;
}

async function getServerInfo(apiUrl, certSha256) {
  try {
    const res = await _client(apiUrl, certSha256).get('/server');
    return { ok: true, info: res.data || {}, error: '' };
  } catch (err) {
    return { ok: false, info: null, error: redactOutlineError(err) };
  }
}

module.exports = {
  getServerInfo,
  testConnection,
  listKeys,
  createKey,
  deleteKey,
  renameKey,
  setDataLimit,
  getUsage,
  applyBrand,
  formatBytes,
  redactOutlineError,
};
