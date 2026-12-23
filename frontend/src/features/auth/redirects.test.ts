import { describe, expect, it } from 'vitest';
import { returnTarget } from './redirects';

describe('returnTarget', () => {
  it('goes back to the remembered in-app page', () => {
    expect(returnTarget({ from: '/cases?q=x' }, null)).toBe('/cases?q=x');
    expect(returnTarget({ from: '/admin/users' }, null)).toBe('/admin/users');
  });

  it('lands on the dashboard otherwise', () => {
    expect(returnTarget(null, null)).toBe('/dashboard');
    expect(returnTarget({}, null)).toBe('/dashboard');
    expect(returnTarget({ from: '/' }, null)).toBe('/dashboard');
    expect(returnTarget({ from: 42 }, null)).toBe('/dashboard');
  });

  it('never returns to the login or password page, nor off-site', () => {
    expect(returnTarget({ from: '/login' }, null)).toBe('/dashboard');
    expect(returnTarget({ from: '/account/password' }, null)).toBe('/dashboard');
    expect(returnTarget({ from: '//evil.example/x' }, null)).toBe('/dashboard');
    expect(returnTarget({ from: 'https://evil.example/' }, null)).toBe('/dashboard');
  });

  it('goes back to the page when the state names the user who signs in, or no user', () => {
    expect(returnTarget({ from: '/cases/c1', user: 'u1' }, 'u1')).toBe('/cases/c1');
    expect(returnTarget({ from: '/cases/c1' }, 'u1')).toBe('/cases/c1');
    expect(returnTarget({ from: '/cases/c1' }, null)).toBe('/cases/c1');
  });

  it('lands on the dashboard when the state names another user', () => {
    expect(returnTarget({ from: '/cases/c1', user: 'u1' }, 'u2')).toBe('/dashboard');
    expect(returnTarget({ from: '/cases/c1', user: 'u1' }, null)).toBe('/dashboard');
  });

  it('never returns to the login or password page, nor off-site, whoever signs in', () => {
    expect(returnTarget({ from: '/login', user: 'u1' }, 'u1')).toBe('/dashboard');
    expect(returnTarget({ from: '/account/password', user: 'u1' }, 'u1')).toBe('/dashboard');
    expect(returnTarget({ from: '//evil.example/x', user: 'u1' }, 'u1')).toBe('/dashboard');
  });
});
