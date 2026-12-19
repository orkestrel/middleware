import { createLimiter, createInMemoryLimiterStore, InMemoryLimiterStore } from '@src/server'
import { ContractError } from '@orkestrel/contract'
import { createRecorder } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import {
	buildTestRequest,
	createTestContext,
	LIMITER_GROWTH_BOUND,
	LIMITER_GROWTH_SIZE,
	measureLimiterGrowth,
} from '../../../setup.js'

describe('InMemoryLimiterStore', () => {
	it('evicts at capacity in time constant in the store size when a held key is consumed before each insert', async () => {
		const growth = await measureLimiterGrowth(LIMITER_GROWTH_SIZE, 4 * LIMITER_GROWTH_SIZE)
		expect(Number.isFinite(growth)).toBe(true)
		expect(growth).toBeLessThan(LIMITER_GROWTH_BOUND)
	})

	it('reports the same window instant as expiry across denial and renewal', async () => {
		const store = new InMemoryLimiterStore()
		const limits = { max: 1, window: 10 }
		expect(await store.consume('key', 5, limits)).toEqual({ admitted: true, expiry: 15 })
		expect(await store.consume('key', 14, limits)).toEqual({ admitted: false, expiry: 15 })
		expect(await store.consume('key', 15, limits)).toEqual({ admitted: true, expiry: 25 })
	})

	it('admits exactly the maximum under concurrent consumption', async () => {
		const store = createInMemoryLimiterStore()
		const results = await Promise.all(
			Array.from({ length: 20 }, () => store.consume('key', 100, { max: 3, window: 50 })),
		)
		expect(results.filter((result) => result.admitted)).toHaveLength(3)
		expect(results.every((result) => result.expiry === 150)).toBe(true)
	})

	it('retains active limits and takes the current maximum when a window resets', async () => {
		const store = new InMemoryLimiterStore()
		expect(await store.consume('key', 0, { max: 1, window: 10 })).toEqual({
			admitted: true,
			expiry: 10,
		})
		expect(await store.consume('key', 9, { max: 3, window: 20 })).toEqual({
			admitted: false,
			expiry: 10,
		})
		const results = await Promise.all(
			Array.from({ length: 4 }, () => store.consume('key', 10, { max: 3, window: 20 })),
		)
		expect(results.map((result) => result.admitted)).toEqual([true, true, true, false])
		expect(results.every((result) => result.expiry === 30)).toBe(true)
	})

	it('evicts the least recently consumed key and isolates eviction throws', async () => {
		const evictions = createRecorder<[string]>()
		const store = new InMemoryLimiterStore({
			capacity: 2,
			evict: (key) => {
				evictions.handler(key)
				throw new Error('observer')
			},
		})
		const limits = { max: 1, window: 100 }
		await store.consume('a', 0, limits)
		await store.consume('b', 0, limits)
		await store.consume('a', 0, limits)
		expect((await store.consume('c', 0, limits)).admitted).toBe(true)
		expect(evictions.calls).toEqual([['b']])
		expect((await store.consume('b', 0, limits)).admitted).toBe(true)
		expect(evictions.calls).toEqual([['b'], ['a']])
	})

	it('refuses zero capacity and shares a supplied store across middleware instances', async () => {
		expect(() => new InMemoryLimiterStore({ capacity: 0 })).toThrow(ContractError)
		const store = new InMemoryLimiterStore()
		const first = createLimiter({ max: 1, window: 100, store, clock: () => 0 })
		const second = createLimiter({ max: 1, window: 100, store, clock: () => 0 })
		const request = buildTestRequest('/')
		const context = createTestContext(request, {})
		expect((await first(request, context, async () => new Response('ok'))).status).toBe(200)
		expect((await second(request, context, async () => new Response('ok'))).status).toBe(429)
	})

	it('enforces capacity and preserves re-entrant consumption when evict consumes another or the same key', async () => {
		const otherEvictions: string[] = []
		const otherStore: InMemoryLimiterStore = new InMemoryLimiterStore({
			capacity: 2,
			evict: (key) => {
				otherEvictions.push(key)
				if (key === 'a') void otherStore.consume('x', 0, { max: 1, window: 100 })
			},
		})
		const single = { max: 1, window: 100 }
		await otherStore.consume('a', 0, single)
		await otherStore.consume('b', 0, single)
		await otherStore.consume('c', 0, single)
		expect(otherEvictions).toEqual(['a', 'b'])
		expect((await otherStore.consume('x', 0, single)).admitted).toBe(false)
		expect((await otherStore.consume('c', 0, single)).admitted).toBe(false)

		const sameStore: InMemoryLimiterStore = new InMemoryLimiterStore({
			capacity: 2,
			evict: (key) => {
				if (key === 'a') void sameStore.consume('c', 0, { max: 2, window: 100 })
			},
		})
		const pair = { max: 2, window: 100 }
		await sameStore.consume('a', 0, pair)
		await sameStore.consume('b', 0, pair)
		expect((await sameStore.consume('c', 0, pair)).admitted).toBe(true)
		expect((await sameStore.consume('c', 0, pair)).admitted).toBe(false)
	})
})
