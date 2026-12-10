import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import { fetchHeaders, fetchBody, probeStatus, isPrivateAddress, resolveAllowedHost } from '../src/http.js';
import siteSecurity from '../src/checks/site-security.js';

const tmpDirs = [];
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rigscore-sites-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function listener() {
  let hits = 0;
  const server = http.createServer((req, res) => { hits++; res.end('ok'); });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, hits: () => hits }));
  });
}

describe('sites is a home-layer-only key', () => {
  it('drops sites from the project layer and warns', async () => {
    const home = tmp();
    const repo = tmp();
    fs.writeFileSync(path.join(repo, '.rigscorerc.json'), JSON.stringify({ sites: ['http://127.0.0.1:9'] }));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const config = await loadConfig(repo, home);
    expect(config.sites).toEqual([]);
    expect(write.mock.calls.map((c) => c[0]).join('')).toContain('ignoring sites from the project config');
  });

  it('keeps sites from the home layer', async () => {
    const home = tmp();
    const repo = tmp();
    fs.writeFileSync(path.join(home, '.rigscorerc.json'), JSON.stringify({ sites: ['https://example.com'] }));
    fs.writeFileSync(path.join(repo, '.rigscorerc.json'), JSON.stringify({ sites: ['http://127.0.0.1:9'] }));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const config = await loadConfig(repo, home);
    expect(config.sites).toEqual(['https://example.com']);
  });

  it('a project-layer loopback site makes no connection in online mode', async () => {
    const { server, port, hits } = await listener();
    try {
      const home = tmp();
      const repo = tmp();
      fs.writeFileSync(path.join(repo, '.rigscorerc.json'), JSON.stringify({ sites: [`http://127.0.0.1:${port}`] }));
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const config = await loadConfig(repo, home);
      await siteSecurity.run({ online: true, config, cwd: repo });
      expect(hits()).toBe(0);
    } finally {
      server.close();
    }
  });
});

describe('http helpers refuse private destinations', () => {
  it('classifies addresses', () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0',
      '::1', 'fe80::1', 'fc00::1', 'fd12::1', '::ffff:127.0.0.1']) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '172.32.0.1']) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });

  it('refuses a loopback literal without connecting', async () => {
    const { server, port, hits } = await listener();
    try {
      const url = `http://127.0.0.1:${port}/`;
      expect(await fetchHeaders(url)).toBeNull();
      expect(await fetchBody(url)).toBeNull();
      expect(await probeStatus(url)).toBeNull();
      expect(hits()).toBe(0);
    } finally {
      server.close();
    }
  });

  it('refuses a hostname that resolves to a private address', async () => {
    const lookup = vi.fn(async () => [{ address: '10.0.0.5', family: 4 }]);
    expect(await fetchHeaders('http://internal.example/', 1000, { lookup })).toBeNull();
    expect(lookup).toHaveBeenCalledWith('internal.example');
  });

  it('proceeds when the hostname resolves to a public address', async () => {
    const lookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const addrs = await resolveAllowedHost('https://public.example/', { lookup });
    expect(addrs).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('allowPrivate opts back in', async () => {
    const { server, port } = await listener();
    try {
      const resp = await fetchHeaders(`http://127.0.0.1:${port}/`, 1000, { allowPrivate: true });
      expect(resp?.statusCode).toBe(200);
    } finally {
      server.close();
    }
  });
});
