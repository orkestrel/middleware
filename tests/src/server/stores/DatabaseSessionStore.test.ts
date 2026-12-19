import { ContractError, integerShape, jsonShape, stringShape } from '@orkestrel/contract'
import { createDatabase, createInMemoryDriver } from '@orkestrel/database'
import {
	DatabaseSessionStore,
	Session,
	createDatabaseSessionStore,
	createRestoredSession,
	isSession,
	sessionColumns,
} from '@src/server'
import { describe, expect, it } from 'vitest'
import { buildStore, restoreMarkedSession, isAuthorizedSession } from '../../../setup.js'

// ============================================================================
//  @orkestrel/middleware — DatabaseSessionStore unit tests. Every scenario
//  drives explicit `now` values against a real in-memory database table
//  (`createInMemoryDriver`) — no mocks, zero wall-clock, zero timers. Uses the
//  shipped `isSession` guard throughout — an end-to-end proof of the natural
//  composition `createDatabaseSessionStore(table, isSession)`.
// ============================================================================

// A rebuild step distinguishable from `createRestoredSession`: it marks every
// session it produces, so a store using its own step fails the following proof.

// Stricter than `isSession`: also requires a specific state entry, so a
// structurally-valid session that lacks it is still rejected.

describe('DatabaseSessionStore construction', () => {
	it('accepts no options, a bare ttl, a bare lifetime, or both', () => {
		const { table } = buildStore()
		expect(() => new DatabaseSessionStore(table, isSession, createRestoredSession)).not.toThrow()
		expect(
			() => new DatabaseSessionStore(table, isSession, createRestoredSession, { ttl: 1_000 }),
		).not.toThrow()
		expect(
			() => new DatabaseSessionStore(table, isSession, createRestoredSession, { lifetime: 1_000 }),
		).not.toThrow()
		expect(
			() =>
				new DatabaseSessionStore(table, isSession, createRestoredSession, {
					ttl: 1_000,
					lifetime: 2_000,
				}),
		).not.toThrow()
	})

	it('throws a ContractError when ttl is non-finite or not positive', () => {
		const { table } = buildStore()
		expect(
			() => new DatabaseSessionStore(table, isSession, createRestoredSession, { ttl: Number.NaN }),
		).toThrow(ContractError)
		expect(
			() =>
				new DatabaseSessionStore(table, isSession, createRestoredSession, {
					ttl: Number.POSITIVE_INFINITY,
				}),
		).toThrow(ContractError)
		expect(
			() => new DatabaseSessionStore(table, isSession, createRestoredSession, { ttl: 0 }),
		).toThrow(ContractError)
		expect(
			() => new DatabaseSessionStore(table, isSession, createRestoredSession, { ttl: -1 }),
		).toThrow(ContractError)
	})

	it('throws a ContractError when lifetime is non-finite or not positive', () => {
		const { table } = buildStore()
		expect(
			() =>
				new DatabaseSessionStore(table, isSession, createRestoredSession, {
					lifetime: Number.NaN,
				}),
		).toThrow(ContractError)
		expect(
			() => new DatabaseSessionStore(table, isSession, createRestoredSession, { lifetime: 0 }),
		).toThrow(ContractError)
		expect(
			() => new DatabaseSessionStore(table, isSession, createRestoredSession, { lifetime: -1 }),
		).toThrow(ContractError)
	})
})

describe('DatabaseSessionStore get/set', () => {
	it('resolves undefined for an id that was never set', async () => {
		const { store } = buildStore()
		expect(await store.get('missing', 0)).toBeUndefined()
	})

	it('round-trips a set session back through get, restoring id and state', async () => {
		const { store } = buildStore()
		const session = new Session('a')
		session.set('userId', 'u_1')
		await store.set(session, 0)
		const restored = await store.get('a', 0)
		expect(restored?.id).toBe('a')
		expect(restored?.state.get('userId')).toBe('u_1')
	})
})

describe('DatabaseSessionStore idle (ttl) eviction', () => {
	it('resolves the session right up to the boundary (exclusive)', async () => {
		const { store } = buildStore({ ttl: 1_000 })
		await store.set(new Session('a'), 0)
		expect(await store.get('a', 999)).not.toBeUndefined()
	})

	it('evicts exactly AT the idle boundary and removes the underlying row', async () => {
		const { table, store } = buildStore({ ttl: 1_000 })
		await store.set(new Session('a'), 0)
		expect(await store.get('a', 1_000)).toBeUndefined()
		expect(await table.get('a')).toBeUndefined()
	})

	it('touches seen on a live read, resetting the idle window', async () => {
		const { store } = buildStore({ ttl: 1_000 })
		await store.set(new Session('a'), 0)
		expect(await store.get('a', 900)).not.toBeUndefined()
		expect(await store.get('a', 1_800)).not.toBeUndefined()
	})
})

