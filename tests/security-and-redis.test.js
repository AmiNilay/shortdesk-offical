process.env.NODE_ENV = 'test';
process.env.MONGO_URI = '';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.COOKIE_SECRET = 'test-cookie-secret-for-jest-only';

// In-memory Redis mock implementing the subset of ioredis commands used by server.js
const mockStore = new Map();
jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    get: jest.fn(async (key) => (mockStore.has(key) ? mockStore.get(key) : null)),
    set: jest.fn(async (key, val, ...args) => {
      if (args.includes('NX') && mockStore.has(key)) return null;
      mockStore.set(key, String(val));
      return 'OK';
    }),
    setex: jest.fn(async (key, _ttl, val) => {
      mockStore.set(key, String(val));
      return 'OK';
    }),
    incr: jest.fn(async (key) => {
      const next = (parseInt(mockStore.get(key) || '0', 10) || 0) + 1;
      mockStore.set(key, String(next));
      return next;
    }),
    del: jest.fn(async (key) => {
      mockStore.delete(key);
      return 1;
    }),
    disconnect: jest.fn()
  }));
});

const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const app = require('../server');

let mongoServer;

beforeAll(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});

  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri(), { dbName: 'shortener_test' });
});

beforeEach(() => {
  mockStore.clear();
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
  jest.restoreAllMocks();
});

describe('Security & Redis Click Limit Fixes', () => {
  test('rejects fixed/forged auth cookie and only allows access with a valid HMAC-signed cookie', async () => {
    const createRes = await request(app)
      .post('/api/shorten')
      .send({ url: 'https://example.com/secret-target', password: 'my-secret-password' })
      .set('Content-Type', 'application/json');

    expect(createRes.status).toBe(200);
    const shortId = createRes.body.shortId;

    // 1. Fixed "verified" cookie must NOT bypass password
    const forgedRes = await request(app)
      .get('/' + shortId)
      .set('Cookie', ['auth_' + shortId + '=verified']);
    expect(forgedRes.status).toBe(302);
    expect(forgedRes.headers.location).toBe('/' + shortId + '/verify');

    const forgedVerifyPage = await request(app)
      .get('/' + shortId + '/verify')
      .set('Cookie', ['auth_' + shortId + '=verified']);
    expect(forgedVerifyPage.status).toBe(200);

    // 2. Wrong password returns 401
    const badPw = await request(app)
      .post('/' + shortId + '/verify')
      .type('form')
      .send({ password: 'wrong-password' });
    expect(badPw.status).toBe(401);

    // 3. Correct password sets signed cookie (not "verified") and unlocks link
    const goodPw = await request(app)
      .post('/' + shortId + '/verify')
      .type('form')
      .send({ password: 'my-secret-password' });
    expect(goodPw.status).toBe(302);
    expect(goodPw.headers.location).toBe('/' + shortId);

    const setCookies = goodPw.headers['set-cookie'];
    expect(setCookies).toBeDefined();
    const authCookie = setCookies[0].split(';')[0];
    expect(authCookie).not.toBe('auth_' + shortId + '=verified');

    const unlockedRes = await request(app)
      .get('/' + shortId)
      .set('Cookie', [authCookie]);
    expect(unlockedRes.status).toBe(302);
    expect(unlockedRes.headers.location).toBe('https://example.com/secret-target');

    // 4. Signed cookie from one link cannot be replayed on another protected link
    const createRes2 = await request(app)
      .post('/api/shorten')
      .send({ url: 'https://example.com/other-secret', password: 'other-password' })
      .set('Content-Type', 'application/json');
    const shortId2 = createRes2.body.shortId;
    const tokenValue = authCookie.split('=').slice(1).join('=');

    const crossLinkRes = await request(app)
      .get('/' + shortId2)
      .set('Cookie', ['auth_' + shortId2 + '=' + tokenValue]);
    expect(crossLinkRes.status).toBe(302);
    expect(crossLinkRes.headers.location).toBe('/' + shortId2 + '/verify');
  });

  test('enforces maxClicks when Redis is enabled, including after cache hit and cache miss', async () => {
    const createRes = await request(app)
      .post('/api/shorten')
      .send({ url: 'https://example.com/limited-target', maxClicks: 2 })
      .set('Content-Type', 'application/json');

    expect(createRes.status).toBe(200);
    const shortId = createRes.body.shortId;

    // Click 1: allowed
    const r1 = await request(app).get('/' + shortId);
    expect(r1.status).toBe(302);
    expect(r1.headers.location).toBe('https://example.com/limited-target');

    // Click 2: allowed (reaches limit)
    const r2 = await request(app).get('/' + shortId);
    expect(r2.status).toBe(302);
    expect(r2.headers.location).toBe('https://example.com/limited-target');

    // Click 3: blocked (410)
    const r3 = await request(app).get('/' + shortId);
    expect(r3.status).toBe(410);

    // Click 4: still blocked even if Redis cache keys were evicted and reloaded from MongoDB
    await new Promise((r) => setTimeout(r, 150));
    mockStore.clear();
    const r4 = await request(app).get('/' + shortId);
    expect(r4.status).toBe(410);

    // Click 5: still blocked on subsequent Redis hit
    const r5 = await request(app).get('/' + shortId);
    expect(r5.status).toBe(410);
  });
});
