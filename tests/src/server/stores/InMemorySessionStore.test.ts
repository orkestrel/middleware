import type { InMemorySessionStoreOptions, Session } from '@src/server'
import { ContractError } from '@orkestrel/contract'
import { DEFAULT_SESSION_CAPACITY, InMemorySessionStore } from '@src/server'
import { describe, expect, it } from 'vitest'
import {
	buildSession,
	measureSessionGrowth,
	SESSION_GROWTH_BOUND,
	SESSION_GROWTH_SIZE,
} from '../../../setup.js'
import {
	measureReadRetention,
	READ_RETENTION_BOUND,
	READ_RETENTION_COUNT,
} from '../../../setupServer.js'

// ============================================================================
//  @orkestrel/middleware — InMemorySessionStore unit tests. Every scenario
//  drives explicit `now` values — zero wall-clock, zero timers.
// ============================================================================

describe('InMemorySessionStore construction', () => {
	it('accepts no options, a bare ttl, a bare lifetime, or both', () => {
		expect(() => new InMemorySessionStore()).not.toThrow()
		expect(() => new InMemorySessionStore({ ttl: 1_000 })).not.toThrow()
		expect(() => new InMemorySessionStore({ lifetime: 1_000 })).not.toThrow()
		expect(() => new InMemorySessionStore({ ttl: 1_000, lifetime: 2_000 })).not.toThrow()
	})

	it('throws a ContractError when ttl is non-finite', () => {
		expect(() => new InMemorySessionStore({ ttl: Number.NaN })).toThrow(ContractError)
		expect(() => new InMemorySessionStore({ ttl: Number.POSITIVE_INFINITY })).toThrow(ContractError)
	})

	it('throws a ContractError when ttl is not positive', () => {
		expect(() => new InMemorySessionStore({ ttl: 0 })).toThrow(ContractError)
		expect(() => new InMemorySessionStore({ ttl: -1 })).toThrow(ContractError)
	})

	it('throws a ContractError when lifetime is non-finite or not positive', () => {
		expect(() => new InMemorySessionStore({ lifetime: Number.NaN })).toThrow(ContractError)
		expect(() => new InMemorySessionStore({ lifetime: 0 })).toThrow(ContractError)
		expect(() => new InMemorySessionStore({ lifetime: -1 })).toThrow(ContractError)
	})

	it('throws a ContractError when evict is provided but not a function', () => {
		// JSON.parse yields a structurally-invalid options bag (evict is a
		// string, not a function) without resorting to `as`/`any`/`!`.
		const invalid: InMemorySessionStoreOptions = JSON.parse('{"evict":"not-a-function"}')
		expect(() => new InMemorySessionStore(invalid)).toThrow(ContractError)
	})
})

describe('InMemorySessionStore get/set', () => {
	it('resolves undefined for an id that was never set', async () => {
		const store = new InMemorySessionStore<Session>()
		expect(await store.get('missing', 0)).toBeUndefined()
	})

	it('round-trips a set session back through get', async () => {
		const store = new InMemorySessionStore<Session>()
		await store.set(buildSession('a'), 0)
		expect((await store.get('a', 0))?.id).toBe('a')
	})

	it('replaces the session payload for the same id on a later set', async () => {
		const store = new InMemorySessionStore<Session>()
		await store.set(buildSession('a', 'first'), 0)
		await store.set(buildSession('a', 'second'), 100)
		expect((await store.get('a', 100))?.state.get('mark')).toBe('second')
	})
})

describe('InMemorySessionStore idle (ttl) eviction', () => {
	it('resolves the session right up to the boundary (exclusive)', async () => {
		const store = new InMemorySessionStore<Session>({ ttl: 1_000 })
		await store.set(buildSession('a'), 0)
		expect((await store.get('a', 999))?.id).toBe('a')
	})

	it('evicts exactly AT the idle boundary (now - seen >= ttl)', async () => {
		const store = new InMemorySessionStore<Session>({ ttl: 1_000 })
		await store.set(buildSession('a'), 0)
		expect(await store.get('a', 1_000)).toBeUndefined()
	})

	it('touches seen on a live read, resetting the idle window', async () => {
		const store = new InMemorySessionStore<Session>({ ttl: 1_000 })
		await store.set(buildSession('a'), 0)
		expect((await store.get('a', 900))?.id).toBe('a')
		expect((await store.get('a', 1_800))?.id).toBe('a')
	})

	it('removes an idle-expired session permanently upon eviction', async () => {
		const store = new InMemorySessionStore<Session>({ ttl: 1_000 })
		await store.set(buildSession('a'), 0)
		expect(await store.get('a', 1_000)).toBeUndefined()
		expect(await store.get('a', 1_000)).toBeUndefined()
	})
})

