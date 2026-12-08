import type { Session, UploadedFile } from '@src/server'
import {
	createCookieTransport,
	createDatabaseSessionStore,
	createHeaderTransport,
	createInMemorySessionStore,
	createRestoredSession,
	createUploadedFile,
	isSession,
	sessionColumns,
} from '@src/server'
import { ContractError } from '@orkestrel/contract'
import { createDatabase, createInMemoryDriver } from '@orkestrel/database'
import { describe, expect, it } from 'vitest'
import { buildSession, TEST_SIGNER } from '../../setup.js'

// ============================================================================
//  @orkestrel/middleware — factories.ts unit tests. Round-trips against real
//  Request/Response objects; the store portion mirrors
//  InMemorySessionStore.test.ts shallowly, confirming the factory wires it up.
// ============================================================================

describe('createCookieTransport', () => {
	it('round-trips a written id back through a request carrying its Cookie header', async () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER })
		const response = new Response(null)
		await transport.write(response, 'session-id-1', false)
		const setCookie = response.headers.get('set-cookie')
		expect(setCookie).not.toBeNull()
		const cookieValue = (setCookie ?? '').split(';')[0] ?? ''
		const request = new Request('http://test.local/', { headers: { cookie: cookieValue } })
		expect(await transport.read(request)).toBe('session-id-1')
	})

	it('resolves undefined reading a tampered cookie value', async () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER })
		const response = new Response(null)
		await transport.write(response, 'session-id-1', false)
		const setCookie = response.headers.get('set-cookie') ?? ''
		const cookieValue = setCookie.split(';')[0] ?? ''
		const [name] = cookieValue.split('=')
		const tampered = `${name}=tampered.value`
		const request = new Request('http://test.local/', { headers: { cookie: tampered } })
		expect(await transport.read(request)).toBeUndefined()
	})

	it('resolves undefined reading a request carrying no cookie at all', async () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER })
		const request = new Request('http://test.local/')
		expect(await transport.read(request)).toBeUndefined()
	})

	it('emits an expiring Set-Cookie header with Max-Age=0 on clear', () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER })
		const response = new Response(null)
		transport.clear(response)
		const setCookie = response.headers.get('set-cookie') ?? ''
		expect(setCookie).toContain('Max-Age=0')
	})

	it('defaults the cookie to name "session", Path=/, HttpOnly, SameSite=Lax', async () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER })
		const response = new Response(null)
		await transport.write(response, 'session-id-1', false)
		const setCookie = response.headers.get('set-cookie') ?? ''
		expect(setCookie.startsWith('session=')).toBe(true)
		expect(setCookie).toContain('Path=/')
		expect(setCookie).toContain('HttpOnly')
		expect(setCookie).toContain('SameSite=Lax')
	})

	it('honors a custom cookie name', async () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER, name: 'sid' })
		const response = new Response(null)
		await transport.write(response, 'session-id-1', false)
		const setCookie = response.headers.get('set-cookie') ?? ''
		expect(setCookie.startsWith('sid=')).toBe(true)
	})

	it('sets Secure when encrypted is true and omits it when false', async () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER })
		const secureResponse = new Response(null)
		await transport.write(secureResponse, 'session-id-1', true)
		expect(secureResponse.headers.get('set-cookie')).toContain('Secure')

		const plainResponse = new Response(null)
		await transport.write(plainResponse, 'session-id-1', false)
		expect(plainResponse.headers.get('set-cookie')).not.toContain('Secure')
	})
})

describe('createHeaderTransport', () => {
	it('round-trips a written id back through a request carrying the header', async () => {
		const transport = createHeaderTransport()
		const response = new Response(null)
		transport.write(response, 'session-id-1', false)
		const headerValue = response.headers.get('session-id')
		expect(headerValue).toBe('session-id-1')
		const request = new Request('http://test.local/', {
			headers: { 'session-id': headerValue ?? '' },
		})
		expect(await transport.read(request)).toBe('session-id-1')
	})

	it('resolves undefined reading a request carrying no header at all', async () => {
		const transport = createHeaderTransport()
		const request = new Request('http://test.local/')
		expect(await transport.read(request)).toBeUndefined()
	})

	it('removes the header on clear', () => {
		const transport = createHeaderTransport()
		const response = new Response(null)
		transport.write(response, 'session-id-1', false)
		expect(response.headers.has('session-id')).toBe(true)
		transport.clear(response)
		expect(response.headers.has('session-id')).toBe(false)
	})

	it('honors a custom header name', () => {
		const transport = createHeaderTransport({ header: 'x-session' })
		const response = new Response(null)
		transport.write(response, 'session-id-1', false)
		expect(response.headers.get('x-session')).toBe('session-id-1')
	})
})

