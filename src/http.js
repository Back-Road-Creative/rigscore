import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';
import dns from 'node:dns';
import net from 'node:net';
import { createRequire } from 'node:module';

// A5: 5s default network timeout (was 10s). Overridable per-call via the
// `timeout` argument; scanner passes config.limits.networkTimeoutMs when set.
const DEFAULT_TIMEOUT = 5_000;

// Response body cap for fetchBody. A misbehaving or malicious host could
// stream gigabytes into us; without a cap, fetchBody would happily
// concatenate the whole thing into memory. 10MB is well above any
// real-world site-security HTML or registry JSON we scan. Exported so
// mcp-registry.js (which uses globalThis.fetch, not the http.js helpers)
// can share the same ceiling.
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

// Read version from package.json once at module load so the User-Agent
// advertised to external hosts matches the installed release.
const require = createRequire(import.meta.url);
const pkg = require('../package.json');
export const USER_AGENT = `rigscore/${pkg.version} (+https://github.com/Back-Road-Creative/rigscore)`;

/**
 * True for loopback, private (RFC 1918), link-local, unique-local (fc00::/7,
 * fe80::/10), unspecified and IPv4-mapped forms of those. Anything that is not
 * an IP literal returns false (resolve it first).
 */
export function isPrivateAddress(addr) {
  let a = String(addr).toLowerCase();
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) a = mapped[1];
  if (net.isIPv4(a)) {
    const [o1, o2] = a.split('.').map(Number);
    return o1 === 0 || o1 === 10 || o1 === 127 || (o1 === 169 && o2 === 254)
      || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168)
      || (o1 === 100 && o2 >= 64 && o2 <= 127);
  }
  if (net.isIPv6(a)) {
    if (a === '::' || a === '::1') return true;
    const first = parseInt(a.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

const defaultLookup = (host) => dns.promises.lookup(host, { all: true });

/**
 * Resolve the host of `url` and refuse private destinations unless the caller
 * opts in (`opts.allowPrivate`, or RIGSCORE_ALLOW_PRIVATE_SITES=1).
 * `opts.lookup(hostname)` may be injected (tests). Returns the validated
 * addresses (the request is pinned to them, closing the DNS-rebinding window),
 * or null when the destination is refused or unresolvable.
 * @returns {Promise<{address: string, family: number}[]|null>}
 */
export async function resolveAllowedHost(url, opts = {}) {
  let hostname;
  try {
    hostname = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
  const allowPrivate = opts.allowPrivate ?? process.env.RIGSCORE_ALLOW_PRIVATE_SITES === '1';
  if (net.isIP(hostname)) {
    if (!allowPrivate && isPrivateAddress(hostname)) return null;
    return [{ address: hostname, family: net.isIPv6(hostname) ? 6 : 4 }];
  }
  let addrs;
  try {
    addrs = await (opts.lookup || defaultLookup)(hostname);
  } catch {
    return null;
  }
  if (!Array.isArray(addrs) || addrs.length === 0) return null;
  if (!allowPrivate && addrs.some((x) => isPrivateAddress(x.address))) return null;
  return addrs;
}

// Connect-time lookup pinned to already-validated addresses.
function pinnedLookup(addrs) {
  return (_host, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    if (options && options.all) return cb(null, addrs);
    return cb(null, addrs[0].address, addrs[0].family);
  };
}

/**
 * Fetch HTTP/HTTPS response headers for a URL.
 * @returns {Promise<{statusCode: number, headers: Object}|null>}
 */
export async function fetchHeaders(url, timeout = DEFAULT_TIMEOUT, opts = {}) {
  const addrs = await resolveAllowedHost(url, opts);
  if (!addrs) return null;
  return new Promise((resolve) => {
    const mod = url.startsWith('https://') ? https : http;
    const req = mod.get(url, { timeout, lookup: pinnedLookup(addrs), headers: { 'User-Agent': USER_AGENT } }, (res) => {
      res.resume(); // drain
      resolve({ statusCode: res.statusCode, headers: res.headers });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/**
 * Fetch the full body of a URL as a string, capped at MAX_RESPONSE_BYTES.
 * Over-cap responses are aborted mid-stream and resolve to null (treated
 * by callers as a fetch failure, same as a timeout).
 * @returns {Promise<string|null>}
 */
export async function fetchBody(url, timeout = DEFAULT_TIMEOUT, opts = {}) {
  const addrs = await resolveAllowedHost(url, opts);
  if (!addrs) return null;
  return new Promise((resolve) => {
    const mod = url.startsWith('https://') ? https : http;
    const req = mod.get(url, { timeout, lookup: pinnedLookup(addrs), headers: { 'User-Agent': USER_AGENT } }, (res) => {
      // Honour Content-Length as a cheap upfront check; falls through to
      // the streaming cap if the server omits or lies about the header.
      const declared = parseInt(res.headers['content-length'], 10);
      if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
        req.destroy();
        resolve(null);
        return;
      }
      const chunks = [];
      let bytesRead = 0;
      res.on('data', (chunk) => {
        bytesRead += chunk.length;
        if (bytesRead > MAX_RESPONSE_BYTES) {
          req.destroy();
          resolve(null);
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/**
 * Probe a URL and return its HTTP status code.
 * @returns {Promise<number|null>}
 */
export async function probeStatus(url, timeout = 5000, opts = {}) {
  const addrs = await resolveAllowedHost(url, opts);
  if (!addrs) return null;
  return new Promise((resolve) => {
    const mod = url.startsWith('https://') ? https : http;
    const req = mod.get(url, { timeout, lookup: pinnedLookup(addrs), headers: { 'User-Agent': USER_AGENT } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/**
 * Check TLS certificate expiry for a hostname.
 * @returns {Promise<{daysUntilExpiry: number, validTo: string}|null>}
 */
export async function checkCertExpiry(hostname, timeout = DEFAULT_TIMEOUT, opts = {}) {
  const addrs = await resolveAllowedHost(`https://${hostname}/`, opts);
  if (!addrs) return null;
  return new Promise((resolve) => {
    const socket = tls.connect({ host: hostname, port: 443, servername: hostname, timeout, lookup: pinnedLookup(addrs) }, () => {
      const cert = socket.getPeerCertificate();
      socket.destroy();
      if (!cert || !cert.valid_to) {
        resolve(null);
        return;
      }
      const expiry = new Date(cert.valid_to);
      const now = new Date();
      const daysUntilExpiry = Math.floor((expiry - now) / (1000 * 60 * 60 * 24));
      resolve({ daysUntilExpiry, validTo: cert.valid_to });
    });
    socket.on('error', () => resolve(null));
    socket.on('timeout', () => { socket.destroy(); resolve(null); });
  });
}
