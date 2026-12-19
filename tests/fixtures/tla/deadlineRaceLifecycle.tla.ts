// Traces: src/server/middlewares.ts:378-412

interface DeadlineRaceState {
	phase: 'init' | 'racing' | 'settled'
	timerArmed: boolean
	downstreamState: 'pending' | 'resolved' | 'rejected' | 'syncThrow'
	winner: 'none' | 'downstream' | 'expired'
	bodyCancelled: boolean
	contextAborted: boolean
}

const state: DeadlineRaceState = {
	phase: 'init',
	timerArmed: false,
	downstreamState: 'pending',
	winner: 'none',
	bodyCancelled: false,
	contextAborted: false,
}

export function startAndInvoke(syncOutcome: 'pending' | 'syncThrow'): void {
	if (state.phase !== 'init') return
	state.timerArmed = true
	if (syncOutcome === 'syncThrow') {
		state.downstreamState = 'syncThrow'
		state.phase = 'settled'
		state.timerArmed = false
		return
	}
	state.phase = 'racing'
}

export function downstreamResolve(): void {
	if (state.downstreamState !== 'pending' || state.phase === 'init') return
	state.downstreamState = 'resolved'
	if (state.phase === 'racing') {
		state.winner = 'downstream'
		state.phase = 'settled'
		state.timerArmed = false
		return
	}
	if (state.winner === 'expired') {
		state.bodyCancelled = true
	}
}

export function downstreamReject(): void {
	if (state.downstreamState !== 'pending' || state.phase === 'init') return
	state.downstreamState = 'rejected'
	if (state.phase === 'racing') {
		state.phase = 'settled'
		state.timerArmed = false
	}
}

export function timeoutExpire(): void {
	if (state.phase !== 'racing' || !state.timerArmed) return
	state.contextAborted = true
	state.winner = 'expired'
	state.phase = 'settled'
	state.timerArmed = false
}

export function noTimerArmedWhenSettled(): boolean {
	return state.phase !== 'settled' || !state.timerArmed
}

export function lateDownstreamBodyCancelled(): boolean {
	return state.winner !== 'expired' || state.downstreamState !== 'resolved' || state.bodyCancelled
}

export function expiredWinnerAbortsContext(): boolean {
	return state.winner !== 'expired' || state.contextAborted
}
