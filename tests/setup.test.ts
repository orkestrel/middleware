import { describe, expect, it } from 'vitest'
import { createRecorder } from '@orkestrel/test'
import type { SessionState } from '@src/server'
import { InMemorySessionStore, Session, SessionControl } from '@src/server'
import {
	ContentTooLargeError,
	createSigner,
	HTTPError,
	signToken,
	verifyToken,
} from '@orkestrel/server'
import {
	buildControlRecord,
	buildCORSCases,
	buildCSRFCases,
	buildSessionControlScenarios,
	buildTestRequest,
	buildSession,
	buildStore,
	compressibleBody,
	CORS_SUBJECTS,
	createCountedStore,
	createEchoTerminal,
	createManualClock,
	createOversizedContext,
	createRecordingNext,
	createRecordingSigner,
	createRecordingTerminal,
	createTestContext,
	createTestTransport,
	createWritingTerminal,
	CSRF_SUBJECTS,
	decompress,
	ECHO_MARKER,
	fillLimiterStore,
	fillSessionStore,
	GROWTH_BATCH_ROUNDS,
	GROWTH_BATCHES,
	isAuthorizedSession,
	LIMITER_LIMITS,
	measureLimiterGrowth,
	measureStoreGrowth,
	MiddlewareValue,
	resolveSessionControlState,
	restoreMarkedSession,
	SESSION_CONTROL_EVENTS,
	SESSION_CONTROL_STATES,
	SESSION_CONTROL_SUBJECTS,
	SESSION_GROWTH_BOUND,
	timeLimiterInserts,
	issueToken,
	measureSessionGrowth,
	readChainStatus,
	runChain,
	TEST_BODY_LIMIT,
	TEST_SIGNER,
	timeSessionInserts,
} from './setup.js'

// ── tests/setup.ts — the host-independent middleware harness ──────────────────
//
// Proves the exported behavior `tests/src/server/middlewares.test.ts`
// drives its scenarios with: the fixed
// request origin, the context derivation and its cached capped body, the
// marker terminals, the recording continuation, the composition order, and the
// manual clock. Every expectation is derived by a route this module cannot
// share — a literal origin, a hand-written call order, the platform's own
// `JSON.parse` — so an assertion cannot pass merely because the harness agrees
// with itself.

describe('buildTestRequest', () => {
	it('joins the path and its query onto the fixed test origin and carries the init through', async () => {
		const request = buildTestRequest('/users?limit=2', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{"name":"ada"}',
		})
		expect(request.url).toBe('http://test.local/users?limit=2')
		expect(request.method).toBe('POST')
		expect(request.headers.get('content-type')).toBe('application/json')
		expect(await request.text()).toBe('{"name":"ada"}')
		expect(buildTestRequest('/').url).toBe('http://test.local/')
		expect(buildTestRequest('/').method).toBe('GET')
	})
})

