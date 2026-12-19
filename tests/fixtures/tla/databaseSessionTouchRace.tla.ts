// Traces: src/server/stores/DatabaseSessionStore.ts:82-123

interface DatabaseSessionTouchState {
	rowExists: boolean
	expired: boolean
	getPhase: 'idle' | 'read' | 'touched' | 'returnedSession' | 'returnedNone'
	touchSucceeded: boolean
}

const state: DatabaseSessionTouchState = {
	rowExists: true,
	expired: false,
	getPhase: 'idle',
	touchSucceeded: false,
}

export function expireRow(): void {
	if (state.getPhase !== 'idle' || !state.rowExists || state.expired) return
	state.expired = true
}

export function beginGetRead(): void {
	if (state.getPhase !== 'idle') return
	if (!state.rowExists) {
		state.getPhase = 'returnedNone'
		return
	}
	if (state.expired) {
		state.rowExists = false
		state.getPhase = 'returnedNone'
		return
	}
	state.getPhase = 'read'
}

export function concurrentDelete(): void {
	if (!state.rowExists) return
	state.rowExists = false
}

export function completeTouch(): void {
	if (state.getPhase !== 'read') return
	state.touchSucceeded = state.rowExists
	state.getPhase = 'touched'
}

export function resolveGet(): void {
	if (state.getPhase !== 'touched') return
	if (!state.touchSucceeded) {
		state.getPhase = 'returnedNone'
		return
	}
	state.getPhase = 'returnedSession'
}

export function noRevokedSessionReturned(): boolean {
	return state.getPhase !== 'returnedSession' || state.touchSucceeded
}

export function noExpiredSessionReturned(): boolean {
	return state.getPhase !== 'returnedSession' || !state.expired
}

export function expiredRowEvictedOnRead(): boolean {
	return !state.expired || state.getPhase !== 'returnedNone' || !state.rowExists
}
