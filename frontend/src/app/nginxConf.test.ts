import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The Nginx config is read as text: no server is started, so the check is fast and needs no Docker.
const source = readFileSync(path.resolve(import.meta.dirname, '../../nginx.conf'), 'utf8');
const config = source
  .split('\n')
  .map((line) => line.replace(/#.*$/, ''))
  .join('\n');

interface Location {
  modifier: '' | '=' | '~' | '~*' | '^~';
  pattern: string;
  body: string;
}

/** Every `location` block of the server, with its modifier, pattern and body. */
function locations(): Location[] {
  const found: Location[] = [];
  const head = /location\s+(=|~\*|~|\^~)?\s*(\S+)\s*\{/g;
  for (let m = head.exec(config); m; m = head.exec(config)) {
    let depth = 1;
    let end = head.lastIndex;
    while (depth > 0 && end < config.length) {
      depth += config[end] === '{' ? 1 : config[end] === '}' ? -1 : 0;
      end += 1;
    }
    found.push({
      modifier: (m[1] ?? '') as Location['modifier'],
      pattern: m[2] ?? '',
      body: config.slice(head.lastIndex, end - 1),
    });
  }
  return found;
}

/** The URI as Nginx matches it: percent-decoded, with `.` and `..` segments resolved. */
function normalised(uri: string): string {
  const out: string[] = [];
  for (const segment of decodeURIComponent(uri.split('?')[0] ?? '').split('/')) {
    if (segment === '..') out.pop();
    else if (segment !== '.' && segment !== '') out.push(segment);
  }
  return '/' + out.join('/');
}

/** The location Nginx picks: an exact match, else the longest prefix unless a regex location matches it. */
function chosen(uri: string): Location | undefined {
  const target = normalised(uri);
  const all = locations();
  const exact = all.find((l) => l.modifier === '=' && l.pattern === target);
  if (exact) return exact;
  const prefixes = all.filter(
    (l) => (l.modifier === '' || l.modifier === '^~') && target.startsWith(l.pattern),
  );
  const longest = prefixes.sort((a, b) => b.pattern.length - a.pattern.length)[0];
  if (longest?.modifier === '^~') return longest;
  const regex = all.find(
    (l) =>
      (l.modifier === '~' || l.modifier === '~*') &&
      new RegExp(l.pattern, l.modifier === '~*' ? 'i' : '').test(target),
  );
  return regex ?? longest;
}

const proxies = (l: Location | undefined) => /\bproxy_pass\b/.test(l?.body ?? '');

describe('the Nginx config keeps the management port private', () => {
  it('finds the locations it checks', () => {
    expect(locations().map((l) => l.pattern)).toEqual(
      expect.arrayContaining(['/api/', '/medimg/', '/healthz', '/', '/assets/']),
    );
  });

  it('never mentions actuator, the management port or a second core address', () => {
    expect(config).not.toMatch(/actuator/i);
    expect(config).not.toMatch(/:8081\b/);
    expect(config).not.toMatch(/\bmanagement\b/i);
    expect(config.match(/http:\/\/core-service:\d+/g)).toEqual(['http://core-service:8080']);
  });

  it('has no location for an actuator path', () => {
    for (const l of locations()) {
      expect(l.pattern.toLowerCase()).not.toContain('actuator');
    }
  });

  it('proxies to core only from the three sign-in and API locations', () => {
    const toCore = locations()
      .filter((l) => /proxy_pass\s+\$core_service\s*;/.test(l.body))
      .map((l) => `${l.modifier} ${l.pattern}`.trim());
    expect(toCore.sort()).toEqual(
      ['= /api/v1/auth/login', '/api/', '~ ^/api/v1/predictions/[^/]+/events$'].sort(),
    );
  });

  it('gives every proxy_pass a variable target, never a literal address', () => {
    const targets = [...config.matchAll(/proxy_pass\s+([^;\s]+)\s*;/g)].map((m) => m[1]);
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(t).toMatch(/^\$(core_service|object_storage)$/);
  });

  it.each([
    '/actuator/prometheus',
    '/api/../actuator/prometheus',
    '/api/%2e%2e/actuator/prometheus',
    '/api/v1/..%2f..%2factuator/prometheus',
  ])('does not proxy %s', (uri) => {
    expect(normalised(uri)).toBe('/actuator/prometheus');
    const location = chosen(uri);
    expect(location?.pattern).toBe('/');
    expect(proxies(location)).toBe(false);
  });

  it('lets the semicolon variant reach core only on its application port', () => {
    // Nginx does not read `..;` as a dot segment, so this path is proxied; core's chain refuses it on 8080.
    const location = chosen('/api/..;/actuator/prometheus');
    expect(location?.pattern).toBe('/api/');
    expect(location?.body).toMatch(/proxy_pass\s+\$core_service\s*;/);
    expect(config.match(/http:\/\/core-service:\d+/g)).toEqual(['http://core-service:8080']);
  });

  it('still proxies a real API path, so the matcher above is not blind', () => {
    expect(proxies(chosen('/api/v1/patients'))).toBe(true);
    expect(proxies(chosen('/api/v1/auth/login'))).toBe(true);
    expect(proxies(chosen('/medimg/bucket/key'))).toBe(true);
  });
});