describe('createTestContext', () => {
	it('derives the url and method from the request and threads the caller state object in place', () => {
		const state = { seen: 0 }
		const context = createTestContext(
			buildTestRequest('/users?limit=2', { method: 'DELETE' }),
			state,
		)
		expect(context.url.href).toBe('http://test.local/users?limit=2')
		expect(context.url.pathname).toBe('/users')
		expect(context.url.searchParams.get('limit')).toBe('2')
		expect(context.method).toBe('DELETE')
		expect(context.state).toBe(state)
		context.state.seen = 3
		expect(state.seen).toBe(3)
	})

	it('carries a plain connection by default, the connection it is given, and reports abort to its observer', () => {
		const request = buildTestRequest('/')
		expect(createTestContext(request, {}).connection).toEqual({ encrypted: false })
		const reasons: unknown[] = []
		const context = createTestContext(
			request,
			{},
			{
				connection: { ip: '192.0.2.10', encrypted: true },
				abort: (reason) => reasons.push(reason),
			},
		)
		expect(context.connection).toEqual({ ip: '192.0.2.10', encrypted: true })
		context.abort('stop')
		expect(reasons).toEqual(['stop'])
		expect(() => createTestContext(request, {}).abort('quiet')).not.toThrow()
	})

	it('reads the request body once and answers every later call from the same promise', async () => {
		const payload = '{"name":"ada","tags":["a","b"]}'
		const context = createTestContext(
			buildTestRequest('/users', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: payload,
			}),
			{},
		)
		const first = context.body()
		expect(context.body()).toBe(first)
		expect(await first).toEqual(JSON.parse(payload))
		// A `Request` body is readable once, so a chain calling `body()` twice
		// proves the cache rather than the peer's reader.
		expect(await context.body()).toEqual(JSON.parse(payload))
	})

	it('caps the body it reads at the harness limit — reading at the cap, refusing one byte past it', async () => {
		const atCap = createTestContext(
			buildTestRequest('/upload', {
				method: 'POST',
				headers: { 'content-type': 'text/plain' },
				body: 'a'.repeat(TEST_BODY_LIMIT),
			}),
			{},
		)
		const value = await atCap.body()
		if (typeof value !== 'string') throw new Error('a text body must read back as a string')
		expect(value).toHaveLength(TEST_BODY_LIMIT)

		const pastCap = createTestContext(
			buildTestRequest('/upload', {
				method: 'POST',
				headers: { 'content-type': 'text/plain' },
				body: 'a'.repeat(TEST_BODY_LIMIT + 1),
			}),
			{},
		)
		await expect(pastCap.body()).rejects.toBeInstanceOf(ContentTooLargeError)
	})
})

describe('createEchoTerminal', () => {
	it('answers the marker body at the default status and at a requested one', async () => {
		const context = createTestContext(buildTestRequest('/'), {})
		const answered = await createEchoTerminal()(buildTestRequest('/'), context)
		expect(answered.status).toBe(200)
		expect(await answered.text()).toBe('echo')
		expect(ECHO_MARKER).toBe('echo')

		const created = await createEchoTerminal(201)(buildTestRequest('/'), context)
		expect(created.status).toBe(201)
		expect(await created.text()).toBe('echo')
	})
})

describe('createRecordingTerminal', () => {
	it('records every request and context it is reached with and answers the marker', async () => {
		const terminal = createRecordingTerminal<{ seen: number }>(202)
		const firstRequest = buildTestRequest('/first')
		const firstContext = createTestContext(firstRequest, { seen: 1 })
		const secondRequest = buildTestRequest('/second', { method: 'DELETE' })
		const secondContext = createTestContext(secondRequest, { seen: 2 })

		expect(terminal.count).toBe(0)
		const response = await terminal.handler(firstRequest, firstContext)
		await terminal.handler(secondRequest, secondContext)

		expect(terminal.count).toBe(2)
		expect(terminal.calls[0]?.request).toBe(firstRequest)
		expect(terminal.calls[0]?.context).toBe(firstContext)
		expect(terminal.calls[1]?.request).toBe(secondRequest)
		expect(terminal.calls[1]?.context).toBe(secondContext)
		expect(response.status).toBe(202)
		expect(await response.text()).toBe('echo')
	})
})

describe('createRecordingNext', () => {
	it('records each call and answers with the response it was given', async () => {
		const downstream = new Response('downstream', { status: 202 })
		const recording = createRecordingNext(downstream)

		expect(await recording.next()).toBe(downstream)
		expect(await recording.next()).toBe(downstream)
		expect(recording.count).toBe(2)
		expect(recording.calls).toEqual([0, 0])

		const defaulted = await createRecordingNext().next()
		expect(defaulted.status).toBe(200)
		expect(await defaulted.text()).toBe('echo')
	})
})

