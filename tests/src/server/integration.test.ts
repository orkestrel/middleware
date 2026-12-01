import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { requireValue } from '@orkestrel/test'
import { createCookieJar } from '@orkestrel/test/server'
import { MiddlewareValue } from '../../setup.js'
import {
	ARM_CELLS,
	BODY_CELLS,
	CANONICAL_HEADER_CELLS,
	CANONICAL_VARY_CELLS,
	FAULT_CELLS,
	FORWARDED_CELLS,
	HEADER_CELLS,
	RANGE_CELLS,
	REVALIDATION_CELLS,
	SECURITY_HEADERS,
	STACK_FOREIGN_ORIGIN,
	STACK_ORIGIN,
	STACK_RANGE,
	STACK_VARIANTS,
	VARY_CELLS,
	buildEchoRequest,
	driveCell,
	holdsValue,
	isHttpOnlyCookie,
	listCORSHeaders,
	listHeldValues,
	openSession,
	readArms,
	readBodies,
	readFlood,
	readForwarded,
	readRangeCell,
	readRevalidation,
	readSecurityCell,
	readVaryCell,
	sendStack,
	startStacks,
} from '../../setupServer.js'

// The composed-stack oracle: a real `Server`, a real dispatcher, and a proxy fixture in front of
// the full onion. Each expectation comes from a declared invariant, from what the fixture itself
// sent or appended, or from a bare-route control; none comes from battery code.

type StackSet = Awaited<ReturnType<typeof startStacks>>

const STACK_ARRANGEMENTS = ['oracle', 'canonical', 'deadline'] as const
const COMPRESSION_ENGINES = [
	['createCompression', 'orders'],
	['createNodeCompression', 'nodes'],
] as const
const DIRECT_FORWARDED_CELLS = FORWARDED_CELLS.filter((cell) => !cell.proxied)
const PROXIED_FORWARDED_CELLS = FORWARDED_CELLS.filter((cell) => cell.proxied)

