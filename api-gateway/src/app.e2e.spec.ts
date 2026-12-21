import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

import { randomUUID } from 'crypto'

import { JwtService } from '@nestjs/jwt'
import { NestFastifyApplication } from '@nestjs/platform-fastify'
import Redis from 'ioredis'
import { NEVER, from, lastValueFrom, of, throwError } from 'rxjs'
import request from 'supertest'

import { RATE_LIMITS, accountKey } from './auth/rate-limiter'
import { PasswordUtils } from './utils/password.utils'
import { MAX_JSON_DEPTH } from './commons/decorators'
import { currentRequestId } from './logging/request-context'
import { CSRF_HEADER } from './http/security'
import { sentMails, startApp } from './testing/app'
import { EventStreamReader, openEventStream } from './testing/event-stream'
import { FakeService } from './testing/fake-backend'
import { setCookies } from './testing/http'
import { JWT_ACCESS_TOKEN_SERVICE, JWT_REFRESH_TOKEN_SERVICE } from './auth/auth.constants'

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete'

interface Call {
  body?: unknown
  cookie?: string
  headers?: Record<string, string>
  query?: Record<string, unknown>
}

describe('API gateway (end to end)', () => {
  let app: NestFastifyApplication
  let url: string
  let users: FakeService
  let posts: FakeService
  let comments: FakeService
  let health: Record<string, Mock>
  let redis: Redis
  let mailer: { send: Mock }
  let search: { search: Mock }

  const ALLOWED_ORIGIN = 'https://app.example.com'
  const PASSWORD = 'correct horse battery'

  // Over HTTP, through the whole Nest application
  const api = () => request(app.getHttpServer())

  /**
   * Calls the API as the web app does: JSON bodies, and the CSRF header on a request that changes data without one.
   * `query` values that are objects are sent as JSON, as `where` and `orderBy` take them.
   */
  const call = async (method: Method, path: string, { body, cookie = '', headers = {}, query = {} }: Call = {}) => {
    const encoded = Object.fromEntries(Object.entries(query).map(([key, value]) => [key, value !== null && typeof value === 'object' && !Array.isArray(value) ? JSON.stringify(value) : value]))
    let pending = api()
      [method](path)
      .query(encoded)
      .set({ ...(cookie && { cookie }), ...headers })

    if (body !== undefined) pending = pending.send(body as object)
    else if (method !== 'get') pending = pending.set(CSRF_HEADER, '1')

    const response = await pending

    return { body: response.body, status: response.status, cookies: setCookies(response), response }
  }

  const cookieHeader = (cookies: string[]) => cookies.map((cookie) => cookie.split(';')[0]).join('; ')

  const signup = (email = 'jane@example.com', password = PASSWORD, headers: Record<string, string> = {}) => call('post', '/auth/signup', { body: { name: 'Jane', email, password, age: 30 }, headers })

  const login = (email = 'jane@example.com', password = PASSWORD, headers: Record<string, string> = {}) => call('post', '/auth/login', { body: { email, password }, headers })

  const signupAndLogin = async (email = 'jane@example.com', password = PASSWORD) => {
    await signup(email, password)

    const { body, cookies } = await login(email, password)

    return { user: body, cookie: cookieHeader(cookies), cookies }
  }

  const expectError = (result: { status: number; body: any }, status: number, code: string, message?: string | string[]) => {
    expect(result.status).toBe(status)
    expect(result.body).toEqual(expect.objectContaining({ statusCode: status, code, ...(message !== undefined && { message }) }))
  }

  const expectUnauthorized = (result: { status: number; body: any }) => expectError(result, 401, 'UNAUTHENTICATED', 'Unauthorized')

  beforeAll(async () => {
    ;({ app, url, users, posts, comments, health, redis, mailer, search } = await startApp({ CORS_ORIGINS: `${ALLOWED_ORIGIN}, https://admin.example.com/`, TRUST_PROXY: '127.0.0.1' }))
  })

  afterAll(async () => {
    await app.close()
  })

  beforeEach(async () => {
    await redis.flushall()
    for (const service of [users, posts, comments]) {
      service.rows.length = 0
      service.calls.length = 0
    }
    mailer.send.mockClear()
    search.search.mockClear()
  })

  describe('health endpoints', () => {
    it('answers liveness', async () => {
      const response = await api().get('/healthz')

      expect(response.status).toBe(200)
      expect(response.body).toEqual({ status: 'ok' })
    })

    it('is ready when every backend is serving', async () => {
      health.users.mockReturnValue(of({ status: 'SERVING' }))
      health.posts.mockReturnValue(of({ status: 'SERVING' }))

      const response = await api().get('/readyz')

      expect(response.status).toBe(200)
      expect(response.body).toEqual({ status: 'ok', services: { users: 'SERVING', posts: 'SERVING' } })
    })

    it('is not ready when a backend is down', async () => {
      health.users.mockReturnValue(of({ status: 'NOT_SERVING' }))
      health.posts.mockReturnValue(throwError(() => new Error('14 UNAVAILABLE')))

      const response = await api().get('/readyz')

      expect(response.status).toBe(503)
      expect(response.body).toEqual({ status: 'error', services: { users: 'NOT_SERVING', posts: 'UNREACHABLE' } })
    })
  })

  describe('OpenAPI document', () => {
    it('serves Swagger UI on /docs, outside production', async () => {
      const response = await api().get('/docs')

      expect(response.status).toBe(200)
      expect(response.get('content-type')).toContain('text/html')
      expect(response.text).toContain('swagger')
    })

    it('serves the document as JSON', async () => {
      const response = await api().get('/docs/openapi.json')

      expect(response.status).toBe(200)
      expect(response.body).toEqual(expect.objectContaining({ openapi: expect.stringMatching(/^3\./), info: expect.objectContaining({ title: 'REST Blog API' }) }))
      expect(Object.keys(response.body.paths)).toEqual(expect.arrayContaining(['/auth/login', '/posts', '/posts/{id}/comments/events', '/search']))
    })
  })

  describe('CSRF prevention', () => {
    it.each([
      ['a form POST', () => api().post('/auth/logout').type('form').send({ a: 'b' })],
      ['a multipart POST', () => api().post('/auth/logout').set('content-type', 'multipart/form-data; boundary=x').send('--x\r\nContent-Disposition: form-data; name="a"\r\n\r\nb\r\n--x--')],
      [
        'a text/plain POST',
        () =>
          api()
            .post('/auth/login')
            .set('content-type', 'text/plain')
            .send(JSON.stringify({ email: 'jane@example.com', password: PASSWORD }))
      ],
      ['a POST without a body or the CSRF header', () => api().post('/auth/logout')],
      ['a DELETE without the CSRF header', () => api().delete('/me')]
    ])('refuses %s', async (_, send) => {
      const response = await send()

      expect(response.status).toBe(403)
      expect(setCookies(response)).toEqual([])
      expect(response.body).toEqual({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Requests that change data must be JSON (content-type: application/json) or carry the X-CSRF-Protection header.'
      })
    })

    it('answers a request without a body that carries the CSRF header', async () => {
      const response = await api().post('/auth/logout').set(CSRF_HEADER, '1')

      expect(response.status).toBe(204)
    })

    it('answers a GET without it', async () => {
      const response = await api().get('/posts/count')

      expect(response.body).toEqual({ count: 0 })
    })
  })

  describe('CORS', () => {
    const get = (origin: string) => api().get('/posts/count').set('origin', origin)

    it('shares responses, with credentials, with an allowed origin', async () => {
      const response = await get(ALLOWED_ORIGIN)

      expect(response.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN)
      expect(response.get('access-control-allow-credentials')).toBe('true')
      expect(response.get('vary')).toContain('Origin')
    })

    it('answers the preflight of an allowed origin', async () => {
      const response = await api().options('/posts').set({ origin: 'https://admin.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' })

      expect(response.status).toBe(204)
      expect(response.get('access-control-allow-origin')).toBe('https://admin.example.com')
      expect(response.get('access-control-allow-methods')).toBe('GET, POST, PUT, PATCH, DELETE')
      expect(response.get('access-control-allow-headers')).toBe(`content-type, ${CSRF_HEADER}, x-request-id, last-event-id`)
    })

    it.each(['https://evil.example', 'null'])('shares nothing with %s', async (origin) => {
      const response = await get(origin)

      expect(response.get('access-control-allow-origin')).toBeUndefined()
      expect(response.get('access-control-allow-credentials')).toBeUndefined()

      const preflight = await api().options('/posts').set({ origin, 'access-control-request-method': 'POST' })

      expect(preflight.get('access-control-allow-origin')).toBeUndefined()
    })
  })

  describe('hardening', () => {
    it('sends security headers', async () => {
      const { response } = await call('get', '/posts/count')

      expect(response.get('x-content-type-options')).toBe('nosniff')
      expect(response.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(response.get('strict-transport-security')).toContain('max-age=')
    })

    it('refuses a body over 1 MiB', async () => {
      const result = await call('post', '/auth/login', { body: { email: 'jane@example.com', password: 'x'.repeat(1024 * 1024) } })

      expectError(result, 413, 'PAYLOAD_TOO_LARGE')
    })

    it('refuses a body that is not JSON', async () => {
      const response = await api().post('/auth/login').set('content-type', 'application/json').send('{"email":')

      expect(response.status).toBe(400)
      expect(response.body).toEqual(expect.objectContaining({ statusCode: 400, code: 'BAD_REQUEST' }))
    })

    it('refuses a page over 100 records', async () => {
      const result = await call('get', '/posts', { query: { first: 1000 } })

      expectError(result, 400, 'BAD_USER_INPUT', 'first and last must be between 1 and 100.')
      expect(posts.calls).toEqual([])
    })

    it.each([
      ['a page size that is not a number', { first: 'ten' }, ['first must be an integer number', 'first must not be less than 1']],
      ['where that is not JSON', { where: '{"title":' }, ['where must be a JSON value.']],
      ['where that is not an object', { where: '[1]' }, ['where must be an object', 'where.nested property where must be either object or array']],
      ['a field that posts do not have', { where: { secret: { equals: 'x' } } }, ['where.property secret should not exist']],
      ['a filter of the wrong type', { where: { published: { equals: 'yes' } } }, ['where.published.equals must be a boolean value']],
      ['an invalid sort order', { orderBy: [{ title: 'sideways' }] }, ['orderBy.0.title must be one of the following values: asc, desc']],
      ['an unknown expansion', { expand: 'comments' }, ['each value in expand must be one of the following values: author']],
      ['an unknown parameter', { limit: 10 }, ['property limit should not exist']]
    ])('refuses %s, before calling a service', async (_, query, message) => {
      // Lists, such as orderBy, are sent as JSON too
      const result = await call('get', '/posts', { query: Object.fromEntries(Object.entries(query).map(([key, value]) => [key, Array.isArray(value) ? JSON.stringify(value) : value])) })

      expectError(result, 400, 'BAD_REQUEST', message)
      expect(posts.calls).toEqual([])
    })

    it(`refuses a filter nested deeper than ${MAX_JSON_DEPTH} levels`, async () => {
      let where: Record<string, unknown> = { title: { equals: 'x' } }

      for (let level = 0; level < MAX_JSON_DEPTH; level++) where = { NOT: [where] }

      expectError(await call('get', '/posts', { query: { where } }), 400, 'BAD_REQUEST', [`where must not nest deeper than ${MAX_JSON_DEPTH} levels.`])
    })

    it('refuses an id that is not a UUID', async () => {
      expectError(await call('get', '/posts/not-an-id'), 400, 'BAD_REQUEST', 'Validation failed (uuid is expected)')
    })

    it('answers an unknown path with NOT_FOUND', async () => {
      expectError(await call('get', '/nowhere'), 404, 'NOT_FOUND')
    })

    it('masks unexpected errors', async () => {
      const { cookie } = await signupAndLogin()

      const count = vi.spyOn(users, 'count').mockReturnValue(throwError(() => new Error('connect ECONNREFUSED 10.0.0.12:5432')))

      try {
        const { body, status, response } = await call('get', '/users/count', { cookie })
        const requestId = response.headers['x-request-id']

        // The request id, which the logged error carries too, but nothing of the error itself
        expect(status).toBe(500)
        expect(body).toEqual({ statusCode: 500, code: 'INTERNAL_SERVER_ERROR', message: 'Unexpected error.', requestId })
      } finally {
        count.mockRestore()
      }
    })

    it('shows the client errors of the microservices', async () => {
      expectError(await call('get', `/posts/${randomUUID()}`), 404, 'NOT_FOUND', 'Record not found.')
    })
  })

  describe('request ids and errors', () => {
    const UNAVAILABLE = () => throwError(() => Object.assign(new Error('14 UNAVAILABLE: No connection established'), { code: 14, details: 'No connection established' }))

    it('answers every request with its id, taking a usable X-Request-Id from the client', async () => {
      const generated = await api().get('/healthz')
      const given = await api().get('/healthz').set('x-request-id', 'edge-1234')
      const unusable = await api().get('/healthz').set('x-request-id', 'not usable')

      expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/)
      expect(given.headers['x-request-id']).toBe('edge-1234')
      expect(unusable.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/)
    })

    it('runs the guards and controllers, and so the calls to the microservices, with the request id', async () => {
      const { cookie } = await signupAndLogin()
      const seen: (string | undefined)[] = []
      const count = users.count.bind(users)
      const findUnique = users.findUnique.bind(users)
      const spies = [
        vi.spyOn(users, 'count').mockImplementation((query) => {
          seen.push(currentRequestId())

          return count(query)
        }),
        vi.spyOn(users, 'findUnique').mockImplementation((query) => {
          seen.push(currentRequestId())

          return findUnique(query)
        })
      ]

      try {
        const { response } = await call('get', '/users/count', { cookie, headers: { 'x-request-id': 'edge-1234' } })

        expect(response.headers['x-request-id']).toBe('edge-1234')
        // The guard's lookup of the signed-in user, then the count
        expect(seen).toEqual(['edge-1234', 'edge-1234'])
      } finally {
        spies.forEach((spy) => spy.mockRestore())
      }
    })

    it('does not answer a login while the users service is down as a wrong password', async () => {
      const findFirst = vi.spyOn(users, 'findFirst').mockImplementation(UNAVAILABLE)

      try {
        expectError(await login(), 500, 'INTERNAL_SERVER_ERROR', 'Unexpected error.')
      } finally {
        findFirst.mockRestore()
      }
    })

    it('does not answer a request while the users service is down as unauthenticated', async () => {
      const { cookie } = await signupAndLogin()
      const findUnique = vi.spyOn(users, 'findUnique').mockImplementation(UNAVAILABLE)

      try {
        expectError(await call('get', '/users/count', { cookie }), 500, 'INTERNAL_SERVER_ERROR')
      } finally {
        findUnique.mockRestore()
      }
    })

    it('does not answer a token refresh while the users service is down as unauthenticated', async () => {
      const { cookie } = await signupAndLogin()
      const findUnique = vi.spyOn(users, 'findUnique').mockImplementation(UNAVAILABLE)

      try {
        expectError(await call('post', '/auth/refresh', { cookie }), 500, 'INTERNAL_SERVER_ERROR')
      } finally {
        findUnique.mockRestore()
      }
    })
  })

  describe('auth', () => {
    it('signs up, logs in, reads the profile and logs out', async () => {
      const created = await signup()

      expect(created.status).toBe(201)
      expect(created.body).toEqual({ id: expect.any(String), name: 'Jane', email: 'jane@example.com', age: 30, createdAt: expect.any(String), updatedAt: expect.any(String), version: 0 })

      const { body: user, cookies, status } = await login()

      expect(status).toBe(200)
      expect(user).toEqual(created.body)
      expect(cookies.map((value) => value.split('=')[0])).toEqual(['access-token', 'refresh-token'])
      // Not readable by scripts, never sent cross-site, and (see the production tests) HTTPS only in production
      expect(cookies[0]).toMatch(/^access-token=[\w.-]+; Max-Age=1800; Path=\/; Expires=[^;]+ GMT; HttpOnly; SameSite=Strict$/)
      expect(cookies[1]).toMatch(/^refresh-token=[\w.-]+; Max-Age=172800; Path=\/; Expires=[^;]+ GMT; HttpOnly; SameSite=Strict$/)
      expect(users.rows[0].password).not.toBe(PASSWORD)

      const cookie = cookieHeader(cookies)
      const me = await call('get', '/me', { cookie })

      expect(me.body).toEqual(created.body)
      // The password hash never leaves the gateway
      expect(me.body).not.toHaveProperty('password')

      const logout = await call('post', '/auth/logout', { cookie })

      expect(logout.status).toBe(204)
      expect(logout.cookies).toEqual([
        expect.stringMatching(/^access-token=; Max-Age=0; Path=\/; Expires=[^;]+ GMT; HttpOnly; SameSite=Strict$/),
        expect.stringMatching(/^refresh-token=; Max-Age=0; Path=\/; Expires=[^;]+ GMT; HttpOnly; SameSite=Strict$/)
      ])
    })

    it('keeps a session for two days without a visit, as long as its refresh cookie, and an access token for half an hour', async () => {
      await signup()

      const { cookies } = await login()
      const lifetime = (cookie: string): number => {
        const { iat, exp } = JSON.parse(Buffer.from(cookie.split(';')[0].split('=')[1].split('.')[1], 'base64url').toString())

        return exp - iat
      }

      expect(cookies.map(lifetime)).toEqual([1800, 172800])
    })

    const refresh = (cookie: string, headers: Record<string, string> = {}) => call('post', '/auth/refresh', { cookie, headers })

    const clearedCookies = [expect.stringMatching(/^access-token=; Max-Age=0;/), expect.stringMatching(/^refresh-token=; Max-Age=0;/)]

    it('refreshes tokens with the refresh cookie, which then gives a new refresh token', async () => {
      const { user, cookie } = await signupAndLogin()

      const first = await refresh(cookie)

      expect(first.body.id).toBe(user.id)
      expect(first.cookies).toHaveLength(2)

      const second = await refresh(cookieHeader(first.cookies))

      expect(second.body.id).toBe(user.id)
      expect(cookieHeader(second.cookies)).not.toBe(cookieHeader(first.cookies))
    })

    it('takes a refresh token once, and revokes its session when it comes back', async () => {
      const { cookie } = await signupAndLogin()

      const refreshed = await refresh(cookie)

      // The old token again: whoever holds it, the session is revoked and its cookies cleared
      const replay = await refresh(cookie)

      expectUnauthorized(replay)
      expect(replay.cookies).toEqual(clearedCookies)

      // So the token it had been replaced with no longer works either
      expectUnauthorized(await refresh(cookieHeader(refreshed.cookies)))
    })

    it('revokes the refresh token at logout, and only that session', async () => {
      const { cookie } = await signupAndLogin()
      const other = await login()

      await call('post', '/auth/logout', { cookie })

      const replay = await refresh(cookie)

      expectUnauthorized(replay)
      expect(replay.cookies).toEqual(clearedCookies)

      expect((await refresh(cookieHeader(other.cookies))).status).toBe(200)
    })

    it.each([
      ['no cookie', ''],
      ['an invalid refresh token', 'refresh-token=not-a-token']
    ])('logs out with %s', async (_, cookie) => {
      const { status, cookies } = await call('post', '/auth/logout', { cookie })

      expect(status).toBe(204)
      expect(cookies).toEqual(clearedCookies)
    })

    it.each([
      ['password', '/me/password', { currentPassword: PASSWORD, newPassword: 'new password 1', confirmPassword: 'new password 1' }, { email: 'jane@example.com', password: 'new password 1' }],
      ['email', '/me/email', { email: 'janet@example.com', currentPassword: PASSWORD }, { email: 'janet@example.com', password: PASSWORD }]
    ])('signs out every other session and access token when the %s changes, but not the one that changed it', async (_, path, body, credentials) => {
      const { cookie: other } = await signupAndLogin()
      const { cookie: current } = await signupAndLogin()

      const changed = await call('put', path, { body, cookie: current })

      expect(changed.status).toBe(200)
      expect(changed.cookies.map((value) => value.split('=')[0])).toEqual(['access-token', 'refresh-token'])

      // The other device, and the tokens this one had before: access and refresh alike
      for (const cookie of [other, current]) {
        expectUnauthorized(await call('get', '/me', { cookie }))
        expectUnauthorized(await refresh(cookie))
      }

      // This device carries on with the tokens it was given
      const renewed = cookieHeader(changed.cookies)

      expect((await call('get', '/me', { cookie: renewed })).status).toBe(200)
      expect((await refresh(renewed)).status).toBe(200)

      // And so does a new login, with the new credentials
      const relogin = await login(credentials.email, credentials.password)

      expect((await call('get', '/me', { cookie: cookieHeader(relogin.cookies) })).status).toBe(200)
    })

    it('keeps no email or other personal data in the tokens', async () => {
      await signup()

      const { cookies } = await login()
      const tokens = cookies.map((cookie) => cookie.split(';')[0].split('=')[1]).filter(Boolean)

      expect(tokens).toHaveLength(2)

      for (const token of tokens) {
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())

        expect(JSON.stringify(payload)).not.toContain('jane@example.com')
        expect(Object.keys(payload).sort()).toEqual(expect.not.arrayContaining(['email', 'name']))
      }
    })

    it('accepts tokens issued before token versions existed (version 0)', async () => {
      const { user } = await signupAndLogin()

      const accessToken = app.get<JwtService>(JWT_ACCESS_TOKEN_SERVICE, { strict: false }).sign({ user: user.id }, { subject: user.id })
      const refreshToken = app.get<JwtService>(JWT_REFRESH_TOKEN_SERVICE, { strict: false }).sign({ user: user.email, fam: 'legacy' }, { subject: user.id, jwtid: 'legacy-token' })

      await redis.set('refresh:legacy', 'legacy-token', 'PX', 60000)

      expect((await call('get', '/me', { cookie: `access-token=${accessToken}` })).body.id).toBe(user.id)
      expect((await refresh(`refresh-token=${refreshToken}`)).status).toBe(200)
    })

    it('refuses a refresh token without a session, such as one issued before sessions existed', async () => {
      const { user } = await signupAndLogin()

      const legacy = app.get<JwtService>(JWT_REFRESH_TOKEN_SERVICE, { strict: false }).sign({ user: user.email }, { subject: user.id })

      expectUnauthorized(await refresh(`refresh-token=${legacy}`))
    })

    it('rejects a duplicate email', async () => {
      await signupAndLogin()

      expectError(await signup('jane@example.com', 'another password'), 400, 'BAD_USER_INPUT', 'Email taken')
    })

    it('rejects the second of two signups that raced for one email, which the database refuses', async () => {
      // As if both had found the email free: the users service's unique index refuses the second
      vi.spyOn(users, 'count').mockReturnValueOnce(of({ count: 0 }))
      vi.spyOn(users, 'create').mockReturnValueOnce(throwError(() => Object.assign(new Error('6 ALREADY_EXISTS: Record already exists.'), { code: 6, details: 'Record already exists.' })))

      expectError(await signup(), 400, 'BAD_USER_INPUT', 'Email taken')
    })

    it.each([
      ['an invalid email', { name: 'Jane', email: 'jane', password: PASSWORD }, ['email must be an email']],
      ['a negative age', { name: 'Jane', email: 'jane@example.com', password: PASSWORD, age: -1 }, ['age must not be less than 0']],
      ['no name', { email: 'jane@example.com', password: PASSWORD }, ['name must be shorter than or equal to 100 characters', 'name should not be empty', 'name must be a string']],
      ['a field accounts do not have', { name: 'Jane', email: 'jane@example.com', password: PASSWORD, admin: true }, ['property admin should not exist']]
    ])('refuses a signup with %s', async (_, body, message) => {
      expectError(await call('post', '/auth/signup', { body }), 400, 'BAD_REQUEST', message)
      expect(users.rows).toEqual([])
    })

    it('refuses a password under 8 characters', async () => {
      expectError(await signup('jane@example.com', 'short'), 400, 'BAD_USER_INPUT', 'Password must be at least 8 characters.')
    })

    it.each([
      ['an unknown email', 'nobody@example.com', 'whatever password'],
      ['a wrong password', 'jane@example.com', 'wrong password']
    ])('rejects a login with %s, without telling which', async (_, email, password) => {
      await signupAndLogin()

      const result = await login(email, password)

      expectError(result, 400, 'BAD_USER_INPUT', 'Unable to login')
      expect(result.cookies).toEqual([])
    })

    it('refuses the tokens of a deleted account', async () => {
      const { cookie } = await signupAndLogin()

      expect((await call('delete', '/me', { cookie })).status).toBe(204)

      for (const result of [await call('get', '/me', { cookie }), await refresh(cookie)]) {
        expectUnauthorized(result)
        expect(result.cookies).toEqual([])
      }
    })

    it.each([
      ['get', '/me'],
      ['get', '/users'],
      ['get', '/me/posts'],
      ['post', '/posts'],
      ['post', '/comments'],
      ['delete', `/posts/${randomUUID()}`]
    ] as [Method, string][])('rejects anonymous calls to %s %s', async (method, path) => {
      expectUnauthorized(await call(method, path))
    })
  })

  describe('rate limiting', () => {
    const from = (ip: string) => ({ 'x-forwarded-for': ip })

    const loginFrom = (email: string, password: string, ip: string) => login(email, password, from(ip))

    const expectLimited = ({ body, cookies, status, response }: Awaited<ReturnType<typeof call>>) => {
      expect(status).toBe(429)
      expect(Number(response.get('retry-after'))).toBeGreaterThan(0)
      expect(body).toEqual({ statusCode: 429, code: 'TOO_MANY_REQUESTS', message: 'Too many attempts. Try again later.' })
      expect(cookies).toEqual([])
    }

    it.each([
      ['an existing account', 'jane@example.com'],
      ['an unknown email', 'nobody@example.com']
    ])('limits failed logins on %s alike, from one address', async (_, email) => {
      await signupAndLogin()

      for (let attempt = 0; attempt < RATE_LIMITS.loginFailuresPerAccountAndIp.limit; attempt++) {
        expect((await loginFrom(email, 'wrong password', '10.0.0.1')).body.message).toBe('Unable to login')
      }

      // Even with the right password, and in another case
      expectLimited(await loginFrom(email.toUpperCase(), PASSWORD, '10.0.0.1'))

      // Someone else's wrong passwords do not lock the owner out
      expect((await loginFrom(email, PASSWORD, '10.0.0.2')).status).toBe(email === 'jane@example.com' ? 200 : 400)
    })

    it('limits failed logins on an account from every address together, at a higher limit', async () => {
      await signupAndLogin()

      const { limit, windowMs } = RATE_LIMITS.loginFailuresPerAccount

      // As if wrong passwords had come from many addresses, one short of the limit
      await redis.set(`ratelimit:loginFailuresPerAccount:${accountKey('jane@example.com')}`, limit - 1, 'PX', windowMs)

      expect((await loginFrom('jane@example.com', 'wrong password', '10.0.3.1')).body.message).toBe('Unable to login')

      expectLimited(await loginFrom('jane@example.com', PASSWORD, '10.0.3.2'))
    })

    it('does not count logins that work against the account', async () => {
      await signupAndLogin()

      for (let attempt = 0; attempt < RATE_LIMITS.loginFailuresPerAccountAndIp.limit + 1; attempt++) {
        expect((await loginFrom('jane@example.com', PASSWORD, '10.0.4.1')).status).toBe(200)
      }

      expect((await loginFrom('jane@example.com', 'wrong password', '10.0.4.1')).body.message).toBe('Unable to login')
    })

    /** Makes each password check take a while, so that parallel logins are all in flight at once. */
    const slowPasswordChecks = () => {
      const passwordUtils = app.get(PasswordUtils, { strict: false })
      const compare = passwordUtils.compare.bind(passwordUtils)

      return vi.spyOn(passwordUtils, 'compare').mockImplementation(async (password, hash) => {
        await new Promise((resolve) => setTimeout(resolve, 50))

        return compare(password, hash)
      })
    }

    it('does not let parallel wrong passwords from one address pass the limit together', async () => {
      await signupAndLogin()

      const { limit } = RATE_LIMITS.loginFailuresPerAccountAndIp
      const slow = slowPasswordChecks()
      const attempts = await Promise.all(Array.from({ length: limit + 5 }, () => loginFrom('jane@example.com', 'wrong password', '10.0.8.1'))).finally(() => slow.mockRestore())

      expect(attempts.filter(({ status }) => status !== 429)).toHaveLength(limit)
      attempts.filter(({ status }) => status === 429).forEach(expectLimited)
      await expect(redis.get(`ratelimit:loginFailuresPerAccountAndIp:${accountKey('jane@example.com')}:10.0.8.1`)).resolves.toBe(String(limit))
    })

    it('does not let parallel wrong passwords from many addresses pass the account limit together', async () => {
      await signupAndLogin()

      const { limit, windowMs } = RATE_LIMITS.loginFailuresPerAccount

      // Three failures short of the limit
      await redis.set(`ratelimit:loginFailuresPerAccount:${accountKey('jane@example.com')}`, limit - 3, 'PX', windowMs)

      const slow = slowPasswordChecks()
      const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) => loginFrom('jane@example.com', 'wrong password', `10.0.7.${i + 1}`))).finally(() => slow.mockRestore())

      expect(attempts.filter(({ status }) => status !== 429)).toHaveLength(3)
      await expect(redis.get(`ratelimit:loginFailuresPerAccount:${accountKey('jane@example.com')}`)).resolves.toBe(String(limit))
    })

    it('does not count a login that a service error ended against the account', async () => {
      const findFirst = vi.spyOn(users, 'findFirst').mockImplementation(() => throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14, details: 'No connection established' })))

      try {
        expect((await loginFrom('jane@example.com', 'wrong password', '10.0.8.2')).status).toBe(500)
      } finally {
        findFirst.mockRestore()
      }

      await expect(redis.get(`ratelimit:loginFailuresPerAccount:${accountKey('jane@example.com')}`)).resolves.toBe('0')
      await expect(redis.get(`ratelimit:loginFailuresPerAccountAndIp:${accountKey('jane@example.com')}:10.0.8.2`)).resolves.toBe('0')
    })

    it("clears an account's failed attempts when it logs in", async () => {
      await signupAndLogin()

      for (let round = 0; round < 2; round++) {
        for (let attempt = 0; attempt < RATE_LIMITS.loginFailuresPerAccountAndIp.limit - 1; attempt++) {
          await loginFrom('jane@example.com', 'wrong password', '10.0.9.9')
        }

        expect((await loginFrom('jane@example.com', PASSWORD, '10.0.9.9')).status).toBe(200)
      }

      await expect(redis.get(`ratelimit:loginFailuresPerAccount:${accountKey('jane@example.com')}`)).resolves.toBeNull()
    })

    it('limits login attempts per client address', async () => {
      const { limit, windowMs } = RATE_LIMITS.loginPerIp

      // As if the address had already tried every attempt but one (each failed login checks a password, which takes time)
      await redis.set('ratelimit:loginPerIp:10.0.2.1', limit - 1, 'PX', windowMs)

      expect((await loginFrom('user@example.com', 'wrong password', '10.0.2.1')).body.message).toBe('Unable to login')

      expectLimited(await loginFrom('another@example.com', 'wrong password', '10.0.2.1'))

      expect((await loginFrom('another@example.com', 'wrong password', '10.0.2.2')).body.message).toBe('Unable to login')
    })

    it('limits signups per client address', async () => {
      for (let n = 0; n < RATE_LIMITS.signupPerIp.limit; n++) {
        expect((await signup(`jane${n}@example.com`, PASSWORD, from('10.0.3.1'))).status).toBe(201)
      }

      expectLimited(await signup('jane100@example.com', PASSWORD, from('10.0.3.1')))
      expect(users.rows).toHaveLength(RATE_LIMITS.signupPerIp.limit)
    })

    it('limits token refreshes per client address', async () => {
      const { cookie } = await signupAndLogin()
      const { limit, windowMs } = RATE_LIMITS.refreshPerIp

      // As if the address had already used up its refreshes
      await redis.set('ratelimit:refreshPerIp:10.0.4.1', limit, 'PX', windowMs)

      expectLimited(await call('post', '/auth/refresh', { cookie, headers: from('10.0.4.1') }))
    })

    it('limits current-password checks per account, across the email and password changes', async () => {
      const { cookie } = await signupAndLogin()
      const half = RATE_LIMITS.passwordCheckPerAccount.limit / 2

      for (let attempt = 0; attempt < half; attempt++) {
        await call('put', '/me/email', { body: { email: 'new@example.com', currentPassword: 'wrong' }, cookie, headers: from(`10.0.6.${attempt}`) })
        await call('put', '/me/password', { body: { currentPassword: 'wrong', newPassword: 'new password 1', confirmPassword: 'new password 1' }, cookie, headers: from(`10.0.7.${attempt}`) })
      }

      // Even with the right password
      expectLimited(await call('put', '/me/password', { body: { currentPassword: PASSWORD, newPassword: 'new password 1', confirmPassword: 'new password 1' }, cookie }))
    })

    it('counts the address the trusted proxy forwarded', async () => {
      await loginFrom('jane@example.com', 'wrong password', '203.0.113.7, 10.0.5.1')

      await expect(redis.get('ratelimit:loginPerIp:10.0.5.1')).resolves.toBe('1')
    })
  })

  describe('users', () => {
    it('lists users with search, filters, order and pagination', async () => {
      const { user, cookie } = await signupAndLogin()

      const query = { q: 'JAN', where: { id: { equals: user.id } } }
      const list = await call('get', '/users', { cookie, query: { ...query, first: 5, orderBy: JSON.stringify([{ createdAt: 'desc' }]) } })
      const { email, ...publicProfile } = user

      expect(email).toBe('jane@example.com')
      expect(list.body).toEqual({ data: [publicProfile], pageInfo: { startCursor: user.id, endCursor: user.id, hasNextPage: false, hasPreviousPage: false } })
      expect(users.calls.find(({ method }) => method === 'findMany').args[0]).toEqual({
        where: JSON.stringify({ AND: [{ name: { contains: 'JAN', mode: 'insensitive' } }, { id: { equals: user.id } }] }),
        orderBy: JSON.stringify([{ createdAt: 'desc' }]),
        take: 5
      })

      expect((await call('get', '/users/count', { cookie, query })).body).toEqual({ count: 1 })
      expect((await call('get', `/users/${user.id}`, { cookie })).body).toEqual(publicProfile)
      // Not a way to find out the emails of the accounts either
      expectError(await call('get', '/users', { cookie, query: { where: { email: { equals: 'jane@example.com' } } } }), 400, 'BAD_REQUEST')
      expectError(await call('get', '/users', { cookie, query: { orderBy: JSON.stringify([{ email: 'asc' }]) } }), 400, 'BAD_REQUEST')
      expect((await call('get', '/users', { cookie })).body.data).toHaveLength(1)
      expect((await call('get', '/users/count', { cookie })).body).toEqual({ count: 1 })
    })

    it('pages backward from a cursor', async () => {
      const { cookie } = await signupAndLogin()

      await call('get', '/users', { cookie, query: { last: 2, before: 'cursor' } })

      expect(users.calls.find(({ method }) => method === 'findMany').args[0]).toEqual({ take: 2, before: 'cursor' })
    })

    it('lists the posts and comments of a user', async () => {
      const { user, cookie } = await signupAndLogin()

      await call('post', '/posts', { body: { title: 'Hello', body: 'World', published: true }, cookie })

      expect((await call('get', `/users/${user.id}/posts`, { cookie, query: { q: 'hello' } })).body.data.map(({ title }) => title)).toEqual(['Hello'])
      expect((await call('get', `/users/${user.id}/comments`, { cookie, query: { q: 'x' } })).body.data).toEqual([])
      expect((await call('get', `/users/${user.id}/posts`, { cookie })).body.data).toHaveLength(1)
    })

    it('updates the profile', async () => {
      const { cookie } = await signupAndLogin()

      const { body } = await call('patch', '/me', { body: { name: 'Janet', age: 31 }, cookie })

      expect(body).toEqual(expect.objectContaining({ name: 'Janet', age: 31, version: 1 }))
    })

    it('updates the email after checking the password', async () => {
      const { cookie } = await signupAndLogin()

      expectError(
        await call('put', '/me/email', { body: { email: 'new@example.com', currentPassword: 'nope' }, cookie }),
        400,
        'BAD_USER_INPUT',
        'Error updating email. Kindly check the email or password provided'
      )
      expectError(await call('put', '/me/email', { body: { email: 'jane@example.com', currentPassword: PASSWORD }, cookie }), 400, 'BAD_USER_INPUT', 'Email taken')

      const ok = await call('put', '/me/email', { body: { email: 'new@example.com', currentPassword: PASSWORD }, cookie })

      expect(ok.body.email).toBe('new@example.com')
      expect(users.calls.find(({ method }) => method === 'update').args[0]).toEqual({ id: ok.body.id, data: { email: 'new@example.com' } })
    })

    it('updates the password after checking the current one', async () => {
      const { cookie } = await signupAndLogin()

      expectError(
        await call('put', '/me/password', { body: { currentPassword: PASSWORD, newPassword: 'new password 1', confirmPassword: 'other' }, cookie }),
        400,
        'BAD_USER_INPUT',
        'Error updating password. Kindly check your passwords.'
      )

      expect((await call('put', '/me/password', { body: { currentPassword: PASSWORD, newPassword: 'new password 1', confirmPassword: 'new password 1' }, cookie })).body.id).toBeDefined()
    })

    it('checks the current password against the hash read for it, not the cached user', async () => {
      const { cookie } = await signupAndLogin()
      const [{ id }] = users.rows

      await call('put', '/me/password', { body: { currentPassword: 'wrong', newPassword: 'new password 1', confirmPassword: 'new password 1' }, cookie })

      expect(users.calls).toContainEqual({ method: 'findFirst', args: [{ where: JSON.stringify({ id }), select: ['password'] }] })
    })

    it('deletes the account', async () => {
      const { cookie } = await signupAndLogin()

      expect((await call('delete', '/me', { cookie })).status).toBe(204)
      expect(users.rows).toHaveLength(0)
    })
  })

  describe('mails', () => {
    const mails = () => sentMails(mailer)

    // Mails are sent without waiting for them, so a test waits for them to go out
    const waitForMails = async (count: number) => {
      await vi.waitFor(() => expect(mails()).toHaveLength(count))

      return mails()
    }

    const forgot = (email: string, headers: Record<string, string> = {}) => call('post', '/auth/forgot-password', { body: { email }, headers })

    /** Asks for a reset link, and returns its token. */
    const forgotPassword = async (email = 'jane@example.com') => {
      const before = mails().length
      const { status, body } = await forgot(email)

      expect(status).toBe(202)
      expect(body).toEqual({})

      const mail = (await waitForMails(before + 1))[before]

      return new URL(mail.data.resetUrl).searchParams.get('token') as string
    }

    const reset = (token: string, newPassword = 'brand new password', confirmPassword = newPassword) => call('post', '/auth/reset-password', { body: { token, newPassword, confirmPassword } })

    const updateProfile = (cookie: string, body: Record<string, unknown>) => call('patch', '/me', { body, cookie })

    it('welcomes a new user', async () => {
      await signup()

      expect(await waitForMails(1)).toEqual([{ template: 'welcome', to: 'jane@example.com', data: { name: 'Jane' } }])
    })

    it('signs up while the mailer is down, and logs that the mail was not sent', async () => {
      mailer.send.mockReturnValueOnce(throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14, details: 'No connection established' })))

      expect((await signup()).status).toBe(201)
      expect(users.rows).toHaveLength(1)
    })

    it('does not wait for the mail to be sent', async () => {
      mailer.send.mockReturnValueOnce(NEVER)

      expect((await signup()).status).toBe(201)
    })

    it('tells the user which parts of their profile changed', async () => {
      const { cookie } = await signupAndLogin()

      mailer.send.mockClear()
      await updateProfile(cookie, { name: 'Janet', age: 31 })

      expect(await waitForMails(1)).toEqual([{ template: 'profile-updated', to: 'jane@example.com', data: { name: 'Janet', changes: ['name', 'age'] } }])
    })

    it('lists only the fields whose value changed', async () => {
      const { cookie } = await signupAndLogin()

      mailer.send.mockClear()
      await updateProfile(cookie, { name: 'Jane', age: 31 })

      expect(await waitForMails(1)).toEqual([{ template: 'profile-updated', to: 'jane@example.com', data: { name: 'Jane', changes: ['age'] } }])
    })

    it('takes an age set on an account without one as a change', async () => {
      await call('post', '/auth/signup', { body: { name: 'Jane', email: 'jane@example.com', password: PASSWORD } })

      const { cookies } = await login()

      mailer.send.mockClear()
      await updateProfile(cookieHeader(cookies), {})
      await updateProfile(cookieHeader(cookies), { age: 31 })

      expect(await waitForMails(1)).toEqual([{ template: 'profile-updated', to: 'jane@example.com', data: { name: 'Jane', changes: ['age'] } }])
    })

    it('sends nothing for a profile update that changes nothing', async () => {
      const { cookie } = await signupAndLogin()

      mailer.send.mockClear()

      expect((await updateProfile(cookie, { name: 'Jane', age: 30 })).status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(mails()).toEqual([])
    })

    it('tells both the new and the previous address of an email change', async () => {
      const { cookie } = await signupAndLogin()

      mailer.send.mockClear()
      await call('put', '/me/email', { body: { email: 'janet@example.com', currentPassword: PASSWORD }, cookie })

      expect(await waitForMails(2)).toEqual([
        { template: 'email-changed', to: 'janet@example.com', data: { name: 'Jane' } },
        { template: 'email-changed-previous', to: 'jane@example.com', data: { name: 'Jane' } }
      ])
    })

    it('tells the user their password changed', async () => {
      const { cookie } = await signupAndLogin()

      mailer.send.mockClear()
      await call('put', '/me/password', { body: { currentPassword: PASSWORD, newPassword: 'new password 1', confirmPassword: 'new password 1' }, cookie })

      expect(await waitForMails(1)).toEqual([{ template: 'password-changed', to: 'jane@example.com', data: { name: 'Jane' } }])
    })

    describe('forgotten password', () => {
      it('mails a reset link to the account', async () => {
        await signupAndLogin()
        mailer.send.mockClear()

        const token = await forgotPassword()

        expect(mails()).toEqual([
          {
            template: 'password-reset',
            to: 'jane@example.com',
            data: { name: 'Jane', resetUrl: `https://app.example.com/reset-password?token=${token}`, expiresInMinutes: 30 }
          }
        ])
      })

      it('answers the same for an email without an account, and sends nothing', async () => {
        const lookups = users.calls.length
        const { status } = await forgot('nobody@example.com')

        expect(status).toBe(202)
        await vi.waitFor(() => expect(users.calls.slice(lookups).filter(({ method }) => method === 'findFirst')).toHaveLength(1))
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(mails()).toEqual([])
      })

      it('answers the same while the users service is down', async () => {
        const findFirst = vi.spyOn(users, 'findFirst').mockReturnValue(throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14, details: 'No connection established' })))

        try {
          expect((await forgot('jane@example.com')).status).toBe(202)
          await vi.waitFor(() => expect(findFirst).toHaveBeenCalled())
          expect(mails()).toEqual([])
        } finally {
          findFirst.mockRestore()
        }
      })

      it('sets a new password with the link, once, and signs out every session', async () => {
        const { cookie } = await signupAndLogin()
        const token = await forgotPassword()

        mailer.send.mockClear()

        expect((await reset(token)).status).toBe(204)
        expect(await waitForMails(1)).toEqual([{ template: 'password-changed', to: 'jane@example.com', data: { name: 'Jane' } }])

        expectUnauthorized(await call('get', '/me', { cookie }))
        expect((await login('jane@example.com', PASSWORD)).body.message).toBe('Unable to login')
        expect((await login('jane@example.com', 'brand new password')).status).toBe(200)

        expectError(await reset(token, 'another password'), 400, 'BAD_USER_INPUT', 'This password reset link is invalid or has expired.')
      })

      it('keeps the link usable when the passwords do not match', async () => {
        await signupAndLogin()

        const token = await forgotPassword()

        expect((await reset(token, 'brand new password', 'brand new pasword')).body.message).toBe('Error resetting password. Kindly check your passwords.')
        expect((await reset(token)).status).toBe(204)
      })

      it('signs no one out, and keeps the link, for a new password that is too short', async () => {
        const { cookie } = await signupAndLogin()
        const token = await forgotPassword()

        expectError(await reset(token, 'short', 'short'), 400, 'BAD_USER_INPUT', 'Password must be at least 8 characters.')
        expect((await call('get', '/me', { cookie })).status).toBe(200)
        expect((await reset(token)).status).toBe(204)
      })

      it('leaves no session to a login that checked the old password while the reset changed it', async () => {
        await signupAndLogin()

        const token = await forgotPassword()
        const update = users.update.bind(users)
        let racing: Awaited<ReturnType<typeof login>> | undefined

        vi.spyOn(users, 'update').mockImplementationOnce((query) =>
          from(
            (async () => {
              racing = await login()

              return lastValueFrom(update(query))
            })()
          )
        )

        expect((await reset(token)).status).toBe(204)
        expect(racing?.status).toBe(200)
        expect((await call('get', '/me', { cookie: cookieHeader(racing?.cookies ?? []) })).status).toBe(401)
      })

      it('keeps the link usable when the password could not be saved', async () => {
        await signupAndLogin()

        const token = await forgotPassword()

        vi.spyOn(users, 'update').mockReturnValueOnce(throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14, details: 'No connection established' })))

        expect((await reset(token)).status).toBe(500)
        expect((await reset(token)).status).toBe(204)
        expect((await reset(token)).body.message).toBe('This password reset link is invalid or has expired.')
        expect((await login('jane@example.com', 'brand new password')).status).toBe(200)
      })

      it('lets the owner log in after a reset, though someone locked the account with wrong passwords', async () => {
        await signupAndLogin()

        for (let attempt = 0; attempt < RATE_LIMITS.loginFailuresPerAccountAndIp.limit; attempt++) await login('jane@example.com', 'wrong password')

        expect((await login()).status).toBe(429)

        await reset(await forgotPassword())

        expect((await login('jane@example.com', 'brand new password')).status).toBe(200)
      })

      it.each([
        ['a made-up token', async () => 'made-up'],
        [
          'the token of an earlier link',
          async () => {
            const earlier = await forgotPassword()

            await forgotPassword()

            return earlier
          }
        ],
        [
          'a link of a deleted account',
          async () => {
            const token = await forgotPassword()

            users.rows.length = 0

            return token
          }
        ]
      ])('refuses %s', async (_, tokenOf) => {
        await signupAndLogin()

        expect((await reset(await tokenOf())).body.message).toBe('This password reset link is invalid or has expired.')
      })

      it('refuses a link sent before the password changed, to the same account', async () => {
        const { cookie } = await signupAndLogin()
        const token = await forgotPassword()

        await call('put', '/me/password', { body: { currentPassword: PASSWORD, newPassword: 'new password 1', confirmPassword: 'new password 1' }, cookie })

        expect((await reset(token)).body.message).toBe('This password reset link is invalid or has expired.')
      })

      it('limits reset requests per account, known or not, so that no inbox gets flooded', async () => {
        await signupAndLogin()

        for (let attempt = 0; attempt < RATE_LIMITS.forgotPasswordPerAccount.limit; attempt++) {
          expect((await forgot('jane@example.com', { 'x-forwarded-for': `10.0.0.${attempt}` })).status).toBe(202)
        }

        expectError(await forgot('JANE@example.com', { 'x-forwarded-for': '10.0.1.1' }), 429, 'TOO_MANY_REQUESTS')
      })

      it('limits resets per client address', async () => {
        for (let attempt = 0; attempt < RATE_LIMITS.resetPasswordPerIp.limit; attempt++) await reset('made-up')

        expect((await reset('made-up')).status).toBe(429)
      })
    })
  })

  describe('posts and comments', () => {
    it('creates, reads, updates and deletes posts and comments', async () => {
      const { user, cookie } = await signupAndLogin()

      const created = await call('post', '/posts', { body: { title: 'Hello', body: 'World', published: true }, cookie, query: { expand: 'author' } })
      const post = created.body

      expect(created.status).toBe(201)
      expect(post).toEqual({
        id: expect.any(String),
        title: 'Hello',
        body: 'World',
        published: true,
        authorId: user.id,
        author: { id: user.id, name: 'Jane', age: 30, createdAt: user.createdAt, updatedAt: user.updatedAt, version: 0 },
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        version: 0
      })
      // Others see the author without their email
      expect(post.author).not.toHaveProperty('email')

      const comment = await call('post', '/comments', { body: { text: 'Nice', postId: post.id }, cookie, query: { expand: ['author', 'post'] } })
      const commentId = comment.body.id

      expect(comment.status).toBe(201)
      expect(comment.body).toEqual(
        expect.objectContaining({ id: commentId, text: 'Nice', authorId: user.id, postId: post.id, author: expect.objectContaining({ id: user.id }), post: expect.objectContaining({ id: post.id }) })
      )
      expect(comments.rows[0]).toEqual(expect.objectContaining({ text: 'Nice', post: post.id, author: user.id }))

      expect((await call('get', `/posts/${post.id}`)).body).toEqual(expect.objectContaining({ id: post.id, title: 'Hello' }))
      expect((await call('get', `/posts/${post.id}`)).body).not.toHaveProperty('author')
      expect((await call('get', `/posts/${post.id}/comments`, { query: { q: 'nice', first: 1, after: 'x' } })).body.data.map(({ text }) => text)).toEqual(['Nice'])
      expect((await call('get', '/posts', { query: { q: 'hello' } })).body.data).toHaveLength(1)
      expect((await call('get', '/posts/count', { query: { q: 'hello' } })).body).toEqual({ count: 1 })
      expect((await call('get', '/me/posts', { cookie, query: { q: 'hello' } })).body.data).toHaveLength(1)
      expect((await call('get', '/comments', { query: { q: 'nice' } })).body.data).toHaveLength(1)
      expect((await call('get', '/comments/count', { query: { q: 'nice' } })).body).toEqual({ count: 1 })
      expect((await call('get', `/comments/${commentId}`, { query: { expand: 'author' } })).body.author.name).toBe('Jane')
      expect((await call('get', '/comments/count')).body).toEqual({ count: 1 })

      // A client's where input is combined with the scoping condition, so it can't widen /me/posts to other authors
      expect((await call('get', '/me/posts', { cookie, query: { where: { authorId: { equals: randomUUID() } } } })).body.data).toHaveLength(0)

      const updatedPost = await call('patch', `/posts/${post.id}`, { body: { title: 'Hello again' }, cookie })

      expect(updatedPost.body).toEqual(expect.objectContaining({ title: 'Hello again', version: 1 }))

      const updatedComment = await call('patch', `/comments/${commentId}`, { body: { text: 'Very nice' }, cookie })

      expect(updatedComment.body.text).toBe('Very nice')

      expect((await call('delete', `/comments/${commentId}`, { cookie })).status).toBe(204)
      expect((await call('delete', `/posts/${post.id}`, { cookie })).status).toBe(204)
      expect(posts.rows).toEqual([])
      expect(comments.rows).toEqual([])
    })

    it("refuses to change another user's post or comment", async () => {
      const { cookie: owner } = await signupAndLogin('owner@example.com')
      const { cookie: other } = await signupAndLogin('other@example.com')

      const post = (await call('post', '/posts', { body: { title: 'Mine', body: 'Body', published: true }, cookie: owner })).body
      const comment = (await call('post', '/comments', { body: { text: 'Mine', postId: post.id }, cookie: owner })).body

      expectError(await call('patch', `/posts/${post.id}`, { body: { title: 'Theirs' }, cookie: other }), 403, 'FORBIDDEN')
      expectError(await call('patch', `/comments/${comment.id}`, { body: { text: 'Theirs' }, cookie: other }), 403, 'FORBIDDEN')
      expectError(await call('delete', `/posts/${post.id}`, { cookie: other }), 404, 'NOT_FOUND', 'Record not found.')
      expectError(await call('delete', `/comments/${comment.id}`, { cookie: other }), 404, 'NOT_FOUND', 'Record not found.')
      expect(posts.rows).toHaveLength(1)
      expect(comments.rows).toHaveLength(1)
    })

    describe('drafts', () => {
      const write = async (cookie: string, title: string, published: boolean) => (await call('post', '/posts', { body: { title, body: 'Body', published }, cookie })).body

      it('shows a draft to its author only', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const draft = await write(author.cookie, 'Draft', false)
        await write(author.cookie, 'Published', true)

        const titles = async (path: string, cookie?: string) => (await call('get', path, { cookie })).body.data.map(({ title }) => title).sort()

        expect(await titles('/posts')).toEqual(['Published'])
        expect(await titles('/posts', other.cookie)).toEqual(['Published'])
        expect(await titles('/posts', author.cookie)).toEqual(['Draft', 'Published'])
        expect(await titles(`/users/${author.user.id}/posts`, other.cookie)).toEqual(['Published'])
        expect(await titles(`/users/${author.user.id}/posts`, author.cookie)).toEqual(['Draft', 'Published'])

        expect((await call('get', '/posts/count')).body).toEqual({ count: 1 })
        expect((await call('get', '/posts/count', { cookie: author.cookie })).body).toEqual({ count: 2 })

        expectError(await call('get', `/posts/${draft.id}`), 404, 'NOT_FOUND', 'Record not found.')
        expectError(await call('get', `/posts/${draft.id}`, { cookie: other.cookie }), 404, 'NOT_FOUND', 'Record not found.')
        expect((await call('get', `/posts/${draft.id}`, { cookie: author.cookie })).body.title).toBe('Draft')
      })

      it('asks for a refresh, rather than hiding drafts, when the access token is no longer valid', async () => {
        expectUnauthorized(await call('get', '/posts', { cookie: 'access-token=expired' }))
        expectUnauthorized(await call('get', `/posts/${randomUUID()}`, { cookie: 'access-token=expired' }))
        expectUnauthorized(await call('get', '/comments', { cookie: 'access-token=expired' }))
      })

      it("refuses a comment on another user's draft, or on no post", async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const draft = await write(author.cookie, 'Draft', false)

        for (const postId of [draft.id, randomUUID()]) {
          expectError(await call('post', '/comments', { body: { text: 'Peek', postId }, cookie: other.cookie }), 400, 'BAD_USER_INPUT', 'Post not found.')
        }

        expect((await call('post', '/comments', { body: { text: 'Note to self', postId: draft.id }, cookie: author.cookie })).status).toBe(201)
        expect(comments.rows).toEqual([expect.objectContaining({ text: 'Note to self', postDraft: true, postAuthor: author.user.id })])
      })

      it('hides the comments of a post while it is a draft, but from its author, and shows them once it is published again', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = await write(author.cookie, 'Published', true)
        const comment = (await call('post', '/comments', { body: { text: 'Nice', postId: post.id }, cookie: other.cookie })).body

        const texts = async (path: string, cookie?: string) => (await call('get', path, { cookie })).body.data.map(({ text }) => text)
        const visible = async (cookie?: string) => ({
          list: await texts('/comments', cookie),
          ofPost: await texts(`/posts/${post.id}/comments`, cookie),
          count: (await call('get', '/comments/count', { cookie })).body.count,
          one: (await call('get', `/comments/${comment.id}`, { cookie })).status
        })

        expect((await call('patch', `/posts/${post.id}`, { body: { published: false }, cookie: author.cookie })).status).toBe(200)

        const hidden = { list: [], ofPost: [], count: 0, one: 404 }
        expect(await visible()).toEqual(hidden)
        expect(await visible(other.cookie)).toEqual(hidden)
        expect(await visible(author.cookie)).toEqual({ list: ['Nice'], ofPost: ['Nice'], count: 1, one: 200 })
        expect(await texts(`/users/${other.user.id}/comments`, other.cookie)).toEqual([])

        expect((await call('patch', `/posts/${post.id}`, { body: { published: true }, cookie: author.cookie })).status).toBe(200)
        expect(await visible()).toEqual({ list: ['Nice'], ofPost: ['Nice'], count: 1, one: 200 })
      })

      const unavailable = () => throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14, details: 'No connection established' }))

      it('shows the comments again when the post cannot be unpublished', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = await write(author.cookie, 'Published', true)
        await call('post', '/comments', { body: { text: 'Nice', postId: post.id }, cookie: other.cookie })
        vi.spyOn(posts, 'update').mockReturnValueOnce(unavailable())

        expectError(await call('patch', `/posts/${post.id}`, { body: { published: false }, cookie: author.cookie }), 500, 'INTERNAL_SERVER_ERROR')
        expect(comments.calls.filter(({ method }) => method === 'setPostVisibility').map(({ args }) => args[0].draft)).toEqual([true, false])
        expect((await call('get', '/comments/count')).body.count).toBe(1)
      })

      it('takes back a new comment that cannot be hidden, on a post unpublished meanwhile', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = await write(author.cookie, 'Published', true)
        // Unpublished between createComment's look at the post and the comment's creation
        vi.spyOn(comments, 'create').mockImplementationOnce((data) => {
          posts.rows[0].published = false

          return FakeService.prototype.create.call(comments, data)
        })
        vi.spyOn(comments, 'setPostVisibility').mockReturnValueOnce(unavailable())

        expectError(await call('post', '/comments', { body: { text: 'Too late', postId: post.id }, cookie: other.cookie }), 500, 'INTERNAL_SERVER_ERROR')
        expect(comments.rows).toEqual([])
      })

      it('hides a new comment on a post unpublished meanwhile', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = await write(author.cookie, 'Published', true)
        vi.spyOn(comments, 'create').mockImplementationOnce((data) => {
          posts.rows[0].published = false

          return FakeService.prototype.create.call(comments, data)
        })

        const created = await call('post', '/comments', { body: { text: 'Too late', postId: post.id }, cookie: other.cookie })

        expect(created.status).toBe(201)
        expect(comments.rows).toEqual([expect.objectContaining({ text: 'Too late', postDraft: true, postAuthor: author.user.id })])
        expect((await call('get', '/comments/count')).body.count).toBe(0)
      })

      it('shows the comments again when hiding them fails part way', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = await write(author.cookie, 'Published', true)
        await call('post', '/comments', { body: { text: 'Nice', postId: post.id }, cookie: other.cookie })
        vi.spyOn(comments, 'setPostVisibility').mockImplementationOnce((visibility) => {
          FakeService.prototype.setPostVisibility.call(comments, visibility)

          return unavailable()
        })

        expectError(await call('patch', `/posts/${post.id}`, { body: { published: false }, cookie: author.cookie }), 500, 'INTERNAL_SERVER_ERROR')
        expect(posts.rows[0].published).toBe(true)
        expect((await call('get', '/comments/count')).body.count).toBe(1)
      })

      it('hides a comment created while its post was being unpublished', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = await write(author.cookie, 'Published', true)
        // Created between the hiding of the post's comments and the post's change, by someone who found it published
        vi.spyOn(posts, 'update').mockImplementationOnce((query, metadata) => {
          comments.rows.push({ id: randomUUID(), text: 'Meanwhile', post: post.id, author: other.user.id, postDraft: false, postAuthor: author.user.id, version: 0 })

          return FakeService.prototype.update.call(posts, query, metadata)
        })

        expect((await call('patch', `/posts/${post.id}`, { body: { published: false }, cookie: author.cookie })).status).toBe(200)
        expect((await call('get', '/comments/count')).body.count).toBe(0)
      })

      it('takes back a new comment on a post deleted meanwhile', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = await write(author.cookie, 'Published', true)
        vi.spyOn(comments, 'create').mockImplementationOnce((data) => {
          posts.rows.length = 0

          return FakeService.prototype.create.call(comments, data)
        })

        expectError(await call('post', '/comments', { body: { text: 'Too late', postId: post.id }, cookie: other.cookie }), 400, 'BAD_USER_INPUT', 'Post not found.')
        expect(comments.rows).toEqual([])
      })

      it('takes back a new comment when its post cannot be read again', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = await write(author.cookie, 'Published', true)
        vi.spyOn(posts, 'findUnique')
          .mockImplementationOnce((query) => FakeService.prototype.findUnique.call(posts, query))
          .mockReturnValueOnce(unavailable())

        expectError(await call('post', '/comments', { body: { text: 'Unsure', postId: post.id }, cookie: other.cookie }), 500, 'INTERNAL_SERVER_ERROR')
        expect(comments.rows).toEqual([])
      })

      it('shows a new comment on a draft published meanwhile', async () => {
        const author = await signupAndLogin()
        const draft = await write(author.cookie, 'Draft', false)
        vi.spyOn(comments, 'create').mockImplementationOnce((data) => {
          posts.rows[0].published = true

          return FakeService.prototype.create.call(comments, data)
        })

        expect((await call('post', '/comments', { body: { text: 'First', postId: draft.id }, cookie: author.cookie })).status).toBe(201)
        expect((await call('get', '/comments/count')).body.count).toBe(1)
      })

      it("does not hide the comments of another user's post", async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = await write(author.cookie, 'Published', true)
        await call('post', '/comments', { body: { text: 'Nice', postId: post.id }, cookie: other.cookie })

        expect((await call('patch', `/posts/${post.id}`, { body: { published: false }, cookie: other.cookie })).status).toBe(403)
        expect(comments.calls.filter(({ method }) => method === 'setPostVisibility')).toEqual([])
        expect((await call('get', '/comments/count')).body.count).toBe(1)
      })
    })

    describe('deleting', () => {
      it('deletes the comments of a deleted post', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = (await call('post', '/posts', { body: { title: 'Short lived', body: '', published: true }, cookie: author.cookie })).body
        await call('post', '/comments', { body: { text: 'Gone soon', postId: post.id }, cookie: other.cookie })

        expect((await call('delete', `/posts/${post.id}`, { cookie: author.cookie })).status).toBe(204)
        expect(comments.rows).toEqual([])
      })

      it('deletes everything an account wrote with it, and the comments others left on its posts', async () => {
        const author = await signupAndLogin()
        const other = await signupAndLogin('rafa@example.com')
        const post = (await call('post', '/posts', { body: { title: 'Mine', body: '', published: true }, cookie: author.cookie })).body
        const theirs = (await call('post', '/posts', { body: { title: 'Theirs', body: '', published: true }, cookie: other.cookie })).body
        await call('post', '/comments', { body: { text: 'On mine', postId: post.id }, cookie: other.cookie })
        await call('post', '/comments', { body: { text: 'On theirs', postId: theirs.id }, cookie: author.cookie })
        await call('post', '/comments', { body: { text: 'Kept', postId: theirs.id }, cookie: other.cookie })

        const deleted = await call('delete', '/me', { cookie: author.cookie })

        expect(deleted.status).toBe(204)
        expect(deleted.cookies.some((cookie) => cookie.startsWith('access-token=;'))).toBe(true)
        expect(posts.rows.map(({ title }) => title)).toEqual(['Theirs'])
        expect(comments.rows.map(({ text }) => text)).toEqual(['Kept'])
        expect(users.rows.map(({ email }) => email)).toEqual(['rafa@example.com'])
      })
    })

    describe('input limits', () => {
      it.each([
        ['an empty title', { title: '', body: 'Body', published: true }, 'title must be longer than or equal to 1 characters'],
        ['a title that is too long', { title: 'a'.repeat(201), body: 'Body', published: true }, 'title must be shorter than or equal to 200 characters'],
        ['a body that is too long', { title: 'Title', body: 'a'.repeat(20001), published: true }, 'body must be shorter than or equal to 20000 characters']
      ])('refuses a post with %s', async (_, body, message) => {
        const { cookie } = await signupAndLogin()

        expectError(await call('post', '/posts', { body, cookie }), 400, 'BAD_REQUEST', [message])
      })

      it.each([
        ['an empty comment', '', 'text must be longer than or equal to 1 characters'],
        ['a comment that is too long', 'a'.repeat(2001), 'text must be shorter than or equal to 2000 characters']
      ])('refuses %s', async (_, text, message) => {
        const { cookie } = await signupAndLogin()

        expectError(await call('post', '/comments', { body: { text, postId: randomUUID() }, cookie }), 400, 'BAD_REQUEST', [message])
      })

      it('refuses a password over 72 bytes, rather than cutting it short', async () => {
        // 37 characters, but 74 bytes
        const result = await call('post', '/auth/signup', { body: { name: 'Jane', email: 'jane@example.com', password: 'é'.repeat(37) } })

        expectError(result, 400, 'BAD_USER_INPUT', 'Password must be at most 72 bytes.')
        expect(users.rows).toEqual([])
      })

      it.each([
        ['a name that is too long', { name: 'a'.repeat(101) }, 'name must be shorter than or equal to 100 characters'],
        ['an age over 150', { age: 151 }, 'age must not be greater than 150']
      ])('refuses a signup with %s', async (_, fields, message) => {
        expectError(await call('post', '/auth/signup', { body: { name: 'Jane', email: 'jane@example.com', password: PASSWORD, ...fields } }), 400, 'BAD_REQUEST', [message])
      })
    })

    it("maps the API's field names to the services' own in filters and orders", async () => {
      const authorId = randomUUID()
      const postId = randomUUID()

      await call('get', '/posts', {
        query: { where: { OR: [{ authorId: { equals: authorId } }, { NOT: [{ published: { equals: false } }] }] }, orderBy: JSON.stringify([{ authorId: 'asc', title: 'desc' }]) }
      })
      await call('get', '/comments/count', { query: { where: { AND: [{ postId: { in: [postId] } }, { authorId: { not: { equals: authorId } } }] } } })

      expect(posts.calls[0].args[0]).toEqual({
        // Within what an anonymous reader may see: the published posts
        where: JSON.stringify({ AND: [{ published: true }, { OR: [{ author: { equals: authorId } }, { NOT: [{ published: { equals: false } }] }] }] }),
        orderBy: JSON.stringify([{ author: 'asc' }, { title: 'desc' }])
      })
      // Within what an anonymous reader may see: the comments on published posts
      expect(comments.calls[0].args[0]).toEqual({ where: JSON.stringify({ AND: [{ postDraft: false }, { AND: [{ post: { in: [postId] } }, { author: { not: { equals: authorId } } }] }] }) })
    })

    it('refuses a comment on a post that is not a UUID', async () => {
      const { cookie } = await signupAndLogin()

      expectError(await call('post', '/comments', { body: { text: 'Nice', postId: 'nope' }, cookie }), 400, 'BAD_REQUEST', ['postId must be a UUID'])
    })
  })

  describe('expand', () => {
    const now = new Date().toISOString()
    const seed = (service: FakeService, row: Record<string, any>) => service.rows.push({ createdAt: now, updatedAt: now, version: 0, ...row })
    const callsTo = (service: FakeService, method: string) => service.calls.filter((call) => call.method === method)

    const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${prefix}${String(index + 1).padStart(11, '0')}`)
    const [u1, u2, u3] = ids('a', 3)
    const postIds = ids('b', 6)
    const commentIds = ids('c', 6)

    // Users, posts and comments, and no calls to the services yet
    beforeEach(async () => {
      for (const [index, id] of [u1, u2, u3].entries()) seed(users, { id, name: `User ${index + 1}`, email: `user${index + 1}@example.com` })
      postIds.forEach((id, index) => seed(posts, { id, title: `Post ${index + 1}`, body: 'Body', published: true, author: [u1, u2, u3][(index + 1) % 3] }))
      commentIds.forEach((id, index) => seed(comments, { id, text: `Comment ${index + 1}`, post: postIds[index], author: [u1, u2][(index + 1) % 2] }))

      for (const service of [users, posts, comments]) service.calls.length = 0
    })

    it('loads the authors of a page of posts with one call to the users service', async () => {
      const { body } = await call('get', '/posts', { query: { expand: 'author' } })

      expect(body.data.map((post) => [post.title, post.author.name])).toEqual([
        ['Post 1', 'User 2'],
        ['Post 2', 'User 3'],
        ['Post 3', 'User 1'],
        ['Post 4', 'User 2'],
        ['Post 5', 'User 3'],
        ['Post 6', 'User 1']
      ])
      expect(callsTo(users, 'findUnique')).toHaveLength(0)
      expect(callsTo(users, 'findMany').map(({ args }) => args[0])).toEqual([{ where: JSON.stringify({ id: { in: [u2, u3, u1] } }), take: 3 }])
    })

    it('loads the posts and authors of a page of comments with one call to each service', async () => {
      const { body } = await call('get', '/comments', { query: { expand: 'author,post' } })

      expect(body.data[0]).toEqual(
        expect.objectContaining({ id: commentIds[0], post: expect.objectContaining({ id: postIds[0], title: 'Post 1', authorId: u2 }), author: expect.objectContaining({ name: 'User 2' }) })
      )
      expect(callsTo(posts, 'findUnique')).toHaveLength(0)
      expect(callsTo(posts, 'findMany')).toHaveLength(1)
      expect(callsTo(users, 'findMany')).toHaveLength(1)
    })

    it('loads nothing more without expand', async () => {
      const { body } = await call('get', '/comments')

      expect(body.data[0]).toEqual({ id: commentIds[0], text: 'Comment 1', authorId: u2, postId: postIds[0], createdAt: now, updatedAt: now, version: 0 })
      expect(users.calls).toEqual([])
      expect(callsTo(posts, 'findMany')).toEqual([])
    })

    it('fails a request whose related record does not exist', async () => {
      seed(posts, { id: randomUUID(), title: 'Orphan', body: 'Body', published: true, author: randomUUID() })

      expectError(await call('get', '/posts', { query: { expand: 'author' } }), 404, 'NOT_FOUND', 'Record not found.')
      // Every author in one batch, the missing one included
      expect(callsTo(users, 'findMany')).toHaveLength(1)
    })
  })

  describe('search', () => {
    const now = new Date().toISOString()
    const seed = (service: FakeService, row: Record<string, any>) => service.rows.push({ createdAt: now, updatedAt: now, version: 0, ...row })
    const hit = (type: string, id: string, cursor = id) => ({ type, id, score: 1.5, cursor, highlights: [{ field: 'title', parts: [{ text: 'zebra', match: true }] }] })
    const answer = (hits: ReturnType<typeof hit>[], more: Record<string, unknown> = {}) => search.search.mockReturnValueOnce(of({ hits, totalCount: hits.length, hasNextPage: false, ...more }))

    const author = '00000000-0000-4000-8000-a00000000001'
    const reader = '00000000-0000-4000-8000-a00000000002'
    const published = '00000000-0000-4000-8000-b00000000001'
    const draft = '00000000-0000-4000-8000-b00000000002'
    const onPublished = '00000000-0000-4000-8000-c00000000001'
    const onDraft = '00000000-0000-4000-8000-c00000000002'

    beforeEach(() => {
      seed(users, { id: author, name: 'Zebra Author', email: 'author@example.com' })
      seed(users, { id: reader, name: 'Reader', email: 'reader@example.com' })
      seed(posts, { id: published, title: 'Zebra crossing', body: 'Body', published: true, author })
      seed(posts, { id: draft, title: 'Zebra draft', body: 'Body', published: false, author })
      seed(comments, { id: onPublished, text: 'Zebra comment', post: published, author: reader, postDraft: false, postAuthor: author })
      seed(comments, { id: onDraft, text: 'Zebra note', post: draft, author, postDraft: true, postAuthor: author })
    })

    it('answers the records found, in the order of the search, with their authors and without emails', async () => {
      answer([hit('RECORD_TYPE_COMMENT', onPublished), hit('RECORD_TYPE_POST', published), hit('RECORD_TYPE_USER', author)], { totalCount: 7, hasNextPage: true })

      const { status, body } = await call('get', '/search', { query: { q: 'zebra', type: 'post,comment,user', author, sort: 'newest', first: '3', after: 'previous', from: '2026-01-01T00:00:00Z' } })

      expect(status).toBe(200)
      expect(search.search).toHaveBeenCalledWith({
        query: 'zebra',
        types: ['RECORD_TYPE_POST', 'RECORD_TYPE_COMMENT', 'RECORD_TYPE_USER'],
        author,
        from: '2026-01-01T00:00:00Z',
        to: undefined,
        sort: 'SEARCH_SORT_NEWEST',
        first: 3,
        after: 'previous',
        viewer: ''
      })
      expect(body.data.map(({ type }) => type)).toEqual(['comment', 'post', 'user'])
      expect(body.data[0]).toEqual({
        type: 'comment',
        score: 1.5,
        cursor: onPublished,
        highlights: [{ field: 'title', parts: [{ text: 'zebra', match: true }] }],
        comment: expect.objectContaining({ id: onPublished, text: 'Zebra comment', author: expect.objectContaining({ name: 'Reader' }), post: expect.objectContaining({ id: published }) })
      })
      expect(body.data[1].post).toEqual(expect.objectContaining({ id: published, author: expect.objectContaining({ id: author, name: 'Zebra Author' }) }))
      expect(body.data[2].user).toEqual(expect.objectContaining({ id: author, name: 'Zebra Author' }))
      expect(JSON.stringify(body)).not.toContain('@example.com')
      expect(body.pageInfo).toEqual({ startCursor: onPublished, endCursor: author, hasNextPage: true, hasPreviousPage: true })
      expect(body.totalCount).toBe(7)
    })

    it('looks up the records of a page with one call per service and relation', async () => {
      answer([hit('RECORD_TYPE_POST', published), hit('RECORD_TYPE_COMMENT', onPublished), hit('RECORD_TYPE_USER', reader)])
      for (const service of [users, posts, comments]) service.calls.length = 0

      await call('get', '/search', { query: { q: 'zebra' } })

      // The posts found, then the posts of the comments found
      expect(posts.calls.map(({ method }) => method)).toEqual(['findMany', 'findMany'])
      expect(comments.calls.map(({ method }) => method)).toEqual(['findMany'])
      expect(users.calls.map(({ method }) => method)).toEqual(['findMany'])
    })

    it('leaves out a draft, and the comments on it, for anyone but its author', async () => {
      const found = [hit('RECORD_TYPE_POST', draft), hit('RECORD_TYPE_COMMENT', onDraft), hit('RECORD_TYPE_POST', published)]

      answer(found)
      const visitor = (await call('get', '/search', { query: { q: 'zebra' } })).body

      expect(visitor.data.map(({ post, comment }) => (post ?? comment).id)).toEqual([published])
      // What is left out is not counted either
      expect(visitor.totalCount).toBe(1)

      const { cookie, user } = await signupAndLogin('someone@example.com')

      answer(found)
      expect((await call('get', '/search', { query: { q: 'zebra' }, cookie })).body.data.map(({ post, comment }) => (post ?? comment).id)).toEqual([published])
      expect(search.search).toHaveBeenLastCalledWith(expect.objectContaining({ viewer: user.id }))
    })

    it('answers the author their draft and the comments on it', async () => {
      const { cookie, user } = await signupAndLogin('author@example.org')

      posts.rows.find((row) => row.id === draft).author = user.id
      comments.rows.find((row) => row.id === onDraft).postAuthor = user.id
      answer([hit('RECORD_TYPE_POST', draft), hit('RECORD_TYPE_COMMENT', onDraft)])

      const { body } = await call('get', '/search', { query: { q: 'zebra' }, cookie })

      expect(body.data.map(({ type }) => type)).toEqual(['post', 'comment'])
      expect(body.data[1].comment.post).toEqual(expect.objectContaining({ id: draft, published: false }))
    })

    it('leaves out the records deleted since they were indexed', async () => {
      answer([hit('RECORD_TYPE_POST', randomUUID()), hit('RECORD_TYPE_COMMENT', randomUUID()), hit('RECORD_TYPE_USER', randomUUID()), hit('RECORD_TYPE_POST', published)])

      const { status, body } = await call('get', '/search', { query: { q: 'zebra' } })

      expect(status).toBe(200)
      expect(body.data.map(({ post }) => post.id)).toEqual([published])
      expect(body.totalCount).toBe(1)
    })

    it.each([
      ['an empty query', { q: '' }],
      ['no query', {}],
      ['a query over 200 characters', { q: 'z'.repeat(201) }],
      ['an unknown type', { q: 'zebra', type: 'video' }],
      ['an author that is not an id', { q: 'zebra', author: 'someone' }],
      ['a date that is not ISO 8601', { q: 'zebra', from: 'yesterday' }],
      ['a page over 50', { q: 'zebra', first: '51' }],
      ['an unknown sort', { q: 'zebra', sort: 'oldest' }]
    ])('refuses %s', async (_, query) => {
      expectError(await call('get', '/search', { query }), 400, 'BAD_REQUEST')
      expect(search.search).not.toHaveBeenCalled()
    })

    it('shows the search service’s refusal of a query', async () => {
      search.search.mockReturnValueOnce(throwError(() => Object.assign(new Error('3 INVALID_ARGUMENT'), { code: 3, details: 'The cursor is invalid.' })))

      expectError(await call('get', '/search', { query: { q: 'zebra', after: 'forged' } }), 400, 'BAD_USER_INPUT', 'The cursor is invalid.')
    })

    it.each([
      ['UNAVAILABLE', 14],
      ['DEADLINE_EXCEEDED', 4]
    ])('answers SERVICE_UNAVAILABLE while search is down (%s)', async (_, code) => {
      search.search.mockReturnValueOnce(throwError(() => Object.assign(new Error(`${code} down`), { code, details: 'down' })))

      expectError(await call('get', '/search', { query: { q: 'zebra' } }), 503, 'SERVICE_UNAVAILABLE', 'Search is unavailable right now. Try again in a moment.')
      // The rest of the API goes on
      expect((await call('get', '/posts')).status).toBe(200)
    })

    it('masks any other failure of the search service', async () => {
      search.search.mockReturnValueOnce(throwError(() => Object.assign(new Error('13 INTERNAL'), { code: 13, details: 'boom' })))

      expectError(await call('get', '/search', { query: { q: 'zebra' } }), 500, 'INTERNAL_SERVER_ERROR', 'Unexpected error.')
    })

    it('limits searches per client address', async () => {
      const { limit, windowMs } = RATE_LIMITS.searchPerIp

      await redis.set('ratelimit:searchPerIp:10.0.8.1', limit, 'PX', windowMs)

      const limited = await call('get', '/search', { query: { q: 'zebra' }, headers: { 'x-forwarded-for': '10.0.8.1' } })

      expectError(limited, 429, 'TOO_MANY_REQUESTS', 'Too many attempts. Try again later.')
      expect(Number(limited.response.get('retry-after'))).toBeGreaterThan(0)
      expect(search.search).not.toHaveBeenCalled()
      expect((await call('get', '/search', { query: { q: 'zebra' }, headers: { 'x-forwarded-for': '10.0.8.2' } })).status).toBe(200)
    })
  })

  describe('event streams', () => {
    let streams: EventStreamReader[] = []

    const open = async (path: string, headers: Record<string, string> = {}) => {
      const stream = await openEventStream(`${url.replace(/\/$/, '')}${path}`, headers)

      streams.push(stream)

      return stream
    }

    afterEach(() => {
      streams.forEach((stream) => stream.close())
      streams = []
    })

    const createPost = async (cookie: string, title: string, published = true) => (await call('post', '/posts', { body: { title, body: 'Post', published }, cookie })).body

    it('streams new published posts, never drafts, and the comments of the post it follows', async () => {
      const { cookie } = await signupAndLogin()

      const postStream = await open('/posts/events?expand=author')

      expect(postStream.response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
      expect(postStream.response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/)

      await createPost(cookie, 'Draft', false)
      const live = await createPost(cookie, 'Live')

      await expect(postStream.next()).resolves.toEqual({ event: 'post-added', data: expect.objectContaining({ id: live.id, title: 'Live', author: expect.objectContaining({ name: 'Jane' }) }) })

      const commentStream = await open(`/posts/${live.id}/comments/events`)

      await call('post', '/comments', { body: { text: 'Elsewhere', postId: randomUUID() }, cookie })
      await call('post', '/comments', { body: { text: 'Here', postId: live.id }, cookie })

      await expect(commentStream.next()).resolves.toEqual({ event: 'comment-added', data: expect.objectContaining({ text: 'Here', postId: live.id }) })
    })

    it('loads afresh for each event', async () => {
      const { user, cookie } = await signupAndLogin()
      const stream = await open('/posts/events?expand=author')

      await createPost(cookie, 'One')
      const first = await stream.next()

      users.rows.find((row) => row.id === user.id).name = 'Janet'
      await createPost(cookie, 'Two')
      const second = await stream.next()

      expect([first, second].map(({ data }: any) => [data.title, data.author.name])).toEqual([
        ['One', 'Jane'],
        ['Two', 'Janet']
      ])
    })

    it('announces a post when it is published, never while it is a draft', async () => {
      const { cookie } = await signupAndLogin()
      const stream = await open('/posts/events')

      const update = (id: string, body: Record<string, unknown>) => call('patch', `/posts/${id}`, { body, cookie })

      const draft = (await createPost(cookie, 'Draft', false)).id

      await update(draft, { title: 'Still a draft' })
      await update(draft, { published: false })
      await update(draft, { title: 'Published', published: true })
      // Already public: saving it as published again is not a new post
      await update(draft, { published: true })

      const unpublished = (await createPost(cookie, 'Withdrawn')).id

      await update(unpublished, { published: false })
      await update(unpublished, { title: 'Republished', published: true })

      await createPost(cookie, 'Last')

      const titles: string[] = []

      while (titles.at(-1) !== 'Last') titles.push(((await stream.next()).data as any).title)

      expect(titles).toEqual(['Published', 'Withdrawn', 'Republished', 'Last'])
    })

    it('announces a published draft once, even when its comments cannot be shown at first', async () => {
      const { cookie } = await signupAndLogin()
      const stream = await open('/posts/events')
      const draft = (await createPost(cookie, 'Draft', false)).id
      vi.spyOn(comments, 'setPostVisibility').mockReturnValueOnce(throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14, details: 'No connection established' })))

      // The client retries the failed update: the post is published by then
      expect((await call('patch', `/posts/${draft}`, { body: { title: 'Published', published: true }, cookie })).status).toBe(500)
      expect((await call('patch', `/posts/${draft}`, { body: { published: true }, cookie })).status).toBe(200)
      await createPost(cookie, 'Last')

      const titles: string[] = []

      while (titles.at(-1) !== 'Last') titles.push(((await stream.next()).data as any).title)

      expect(titles).toEqual(['Published', 'Last'])
    })

    it('skips an event whose related records cannot load, and carries on', async () => {
      const { cookie } = await signupAndLogin()
      const stream = await open('/posts/events?expand=author')

      const findMany = vi.spyOn(users, 'findMany').mockReturnValueOnce(throwError(() => Object.assign(new Error('14 UNAVAILABLE'), { code: 14, details: 'No connection established' })))

      try {
        await createPost(cookie, 'Lost')
        await createPost(cookie, 'Kept')

        expect(((await stream.next()).data as any).title).toBe('Kept')
      } finally {
        findMany.mockRestore()
      }
    })

    it('shares a stream with an allowed origin only', async () => {
      const allowed = await open('/posts/events', { origin: ALLOWED_ORIGIN })
      const other = await open('/posts/events', { origin: 'https://evil.example' })

      expect(allowed.response.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN)
      expect(other.response.headers.get('access-control-allow-origin')).toBeNull()
    })

    it('refuses an invalid stream before opening it', async () => {
      expectError(await call('get', '/posts/events', { query: { expand: 'comments' } }), 400, 'BAD_REQUEST')
      expectError(await call('get', '/posts/nope/comments/events'), 400, 'BAD_REQUEST')
    })
  })
})