describe('runChain', () => {
	it('runs the middleware outermost first around the terminal and returns the chain response', async () => {
		const trail: string[] = []
		const request = buildTestRequest('/orders')
		const context = createTestContext(request, { trail })
		const response = await runChain(
			[
				async (_driving, outer, next) => {
					trail.push(`outer:enter:${outer.method}`)
					const answer = await next()
					trail.push('outer:exit')
					return new Response(await answer.text(), {
						status: answer.status,
						headers: { 'x-outer': 'wrapped' },
					})
				},
				async (driving, inner, next) => {
					trail.push(`inner:${inner.method}:${new URL(driving.url).pathname}`)
					const answer = await next()
					trail.push('inner:exit')
					return answer
				},
			],
			async () => {
				trail.push('terminal')
				return new Response('reached', { status: 201 })
			},
			request,
			context,
		)

		expect(trail).toEqual([
			'outer:enter:GET',
			'inner:GET:/orders',
			'terminal',
			'inner:exit',
			'outer:exit',
		])
		expect(response.status).toBe(201)
		expect(await response.text()).toBe('reached')
		expect(response.headers.get('x-outer')).toBe('wrapped')
	})
})

describe('createManualClock', () => {
	it('starts at its start value, advances by each increment, and jumps to a set value', () => {
		const clock = createManualClock(500)
		expect(clock.clock()).toBe(500)
		clock.advance(250)
		clock.advance(0)
		expect(clock.clock()).toBe(750)
		clock.set(10)
		expect(clock.clock()).toBe(10)
		expect(createManualClock().clock()).toBe(0)
	})
})

describe('buildSession', () => {
	it('carries the given id and leaves the state empty when no mark is given', () => {
		const session = buildSession('id-1')
		expect(session.id).toBe('id-1')
		expect(session.state.size).toBe(0)
	})

	it('writes a given mark through the entity mutator and keeps sessions independent', () => {
		const first = buildSession('id-1', 'first')
		const second = buildSession('id-1', 'second')
		expect(first.state.get('mark')).toBe('first')
		expect(second.state.get('mark')).toBe('second')
		expect([...first.state.keys()]).toEqual(['mark'])
	})
})

describe('TEST_SIGNER', () => {
	it('signs and verifies a token through the peer, so every battery shares one real signer', async () => {
		const token = await signToken('user-1', { signer: TEST_SIGNER })
		expect(await verifyToken(token, TEST_SIGNER)).toBe('user-1')
		expect(await verifyToken(token, createSigner('test-secret-other'))).toBeUndefined()
	})
})

describe('compressibleBody', () => {
	it('returns exactly the requested length of one repeated character', () => {
		expect(compressibleBody(0)).toBe('')
		expect(compressibleBody(4)).toBe('aaaa')
		expect(compressibleBody(2048)).toHaveLength(2048)
		expect(new Set(compressibleBody(2048)).size).toBe(1)
	})
})

describe('decompress', () => {
	it('reads back text the platform compressed, from an ArrayBuffer and from a view over one', async () => {
		const original = compressibleBody(1024)
		const source = new Response(original).body
		if (source === null) throw new Error('the encoded body carried no stream')
		const gzipped = await new Response(
			source.pipeThrough(new CompressionStream('gzip')),
		).arrayBuffer()
		expect(await decompress(gzipped, 'gzip')).toBe(original)
		expect(await decompress(new Uint8Array(gzipped), 'gzip')).toBe(original)
	})

	it('rejects when the bytes are not the coding it was told to read', async () => {
		const notGzip = new TextEncoder().encode('plain text, never compressed')
		await expect(decompress(notGzip, 'gzip')).rejects.toBeDefined()
	})
})

describe('createTestTransport', () => {
	it('round-trips an id through its own header and records every write and clear', async () => {
		const transport = createTestTransport()
		const response = new Response(null)
		expect(await transport.read(buildTestRequest('/'))).toBeUndefined()

		await transport.write(response, 'session-1', false)
		expect(response.headers.get('x-test-session')).toBe('session-1')
		expect(transport.written).toHaveLength(1)
		expect(transport.written[0]?.id).toBe('session-1')
		expect(
			await transport.read(buildTestRequest('/', { headers: { 'x-test-session': 'session-1' } })),
		).toBe('session-1')

		transport.clear(response)
		expect(response.headers.get('x-test-session')).toBeNull()
		expect(transport.cleared).toHaveLength(1)
	})
})

