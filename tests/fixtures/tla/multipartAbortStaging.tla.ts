// Traces: src/server/MultipartParser.ts:83-140
// Traces: src/server/Upload.ts:56-85

interface MultipartAbortStagingState {
	phase: 'parsing' | 'stagingFile' | 'postLoop' | 'cleaning' | 'resolved' | 'rejected'
	aborted: boolean
	partsRemaining: number
	stagedFiles: number
	handleOpen: boolean
	readerCancelled: boolean
}

const state: MultipartAbortStagingState = {
	phase: 'parsing',
	aborted: false,
	partsRemaining: 2,
	stagedFiles: 0,
	handleOpen: false,
	readerCancelled: false,
}

export function abortRequest(): void {
	if (state.phase === 'resolved' || state.phase === 'rejected' || state.aborted) return
	state.aborted = true
	state.readerCancelled = true
}

export function beginFilePart(): void {
	if (state.phase !== 'parsing') return
	if (state.aborted) {
		state.phase = 'cleaning'
		return
	}
	if (state.partsRemaining === 0) {
		state.phase = 'postLoop'
		return
	}
	state.phase = 'stagingFile'
	state.handleOpen = true
	state.stagedFiles = state.stagedFiles + 1
}

export function finishFilePart(): void {
	if (state.phase !== 'stagingFile') return
	state.partsRemaining = state.partsRemaining - 1
	if (state.aborted) {
		state.phase = 'cleaning'
		return
	}
	state.handleOpen = false
	state.phase = 'parsing'
}

export function commitBody(): void {
	if (state.phase !== 'postLoop') return
	if (state.aborted) {
		state.phase = 'cleaning'
		return
	}
	state.readerCancelled = true
	state.phase = 'resolved'
}

export function runCleanup(): void {
	if (state.phase !== 'cleaning') return
	state.handleOpen = false
	state.stagedFiles = 0
	state.readerCancelled = true
	state.phase = 'rejected'
}

export function noResolveWhenAborted(): boolean {
	return state.phase !== 'resolved' || !state.aborted
}

export function noStagedFilesAfterReject(): boolean {
	return state.phase !== 'rejected' || state.stagedFiles === 0
}

export function noHandleOpenWhenSettled(): boolean {
	return (state.phase !== 'resolved' && state.phase !== 'rejected') || !state.handleOpen
}

export function readerClosedWhenSettled(): boolean {
	return (state.phase !== 'resolved' && state.phase !== 'rejected') || state.readerCancelled
}