describe('InMemorySessionStore absolute lifetime eviction', () => {
	it('evicts a continuously-touched session once its absolute lifetime elapses', async () => {
		const store = new InMemorySessionStore<Session>({ ttl: 1_000, lifetime: 250 })
		await store.set(buildSession('a'), 0)
		expect((await store.get('a', 50))?.id).toBe('a')
		expect((await store.get('a', 100))?.id).toBe('a')
		expect((await store.get('a', 200))?.id).toBe('a')
		expect(await store.get('a', 250)).toBeUndefined()
	})

	it('evicts exactly AT the lifetime boundary (now - created >= lifetime)', async () => {
		const store = new InMemorySessionStore<Session>({ lifetime: 1_000 })
		await store.set(buildSession('a'), 0)
		expect((await store.get('a', 999))?.id).toBe('a')
		expect(await store.get('a', 1_000)).toBeUndefined()
	})
})

describe('InMemorySessionStore created stamping', () => {
	it('stamps created once at the first set and preserves it across a later re-set', async () => {
		const store = new InMemorySessionStore<Session>({ lifetime: 1_000 })
		await store.set(buildSession('a', 'first'), 0)
		await store.set(buildSession('a', 'second'), 500)
		expect((await store.get('a', 999))?.state.get('mark')).toBe('second')
		expect(await store.get('a', 1_000)).toBeUndefined()
	})
})