describe('buildStore', () => {
	it('pairs a live table with a store that reads and writes the very rows the table holds', async () => {
		const { table, store } = buildStore()
		await store.set(buildSession('id-1', 'first'), 0)
		// The row is read back off the table directly, so the assertion does not
		// travel the same path the store wrote it through.
		expect(await table.get('id-1')).toMatchObject({ id: 'id-1', seen: 0, created: 0 })
		expect((await store.get('id-1', 0))?.state.get('mark')).toBe('first')
	})

	it('applies the given limits, so an idle session is evicted at its boundary', async () => {
		const untouched = buildStore({ ttl: 1_000 })
		await untouched.store.set(buildSession('id-1'), 0)
		expect(await untouched.store.get('id-1', 1_000)).toBeUndefined()

		// A store built with no limits keeps the same row at the same instant,
		// so the preceding eviction is the given `ttl` and not the default.
		const unlimited = buildStore()
		await unlimited.store.set(buildSession('id-1'), 0)
		expect(await unlimited.store.get('id-1', 1_000)).toBeDefined()
	})

	it('allocates an independent table per call', async () => {
		const first = buildStore()
		const second = buildStore()
		await first.store.set(buildSession('id-1'), 0)
		expect(await second.store.get('id-1', 0)).toBeUndefined()
	})
})

describe('createWritingTerminal', () => {
	it('writes the mark into the session on state, and answers the echo marker', async () => {
		const state: SessionState = { session: buildSession('id-1') }
		const request = buildTestRequest('/')
		const response = await createWritingTerminal('wick')(request, createTestContext(request, state))
		expect(state.session?.state.get('mark')).toBe('wick')
		expect(await response.text()).toBe(ECHO_MARKER)
	})
})

describe('createRecordingSigner', () => {
	it('records each message in call order and answers as the real signer does', async () => {
		const recording = createRecordingSigner(TEST_SIGNER)
		const signature = await recording.sign('lamp')
		expect(signature).toBe(await TEST_SIGNER.sign('lamp'))
		expect(await recording.verify('lamp', signature)).toBe(true)
		expect(await recording.verify('wick', signature)).toBe(false)
		expect(recording.signed).toEqual(['lamp'])
		expect(recording.verified).toEqual(['lamp', 'wick'])
	})
})

describe('issueToken and readChainStatus', () => {
	it('reads the stashed token and every Set-Cookie pair, and maps a thrown HTTPError to its status', async () => {
		const issued = await issueToken([
			async (_request, context, next) => {
				Object.assign(context.state, { csrf: 'lamp-token' })
				const response = await next()
				response.headers.append('set-cookie', 'one=1; Path=/')
				response.headers.append('set-cookie', 'two=2; HttpOnly')
				return response
			},
		])
		expect(issued.token).toBe('lamp-token')
		expect(issued.cookie).toBe('one=1; two=2')
		expect(await readChainStatus([async (_request, _context, next) => next()], {})).toBe(200)
		expect(
			await readChainStatus(
				[
					async () => {
						throw new HTTPError(403, 'refused')
					},
				],
				{ method: 'POST' },
			),
		).toBe(403)
		await expect(
			readChainStatus(
				[
					async () => {
						throw new Error('fault')
					},
				],
				{ method: 'POST' },
			),
		).rejects.toThrow('fault')
	})
})

describe('buildControlRecord', () => {
	it('carries every SessionControlInterface member at its declared type, fresh on every call', () => {
		const record = buildControlRecord()
		expect(Object.keys(record).sort()).toEqual([
			'destroy',
			'destroyed',
			'fresh',
			'regenerate',
			'successor',
		])
		expect(record).not.toBe(buildControlRecord())
	})
})