describe('createInMemorySessionStore', () => {
	it('returns a working store round-tripping a set session', async () => {
		const store = createInMemorySessionStore<Session>()
		await store.set(buildSession('a'), 0)
		expect((await store.get('a', 0))?.id).toBe('a')
	})

	it('resolves undefined for an id that was never set', async () => {
		const store = createInMemorySessionStore<Session>()
		expect(await store.get('missing', 0)).toBeUndefined()
	})

	it('evicts at the idle (ttl) boundary', async () => {
		const store = createInMemorySessionStore<Session>({ ttl: 1_000 })
		await store.set(buildSession('a'), 0)
		expect(await store.get('a', 1_000)).toBeUndefined()
	})

	it('resolves the session right up to the idle boundary (exclusive)', async () => {
		const store = createInMemorySessionStore<Session>({ ttl: 1_000 })
		await store.set(buildSession('a'), 0)
		expect((await store.get('a', 999))?.id).toBe('a')
	})

	it('treats delete on an absent id as a total no-op', async () => {
		const store = createInMemorySessionStore<Session>()
		await expect(store.delete('missing')).resolves.toBeUndefined()
	})

	it('throws a ContractError when ttl is malformed', () => {
		expect(() => createInMemorySessionStore({ ttl: Number.NaN })).toThrow(ContractError)
	})
})

describe('createDatabaseSessionStore', () => {
	it('throws a ContractError when ttl or lifetime is malformed', () => {
		const db = createDatabase({
			driver: createInMemoryDriver(),
			tables: { sessions: sessionColumns },
		})
		const table = db.table('sessions')
		expect(() => createDatabaseSessionStore(table, isSession, { ttl: Number.NaN })).toThrow(
			ContractError,
		)
		expect(() => createDatabaseSessionStore(table, isSession, { lifetime: 0 })).toThrow(
			ContractError,
		)
	})
})

describe('createRestoredSession', () => {
	it('rebuilds a session with its id and every snapshot entry', () => {
		const restored = createRestoredSession({ id: 'abc', state: { userId: 'u_1', count: 3 } })
		expect(restored?.id).toBe('abc')
		expect(restored?.state.get('userId')).toBe('u_1')
		expect(restored?.state.get('count')).toBe(3)
	})

	it('rebuilds a "__proto__"-named key as an own state entry', () => {
		const snapshot: unknown = JSON.parse('{"id":"x","state":{"__proto__":"evil"}}')
		const restored = createRestoredSession(snapshot)
		expect(restored?.state.get('__proto__')).toBe('evil')
		expect(Object.getPrototypeOf({})).toBe(Object.prototype)
	})

	it('returns undefined for malformed input', () => {
		expect(createRestoredSession(undefined)).toBeUndefined()
		expect(createRestoredSession(null)).toBeUndefined()
		expect(createRestoredSession('abc')).toBeUndefined()
		expect(createRestoredSession({})).toBeUndefined()
		expect(createRestoredSession({ id: 1, state: {} })).toBeUndefined()
		expect(createRestoredSession({ id: 'abc', state: 'not-a-record' })).toBeUndefined()
	})
})

describe('createUploadedFile', () => {
	const input: UploadedFile = {
		field: 'avatar',
		name: 'a.png',
		size: 3,
		mime: 'image/png',
		validated: true,
		status: 'staged',
		path: '/tmp/a',
	}

	it('returns a frozen copy of the record', () => {
		const record = createUploadedFile(input)
		expect(record).toEqual(input)
		expect(record).not.toBe(input)
		expect(Object.isFrozen(record)).toBe(true)
	})

	it('refuses a record with a negative size as a ContractError at the key', () => {
		expect(() => createUploadedFile({ ...input, size: -1 })).toThrow(ContractError)
	})
})