describe('composed stack invariants', () => {
	const suite = new MiddlewareValue<StackSet | undefined>(undefined)

	beforeAll(async () => {
		suite.value = await startStacks()
	})

	afterAll(async () => {
		const started = suite.value
		suite.value = undefined
		await started?.stop()
	})

	describe('invariant 1: no 5xx unless the handler threw a non-HTTPError', () => {
		it('answers 500 when a handler throws a non-HTTPError (control)', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const reply = await sendStack(oracle.url, { path: '/fault' })
			expect(reply.status).toBe(500)
		})

		it.for(FAULT_CELLS)('returns below 500 for $title', async (cell) => {
			const oracle = requireValue(suite.value).orders.oracle
			expect((await driveCell(oracle, cell, createCookieJar())).status).toBeLessThan(500)
		})
	})

	describe('invariant 2: the credentialed and uncredentialed arms agree, route by route', () => {
		it.for(ARM_CELLS)('matches arm expectations for $title', async (cell) => {
			const oracle = requireValue(suite.value).orders.oracle
			expect(await readArms(oracle, cell)).toEqual({ granted: 200, refused: true })
		})
	})

	describe('invariant 3: the resolved IP is the socket peer or a hop the fixture appended', () => {
		it.for(DIRECT_FORWARDED_CELLS)('resolves forwarded IP directly for $title', async (cell) => {
			const stacks = requireValue(suite.value)
			const { resolved, expected } = await readForwarded(stacks, cell)
			expect(resolved).toBe(expected)
		})

		it('reaches the server through the proxy from an address apart from the hop it appends (control)', async (context) => {
			const stacks = requireValue(suite.value)
			context.skip(!stacks.alias, 'requires loopback 127.0.0.2 alias')
			const oracle = stacks.orders.oracle
			await sendStack(oracle.proxy, { path: '/client' })
			expect(requireValue(oracle.hops.at(-1))).not.toBe(oracle.peer)
		})

		it.for(PROXIED_FORWARDED_CELLS)(
			'resolves proxied forwarded IP for $title',
			async (cell, context) => {
				const stacks = requireValue(suite.value)
				context.skip(!stacks.alias, 'requires loopback 127.0.0.2 alias')
				const { resolved, expected } = await readForwarded(stacks, cell)
				expect(resolved).toBe(expected)
			},
		)
	})

	describe('invariant 4: no script-readable value holds the session id', () => {
		it('finds the session id only in the HttpOnly session cookie (control)', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const reply = await sendStack(oracle.url, { path: '/mark' }, createCookieJar())
			const sealed = reply.cookies.filter((field) => isHttpOnlyCookie(field))
			expect(sealed.some((field) => oracle.ids.some((id) => holdsValue(field, id)))).toBe(true)
		})

		it('exposes no session id on a cookie-less GET /token', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const reply = await sendStack(oracle.url, { path: '/token' }, createCookieJar())
			expect(listHeldValues(reply, oracle.ids)).toEqual([])
		})

		it('exposes no session id on GET /token inside an open session', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const jar = createCookieJar()
			await openSession(oracle, jar)
			const reply = await sendStack(oracle.url, { path: '/token' }, jar)
			expect(listHeldValues(reply, oracle.ids)).toEqual([])
		})

		it('exposes no session id on GET /page inside an open session', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const jar = createCookieJar()
			await openSession(oracle, jar)
			const reply = await sendStack(oracle.url, { path: '/page' }, jar)
			expect(listHeldValues(reply, oracle.ids)).toEqual([])
		})

		it('exposes no session id on GET /static/index.html inside an open session', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const jar = createCookieJar()
			await openSession(oracle, jar)
			const reply = await sendStack(oracle.url, { path: '/static/index.html' }, jar)
			expect(listHeldValues(reply, oracle.ids)).toEqual([])
		})

		it('exposes no session id on POST /rotate regenerating the session', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const jar = createCookieJar()
			const token = await openSession(oracle, jar)
			const reply = await sendStack(
				oracle.url,
				{ method: 'POST', path: '/rotate', headers: { 'x-csrf-token': token } },
				jar,
			)
			expect(listHeldValues(reply, oracle.ids)).toEqual([])
		})

		it('exposes no session id on POST /echo inside an open session', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const jar = createCookieJar()
			const token = await openSession(oracle, jar)
			const reply = await sendStack(oracle.url, buildEchoRequest(token), jar)
			expect(listHeldValues(reply, oracle.ids)).toEqual([])
		})
	})

	describe('invariant 5: Vary: Origin sits on every response and preflight in list mode', () => {
		it.for(VARY_CELLS)('carries expected Vary headers for $title', async (cell) => {
			const oracle = requireValue(suite.value).orders.oracle
			const { observed, expected } = await readVaryCell(oracle, cell)
			expect(observed).toEqual(expected)
		})

		it('carries CORS headers on a preflight from the allowed origin (control)', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const reply = await sendStack(oracle.url, {
				method: 'OPTIONS',
				path: '/echo',
				headers: { origin: STACK_ORIGIN, 'access-control-request-method': 'POST' },
			})
			expect(listCORSHeaders(reply.headers)).toContain('access-control-allow-origin')
		})

		it('carries no CORS headers on a preflight from a disallowed origin', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const reply = await sendStack(oracle.url, {
				method: 'OPTIONS',
				path: '/echo',
				headers: { origin: STACK_FOREIGN_ORIGIN, 'access-control-request-method': 'POST' },
			})
			expect(listCORSHeaders(reply.headers)).toEqual([])
		})

		it.for(CANONICAL_VARY_CELLS)('carries canonical Vary headers for $title', async (cell) => {
			const stacks = requireValue(suite.value)
			const { observed, expected } = await readVaryCell(stacks.orders.canonical, cell)
			expect(observed).toEqual(expected)
		})
	})

	describe('invariant 6: every earlier CSRF token of the session passes', () => {
		it('accepts the newest CSRF token (control)', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const jar = createCookieJar()
			await openSession(oracle, jar)
			const token = await openSession(oracle, jar)
			expect((await sendStack(oracle.url, buildEchoRequest(token), jar)).status).toBe(200)
		})

		it('accepts a CSRF token again after an unsafe request in the session', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const jar = createCookieJar()
			const token = await openSession(oracle, jar)
			await sendStack(oracle.url, buildEchoRequest(token), jar)
			expect((await sendStack(oracle.url, buildEchoRequest(token), jar)).status).toBe(200)
		})

		it('accepts the first tab CSRF token after a second tab opens', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const jar = createCookieJar()
			const first = await openSession(oracle, jar)
			await openSession(oracle, jar)
			expect((await sendStack(oracle.url, buildEchoRequest(first), jar)).status).toBe(200)
		})

		it('rejects a CSRF token minted by another session (control)', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const other = await openSession(oracle, createCookieJar())
			const jar = createCookieJar()
			await openSession(oracle, jar)
			expect((await sendStack(oracle.url, buildEchoRequest(other), jar)).status).toBe(403)
		})

		it('accepts a CSRF token after the page loads a static file', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const jar = createCookieJar()
			const token = await openSession(oracle, jar)
			await sendStack(oracle.url, { path: '/static/index.html' }, jar)
			expect((await sendStack(oracle.url, buildEchoRequest(token), jar)).status).toBe(200)
		})

		it('accepts the newest CSRF token without a session (control)', async () => {
			const stacks = requireValue(suite.value)
			const jar = createCookieJar()
			await openSession(stacks.anonymous, jar)
			const token = await openSession(stacks.anonymous, jar)
			expect((await sendStack(stacks.anonymous.url, buildEchoRequest(token), jar)).status).toBe(200)
		})

		it('accepts the first tab CSRF token after a second tab opens without a session', async () => {
			const stacks = requireValue(suite.value)
			const jar = createCookieJar()
			const first = await openSession(stacks.anonymous, jar)
			await openSession(stacks.anonymous, jar)
			expect((await sendStack(stacks.anonymous.url, buildEchoRequest(first), jar)).status).toBe(200)
		})

		it('accepts a CSRF token after loading a static file without a session', async () => {
			const stacks = requireValue(suite.value)
			const jar = createCookieJar()
			const token = await openSession(stacks.anonymous, jar)
			await sendStack(stacks.anonymous.url, { path: '/static/index.html' }, jar)
			expect((await sendStack(stacks.anonymous.url, buildEchoRequest(token), jar)).status).toBe(200)
		})
	})

	describe('invariant 7: security headers sit on redirects and on errors', () => {
		it('carries every declared security header on bare GET /page (control)', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const reply = await sendStack(oracle.url, { path: '/page' })
			expect(SECURITY_HEADERS.filter((name) => !reply.headers.has(name))).toEqual([])
		})

		it.for(HEADER_CELLS)('carries expected security headers for $title', async (cell) => {
			const oracle = requireValue(suite.value).orders.oracle
			const { observed, expected } = await readSecurityCell(oracle, cell)
			expect(observed).toEqual(expected)
		})

		it('carries every declared security header in canonical order on bare GET /page (control)', async () => {
			const stacks = requireValue(suite.value)
			const reply = await sendStack(stacks.orders.canonical.url, { path: '/page' })
			expect(SECURITY_HEADERS.filter((name) => !reply.headers.has(name))).toEqual([])
		})

		it.for(CANONICAL_HEADER_CELLS)(
			'carries canonical security headers for $title',
			async (cell) => {
				const stacks = requireValue(suite.value)
				const { observed, expected } = await readSecurityCell(stacks.orders.canonical, cell)
				expect(observed).toEqual(expected)
			},
		)
	})

	describe('invariant 8: no 206 is content-coded', () => {
		it('gzip-codes a full GET /static/large.txt when the client accepts gzip (control)', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const reply = await sendStack(oracle.url, {
				path: '/static/large.txt',
				headers: { 'accept-encoding': 'gzip' },
			})
			expect({ status: reply.status, coding: reply.headers.get('content-encoding') }).toEqual({
				status: 200,
				coding: 'gzip',
			})
		})

		it('serves an uncoded 206 for ranged GET /static/large.txt when accepting identity (control)', async () => {
			const oracle = requireValue(suite.value).orders.oracle
			const reply = await sendStack(oracle.url, {
				path: '/static/large.txt',
				headers: { range: STACK_RANGE, 'accept-encoding': 'identity' },
			})
			expect({ status: reply.status, coding: reply.headers.get('content-encoding') }).toEqual({
				status: 206,
				coding: null,
			})
		})

		it.for(RANGE_CELLS)('serves an uncoded 206 for $title', async (cell) => {
			const stacks = requireValue(suite.value)
			expect(await readRangeCell(stacks, cell)).toEqual({ status: 206, coding: null })
		})
	})

	describe('invariant 9: a cookie-less request that writes nothing leaves the store unchanged', () => {
		it('evicts a written session during a flood of cookie-less writing requests (control)', async () => {
			const stacks = requireValue(suite.value)
			expect(await readFlood(stacks.capacity, '/mark')).toBe('none')
		})

		it('keeps a written session during a flood of cookie-less GET /page requests', async () => {
			const stacks = requireValue(suite.value)
			expect(await readFlood(stacks.capacity, '/page')).toBe('lamp')
		})
	})

	describe('invariant 10: the body is byte-equal in every order the guide permits', () => {
		const bodyMatrix = STACK_VARIANTS.flatMap((arrangement) =>
			BODY_CELLS.map((cell) => ({ arrangement, cell, title: `${cell.title}, ${arrangement}` })),
		)

		it.for(bodyMatrix)(
			'matches the oracle body bytes for $title',
			async ({ arrangement, cell }) => {
				const stacks = requireValue(suite.value)
				const { variant, reference } = await readBodies(stacks, arrangement, cell)
				expect(variant).toEqual(reference)
			},
		)
	})

	describe('invariant 11: a 304 carries the ETag and Vary the 200 to the same request carried', () => {
		const revalidationMatrix = COMPRESSION_ENGINES.flatMap(([engine, key]) =>
			STACK_ARRANGEMENTS.flatMap((arrangement) =>
				REVALIDATION_CELLS.map((cell) => ({
					engine,
					key,
					arrangement,
					cell,
					title: `${cell.title}, ${engine}, ${arrangement}`,
				})),
			),
		)

		it.for(revalidationMatrix)(
			'matches 200 ETag and Vary on 304 for $title',
			async ({ key, arrangement, cell }) => {
				const stacks = requireValue(suite.value)
				const { observed, expected } = await readRevalidation(stacks[key][arrangement], cell)
				expect(observed).toEqual(expected)
			},
		)
	})
})