describe('the eviction cost row', () => {
	it('fills a store to its capacity, so its next unseen id evicts the oldest', async () => {
		const store = await fillSessionStore(4)
		expect((await store.get('full-0', 0))?.id).toBe('full-0')
		expect(
			timeSessionInserts(store, [buildSession('lamp'), buildSession('wick')]),
		).toBeGreaterThanOrEqual(0)
		expect(await store.get('full-1', 0)).toBeUndefined()
		expect((await store.get('wick', 0))?.id).toBe('wick')
	})

	it('reads a held id live before each insert, so the held id outlives the evictions', async () => {
		const store = await fillSessionStore(4)
		timeSessionInserts(store, [buildSession('lamp'), buildSession('wick')], 'full-0')
		expect((await store.get('full-0', 0))?.id).toBe('full-0')
		expect(await store.get('full-1', 0)).toBeUndefined()
		expect(await store.get('full-2', 0)).toBeUndefined()
	})

	it('reads a finite positive growth ratio, with and without the held read', async () => {
		for (const refresh of [false, true]) {
			const growth = await measureSessionGrowth(64, 256, refresh)
			expect(Number.isFinite(growth)).toBe(true)
			expect(growth).toBeGreaterThan(0)
		}
	})

	it('fills a limiter store to its capacity and consumes a held key before each insert', async () => {
		const store = await fillLimiterStore(4)
		timeLimiterInserts(store, ['lamp', 'wick'], 'full-0')
		expect((await store.consume('full-0', 0, LIMITER_LIMITS)).admitted).toBe(false)
		expect((await store.consume('full-1', 0, LIMITER_LIMITS)).admitted).toBe(true)
	})

	it('reads a finite positive limiter growth ratio', async () => {
		const growth = await measureLimiterGrowth(64, 256)
		expect(Number.isFinite(growth)).toBe(true)
		expect(growth).toBeGreaterThan(0)
	})

	it('reads a store that scans every entry per insert at or above the bound', async () => {
		const ratio = await measureStoreGrowth(
			256,
			1024,
			SESSION_GROWTH_BOUND,
			(size) => Promise.resolve(Array.from({ length: size }, (_, index) => index)),
			(store, ids) => {
				const start = performance.now()
				const found = ids.filter(() => store.includes(-1))
				const elapsed = performance.now() - start
				return found.length === 0 ? elapsed : Number.NaN
			},
		)
		expect(ratio).toBeGreaterThanOrEqual(SESSION_GROWTH_BOUND)
	})

	it('stops after the first batch when the ratio is under the bound', async () => {
		const calls = createRecorder<readonly [number]>()
		const ratio = await measureStoreGrowth(
			1,
			4,
			SESSION_GROWTH_BOUND,
			(size) => Promise.resolve(size),
			() => {
				calls.handler(calls.count)
				return 1
			},
		)
		expect(ratio).toBe(1)
		expect(calls.count).toBe(1 + 2 * GROWTH_BATCH_ROUNDS)
	})

	it('adds a batch when the first batch reads slow and stops once a later batch reads constant', async () => {
		const calls = createRecorder<readonly [number]>()
		const ratio = await measureStoreGrowth(
			1,
			4,
			SESSION_GROWTH_BOUND,
			(size) => Promise.resolve(size),
			(store) => {
				const batch = Math.floor((calls.count - 1) / (2 * GROWTH_BATCH_ROUNDS))
				calls.handler(calls.count)
				return store === 4 && batch === 0 ? 4 : 1
			},
		)
		expect(ratio).toBeLessThan(SESSION_GROWTH_BOUND)
		expect(calls.count).toBe(1 + 2 * GROWTH_BATCH_ROUNDS * 2)
	})

	it('runs every batch and reads at or above the bound when every batch reads slow', async () => {
		const calls = createRecorder<readonly [number]>()
		const ratio = await measureStoreGrowth(
			1,
			4,
			SESSION_GROWTH_BOUND,
			(size) => Promise.resolve(size),
			(store) => {
				calls.handler(calls.count)
				return store === 4 ? 4 : 1
			},
		)
		expect(ratio).toBeGreaterThanOrEqual(SESSION_GROWTH_BOUND)
		expect(calls.count).toBe(1 + 2 * GROWTH_BATCH_ROUNDS * GROWTH_BATCHES.length)
	})
})

