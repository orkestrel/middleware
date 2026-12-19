// Traces: src/server/stores/InMemorySessionStore.ts:88-145
// Traces: src/server/stores/InMemoryLimiterStore.ts:33-59

interface BoundedStoreEvictState {
	size: number
	hasIncoming: boolean
	phase: 'idle' | 'reserving' | 'inEvict' | 'inserting' | 'done'
	reentryUsed: boolean
	sameKeyEntries: number
}

const state: BoundedStoreEvictState = {
	size: 2,
	hasIncoming: false,
	phase: 'idle',
	reentryUsed: false,
	sameKeyEntries: 0,
}

export function startInsert(): void {
	if (state.phase !== 'idle') return
	state.phase = 'reserving'
}

export function reserveStep(): void {
	if (state.phase !== 'reserving') return
	if (state.hasIncoming || state.size < 2) {
		state.phase = 'inserting'
		return
	}
	state.size = state.size - 1
	state.phase = 'inEvict'
}

export function evictCallback(effect: 'none' | 'insertOther' | 'insertSame'): void {
	if (state.phase !== 'inEvict') return
	if (effect === 'insertOther' && !state.reentryUsed) {
		state.reentryUsed = true
		state.size = state.size + 1
	}
	if (effect === 'insertSame' && !state.reentryUsed) {
		state.reentryUsed = true
		state.hasIncoming = true
		state.size = state.size + 1
		state.sameKeyEntries = state.sameKeyEntries + 1
	}
	state.phase = 'reserving'
}

export function commitInsert(): void {
	if (state.phase !== 'inserting') return
	if (!state.hasIncoming) {
		state.hasIncoming = true
		state.size = state.size + 1
		state.sameKeyEntries = state.sameKeyEntries + 1
	}
	state.phase = 'done'
}

export function sizeWithinCapacity(): boolean {
	return state.size <= 2
}

export function incomingPresentWhenDone(): boolean {
	return state.phase !== 'done' || state.hasIncoming
}

export function singleEntryPerKey(): boolean {
	return state.sameKeyEntries <= 1
}