describe('InMemorySessionStore capacity', () => {
	it('defaults to DEFAULT_SESSION_CAPACITY and evicts the least recently used entry once exceeded', async () => {
		const store = new InMemorySessionStore<Session>()
		for (const index of Array.from({ length: DEFAULT_SESSION_CAPACITY }, (_, position) => position))
			await store.set(buildSession(`id-${index}`), 0)
		await store.set(buildSession('overflow'), 0)
		expect(await store.get('id-0', 0)).toBeUndefined()
		expect((await store.get('id-1', 0))?.id).toBe('id-1')
		expect((await store.get('overflow', 0))?.id).toBe('overflow')
	})

	it('keeps size at or below an explicit capacity when inserting capacity+1 distinct never-read ids', async () => {
		const store = new InMemorySessionStore<Session>({ capacity: 5 })
		for (const index of Array.from({ length: 6 }, (_, position) => position))
			await store.set(buildSession(`id-${index}`), 0)
		const entries: Array<Session | undefined> = []
		for (const index of Array.from({ length: 6 }, (_, position) => position)) {
			entries.push(await store.get(`id-${index}`, 0))
		}
		const alive = entries.filter((entry) => entry !== undefined).length
		expect(alive).toBeLessThanOrEqual(5)
	})

	it('evicts the least-recently-WRITTEN id, not the least-recently-inserted', async () => {
		const store = new InMemorySessionStore<Session>({ capacity: 2 })
		await store.set(buildSession('a', '1'), 0)
		await store.set(buildSession('b', '2'), 0)
		// Touch 'a' again — refreshes its write recency, making 'b' the oldest.
		await store.set(buildSession('a', '1-touched'), 0)
		// Inserting a brand-new id exceeds capacity — evicts the least-recently-written, 'b'.
		await store.set(buildSession('c', '3'), 0)
		expect(await store.get('b', 0)).toBeUndefined()
		expect((await store.get('a', 0))?.state.get('mark')).toBe('1-touched')
		expect((await store.get('c', 0))?.state.get('mark')).toBe('3')
	})

	it('refreshes recency on a live read so read sessions survive later inserts', async () => {
		const store = new InMemorySessionStore<Session>({ capacity: 2 })
		await store.set(buildSession('read', '1'), 0)
		await store.set(buildSession('idle', '2'), 0)
		expect((await store.get('read', 0))?.id).toBe('read')
		await store.set(buildSession('new', '3'), 0)
		expect(await store.get('idle', 0)).toBeUndefined()
		expect((await store.get('read', 0))?.state.get('mark')).toBe('1')
	})

	it('evicts exactly one entry per insert at capacity, the least recently used, even when others expired', async () => {
		const evicted: string[] = []
		const store = new InMemorySessionStore<Session>({
			capacity: 3,
			ttl: 100,
			evict: (id) => evicted.push(id),
		})
		await store.set(buildSession('a'), 0)
		await store.set(buildSession('b'), 0)
		await store.set(buildSession('c'), 500)
		await store.set(buildSession('d'), 500)
		expect(evicted).toEqual(['a'])
		expect((await store.get('c', 550))?.id).toBe('c')
		expect(await store.get('b', 550)).toBeUndefined()
		expect(evicted).toEqual(['a', 'b'])
		await store.set(buildSession('e'), 550)
		await store.set(buildSession('f'), 550)
		expect(evicted).toEqual(['a', 'b', 'd'])
	})

	it('leaves no tick behind for a deleted id, so a later eviction takes the least recently used live id', async () => {
		const evicted: string[] = []
		const store = new InMemorySessionStore<Session>({
			capacity: 2,
			evict: (id) => evicted.push(id),
		})
		await store.set(buildSession('a'), 0)
		await store.set(buildSession('b'), 0)
		await store.delete('a')
		await store.set(buildSession('c'), 0)
		await store.set(buildSession('d'), 0)
		expect(evicted).toEqual(['b'])
	})

	it('keeps an id that an evict callback writes during its own insert, then evicts in recency order', async () => {
		const evicted: string[] = []
		const store: InMemorySessionStore<Session> = new InMemorySessionStore<Session>({
			capacity: 2,
			evict: (id) => {
				evicted.push(id)
				if (id === 'a') void store.set(buildSession('c', 'inner'), 0)
			},
		})
		await store.set(buildSession('a'), 0)
		await store.set(buildSession('b'), 0)
		await store.set(buildSession('c', 'outer'), 0)
		expect((await store.get('b', 0))?.id).toBe('b')
		expect((await store.get('c', 0))?.id).toBe('c')
		await store.set(buildSession('d'), 0)
		expect(evicted).toEqual(['a', 'b'])
	})

	it('keeps store size within capacity when an evict callback inserts a different session id', async () => {
		const evicted: string[] = []
		const store: InMemorySessionStore<Session> = new InMemorySessionStore<Session>({
			capacity: 2,
			evict: (id) => {
				evicted.push(id)
				if (id === 'a') void store.set(buildSession('x', 'reentrant'), 0)
			},
		})
		await store.set(buildSession('a'), 0)
		await store.set(buildSession('b'), 0)
		await store.set(buildSession('c'), 0)
		const entries = await Promise.all(['a', 'b', 'c', 'x'].map((id) => store.get(id, 0)))
		const alive = entries.filter((entry) => entry !== undefined).map((entry) => entry.id)
		expect(alive).toEqual(['c', 'x'])
		expect(evicted).toEqual(['a', 'b'])
	})

	it('holds no heap per live read of a held session: bytes per read stay within the bound', async () => {
		const store = new InMemorySessionStore<Session>({ capacity: 8 })
		for (const index of [0, 1, 2, 3]) await store.set(buildSession(`held-${index}`), 0)
		const retained = await measureReadRetention(
			(index) => store.get(`held-${index % 4}`, 0),
			READ_RETENTION_COUNT,
		)
		expect(Number.isFinite(retained)).toBe(true)
		expect(retained).toBeLessThanOrEqual(READ_RETENTION_BOUND)
	}, 60000)

	it('evicts at capacity in time constant in the store size when a live read of a held id precedes each insert', async () => {
		const growth = await measureSessionGrowth(SESSION_GROWTH_SIZE, 4 * SESSION_GROWTH_SIZE, true)
		expect(Number.isFinite(growth)).toBe(true)
		expect(growth).toBeLessThan(SESSION_GROWTH_BOUND)
	})

	it('evicts at capacity in time constant in the store size: t(4n)/t(n) stays under the bound', async () => {
		const growth = await measureSessionGrowth(SESSION_GROWTH_SIZE, 4 * SESSION_GROWTH_SIZE)
		expect(Number.isFinite(growth)).toBe(true)
		expect(growth).toBeLessThan(SESSION_GROWTH_BOUND)
	})

	it('invokes evict with the evicted id on a capacity eviction', async () => {
		const evicted: string[] = []
		const store = new InMemorySessionStore<Session>({
			capacity: 1,
			evict: (id) => evicted.push(id),
		})
		await store.set(buildSession('a', '1'), 0)
		await store.set(buildSession('b', '2'), 0)
		expect(evicted).toEqual(['a'])
	})

	it('swallows a throwing evict callback without affecting the store', async () => {
		const store = new InMemorySessionStore<Session>({
			capacity: 1,
			evict: () => {
				throw new Error('evict callback is broken')
			},
		})
		await store.set(buildSession('a', '1'), 0)
		await expect(store.set(buildSession('b', '2'), 0)).resolves.toBeUndefined()
		expect((await store.get('b', 0))?.state.get('mark')).toBe('2')
	})

	it('throws a ContractError for capacity 0, negative, or non-integer', () => {
		expect(() => new InMemorySessionStore({ capacity: 0 })).toThrow(ContractError)
		expect(() => new InMemorySessionStore({ capacity: -1 })).toThrow(ContractError)
		expect(() => new InMemorySessionStore({ capacity: 1.5 })).toThrow(ContractError)
	})
})

describe('InMemorySessionStore delete', () => {
	it('deletes a present session so a later get resolves undefined', async () => {
		const store = new InMemorySessionStore<Session>()
		await store.set(buildSession('a'), 0)
		await store.delete('a')
		expect(await store.get('a', 0)).toBeUndefined()
	})

	it('is a total no-op deleting an absent id (never throws)', async () => {
		const store = new InMemorySessionStore<Session>()
		await expect(store.delete('missing')).resolves.toBeUndefined()
	})
})