describe('DatabaseSessionStore absolute lifetime eviction', () => {
	it('evicts a continuously-touched session once its absolute lifetime elapses', async () => {
		const { store } = buildStore({ ttl: 1_000, lifetime: 250 })
		await store.set(new Session('a'), 0)
		expect(await store.get('a', 50)).not.toBeUndefined()
		expect(await store.get('a', 200)).not.toBeUndefined()
		expect(await store.get('a', 250)).toBeUndefined()
	})
})

describe('DatabaseSessionStore created stamping', () => {
	it('stamps created once at the first set and preserves it across a later re-set', async () => {
		const { table, store } = buildStore({ lifetime: 1_000 })
		await store.set(new Session('a'), 0)
		await store.set(new Session('a'), 500)
		const row = await table.get('a')
		expect(row?.created).toBe(0)
		expect(await store.get('a', 999)).not.toBeUndefined()
		expect(await store.get('a', 1_000)).toBeUndefined()
	})
})

describe('DatabaseSessionStore snapshot rebuild', () => {
	it('rebuilds a Session from a row the store never wrote itself', async () => {
		const { table, store } = buildStore()
		// The wire shape spelled out, so the proof does not re-derive the row
		// through the same `snapshotSession` the store writes it with.
		await table.set({
			id: 'a',
			session: { id: 'a', state: { userId: 'u_1' } },
			seen: 0,
			created: 0,
		})
		const restored = await store.get('a', 0)
		expect(restored).toBeInstanceOf(Session)
		expect(restored?.id).toBe('a')
		expect(restored?.state.get('userId')).toBe('u_1')
	})

	it('rebuilds through the step it was constructed with, not one of its own', async () => {
		const { table } = buildStore()
		const store = new DatabaseSessionStore(table, isSession, restoreMarkedSession)
		await table.set({ id: 'a', session: { id: 'a', state: {} }, seen: 0, created: 0 })
		const restored = await store.get('a', 0)
		expect(restored?.state.get('rebuilt')).toBe('injected')
	})
})

describe('DatabaseSessionStore guard rejection', () => {
	it('resolves undefined when the restored session fails the caller-supplied guard', async () => {
		const { table } = buildStore()
		const strict = new DatabaseSessionStore(table, isAuthorizedSession, createRestoredSession)
		await strict.set(new Session('a'), 0)
		expect(await strict.get('a', 0)).toBeUndefined()
	})
})

describe('DatabaseSessionStore delete', () => {
	it('deletes a present session so a later get resolves undefined', async () => {
		const { store } = buildStore()
		await store.set(new Session('a'), 0)
		await store.delete('a')
		expect(await store.get('a', 0)).toBeUndefined()
	})

	it('is a total no-op deleting an absent id (never throws)', async () => {
		const { store } = buildStore()
		await expect(store.delete('missing')).resolves.toBeUndefined()
	})

	it('returns undefined when a concurrent delete removes the row before get touches seen', async () => {
		const { table } = buildStore()
		const removals: Array<Promise<boolean>> = []
		const store = new DatabaseSessionStore(
			table,
			(value): value is Session => {
				if (!isSession(value)) return false
				removals.push(table.remove(value.id))
				return true
			},
			createRestoredSession,
		)
		await store.set(new Session('a'), 0)
		const restored = await store.get('a', 100)
		await Promise.all(removals)
		expect(restored).toBeUndefined()
		expect(await table.get('a')).toBeUndefined()
	})
})

describe('DatabaseSessionStore earlier column names', () => {
	it('propagates the DRIVER refusal for a row declared under the earlier cursor columns', async () => {
		// A table declared before `lastSeen`/`createdAt` became `seen`/`created`,
		// written through the real database layer over a shared driver.
		const driver = createInMemoryDriver()
		const earlier = createDatabase({
			driver,
			tables: {
				sessions: {
					id: stringShape(),
					session: jsonShape(),
					lastSeen: integerShape({ min: 0 }),
					createdAt: integerShape({ min: 0 }),
				},
			},
		})
		await earlier
			.table('sessions')
			.set({ id: 'a', session: { id: 'a', state: {} }, lastSeen: 0, createdAt: 0 })
		// The row really is in the driver under the earlier column names.
		expect(await driver.read('sessions', 'a')).toMatchObject({ lastSeen: 0, createdAt: 0 })

		// The same data opened under the current `sessionColumns`.
		const current = createDatabase({ driver, tables: { sessions: sessionColumns } })
		const table = current.table('sessions')
		const store = createDatabaseSessionStore(table, isSession, { ttl: 1_000 })
		// The table raises DRIVER for the nonconforming row and the store propagates
		// it, so a missing `seen`/`created` never reaches `sessionExpired`.
		const refusal = { code: 'DRIVER', context: { table: 'sessions', key: 'a' } }
		await expect(table.get('a')).rejects.toMatchObject(refusal)
		await expect(store.get('a', 10_000_000)).rejects.toMatchObject(refusal)
		await expect(store.set(new Session('a'), 10_000_000)).rejects.toMatchObject(refusal)
		expect(await driver.read('sessions', 'a')).toMatchObject({ lastSeen: 0, createdAt: 0 })
	})
})
