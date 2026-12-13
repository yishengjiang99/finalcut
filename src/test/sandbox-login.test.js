// @vitest-environment node
// GET /auth/sandbox-login: token-gated E2E sandbox sign-in. Exists only while
// FINALCAP_SANDBOX_TOKEN is set; otherwise (and on any token mismatch) it 404s.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const db = vi.hoisted(() => ({
  findUserByGoogleId: vi.fn(),
  findUserByEmail: vi.fn(),
  findUserByDeviceInstallId: vi.fn(),
  createUser: vi.fn(),
  createApiToken: vi.fn(),
  saveAppleTransaction: vi.fn(),
  findAppleTransaction: vi.fn(),
  updateUserAppleSubscription: vi.fn(),
  getDailyInferenceUsage: vi.fn(),
  getPool: vi.fn(),
}));
vi.mock('../db.js', () => db);

import express from 'express';
import { authRouter, SANDBOX_USER_EMAIL } from '../server/auth.js';

const TOKEN = 'test-sandbox-token-0123456789abcdef';
const SANDBOX_USER = { id: 42, email: SANDBOX_USER_EMAIL, google_id: null, name: 'Sandbox (E2E test)', has_subscription: 0 };

let server;
let base;
let loggedInUser;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  const app = express();
  // Minimal stand-in for passport's req.login (setupAuth provides the real one in the app).
  app.use((req, _res, next) => {
    req.login = (user, cb) => { loggedInUser = user; cb(null); };
    next();
  });
  app.use(authRouter);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset?.();
  loggedInUser = null;
  delete process.env.FINALCAP_SANDBOX_TOKEN;
});

afterEach(() => { delete process.env.FINALCAP_SANDBOX_TOKEN; });

function get(pathname) {
  return realFetch(`${base}${pathname}`, { redirect: 'manual' });
}

describe('GET /auth/sandbox-login', () => {
  it('404s while FINALCAP_SANDBOX_TOKEN is unset, without touching the user store', async () => {
    const res = await get(`/auth/sandbox-login?token=${TOKEN}`);
    expect(res.status).toBe(404);
    expect(db.findUserByEmail).not.toHaveBeenCalled();
    expect(db.createUser).not.toHaveBeenCalled();
    expect(loggedInUser).toBeNull();
  });

  it('404s on a wrong or absent token while the token is set', async () => {
    process.env.FINALCAP_SANDBOX_TOKEN = TOKEN;
    expect((await get('/auth/sandbox-login?token=wrong-token-of-wrong-length')).status).toBe(404);
    expect((await get(`/auth/sandbox-login?token=${TOKEN}x`)).status).toBe(404);
    expect((await get('/auth/sandbox-login')).status).toBe(404);
    expect(db.findUserByEmail).not.toHaveBeenCalled();
    expect(loggedInUser).toBeNull();
  });

  it('signs in the existing sandbox user and redirects to the app on a token match', async () => {
    process.env.FINALCAP_SANDBOX_TOKEN = TOKEN;
    db.findUserByEmail.mockResolvedValue({ ...SANDBOX_USER });
    const res = await get(`/auth/sandbox-login?token=${TOKEN}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(db.findUserByEmail).toHaveBeenCalledWith(SANDBOX_USER_EMAIL);
    expect(db.createUser).not.toHaveBeenCalled();
    expect(loggedInUser).toMatchObject({ id: 42, email: SANDBOX_USER_EMAIL, has_subscription: false });
  });

  it('creates the sandbox user on first use, with no google_id and no subscription', async () => {
    process.env.FINALCAP_SANDBOX_TOKEN = TOKEN;
    db.findUserByEmail.mockResolvedValue(null);
    db.createUser.mockResolvedValue({ ...SANDBOX_USER });
    const res = await get(`/auth/sandbox-login?token=${TOKEN}`);
    expect(res.status).toBe(302);
    expect(db.createUser).toHaveBeenCalledWith({
      email: SANDBOX_USER_EMAIL,
      name: 'Sandbox (E2E test)',
      has_subscription: false,
    });
    expect(loggedInUser).toMatchObject({ id: 42, email: SANDBOX_USER_EMAIL });
  });
});