describe('session and store helper coverage', () => {
	it('holds and updates mutable callback state via MiddlewareValue', () => {
		const holder = new MiddlewareValue(1)
		expect(holder.value).toBe(1)
		holder.value = 42
		expect(holder.value).toBe(42)
	})

	it('restores valid sessions with the rebuilt marker and rejects invalid records', () => {
		const record = { id: 'sess-1', state: { role: 'editor' } }
		const restored = restoreMarkedSession(record)
		expect(restored?.id).toBe('sess-1')
		expect(restored?.state.get('role')).toBe('editor')
		expect(restored?.state.get('rebuilt')).toBe('injected')
		expect(restoreMarkedSession('bad-input')).toBeUndefined()
	})

	it('checks authorization state on real Session instances', () => {
		const plain = buildSession('plain')
		const authorized = buildSession('auth')
		authorized.set('authorized', true)
		expect(isAuthorizedSession(plain)).toBe(false)
		expect(isAuthorizedSession(authorized)).toBe(true)
		expect(isAuthorizedSession({})).toBe(false)
	})

	it('rejects context.body() with ContentTooLargeError in createOversizedContext', async () => {
		const context = createOversizedContext(buildTestRequest('/upload', { method: 'POST' }))
		expect(context.method).toBe('POST')
		context.abort()
		await expect(context.body()).rejects.toBeInstanceOf(ContentTooLargeError)
	})

	it('delegates and counts persistence calls via createCountedStore and measures store growth', async () => {
		const memory = new InMemorySessionStore({ capacity: 16 })
		const writes = new MiddlewareValue(0)
		const counted = createCountedStore(memory, writes)
		const session = new Session('counted-1')
		await counted.set(session, 100)
		expect(writes.value).toBe(1)
		expect((await counted.get('counted-1', 100))?.id).toBe('counted-1')
		await counted.delete('counted-1')
		expect(await counted.get('counted-1', 100)).toBeUndefined()

		const ratio = await measureStoreGrowth(
			32,
			128,
			SESSION_GROWTH_BOUND,
			fillSessionStore,
			(store, ids) =>
				timeSessionInserts(
					store,
					ids.map((id) => new Session(id)),
				),
		)
		expect(Number.isFinite(ratio)).toBe(true)
		expect(ratio).toBeGreaterThan(0)
	})

	it('resolves SessionControl states and builds deterministic matrix scenarios and cases', async () => {
		const control = new SessionControl(new Session('ctrl-1'))
		expect(resolveSessionControlState(control)).toBe('active')
		control.regenerate()
		expect(resolveSessionControlState(control)).toBe('rotated')
		control.destroy()
		expect(resolveSessionControlState(control)).toBe('destroyed')

		expect(SESSION_CONTROL_STATES).toEqual(['active', 'rotated', 'destroyed'])
		expect(SESSION_CONTROL_EVENTS).toEqual(['regenerate', 'destroy'])
		expect(SESSION_CONTROL_SUBJECTS).toHaveLength(6)
		expect(buildSessionControlScenarios()).toHaveLength(6)

		expect(CORS_SUBJECTS).toHaveLength(18)
		expect(await buildCORSCases()).toHaveLength(18)

		expect(CSRF_SUBJECTS).toHaveLength(18)
		expect(await buildCSRFCases()).toHaveLength(18)
	})
})
