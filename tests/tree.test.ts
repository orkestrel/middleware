import type { MatrixTime, TLACase } from '@orkestrel/test'
import { Session, SessionControl } from '@src/server'
import {
	appendMatrixConflict,
	dropMatrixRow,
	executeScenarios,
	filterMatrixRows,
	renderTLAFindings,
	replaceMatrixOutcome,
	replaceMatrixRow,
	replaceMatrixWhy,
	scanMatrix,
	scanMatrixCases,
	scanMatrixIdle,
	scanMatrixSilent,
	scanMatrixSpoken,
	scanMatrixTransitions,
	scanMatrixUnlisted,
} from '@orkestrel/test'
import { listTLASpecs, readTLASpec, scanTLA, scanTLACitations } from '@orkestrel/test/server'
import * as tla from 'tla'
import { describe, expect, it } from 'vitest'
import {
	buildCORSCases,
	buildCSRFCases,
	buildSessionControlScenarios,
	CORS_SUBJECTS,
	CSRF_SUBJECTS,
	SESSION_CONTROL_EVENTS,
	SESSION_CONTROL_STATES,
	SESSION_CONTROL_SUBJECTS,
} from './setup.js'
import {
	readMiddlewareMatrix,
	TLA_CASES,
	TLA_FIXTURES_DIRECTORY,
	WORKSPACE_ROOT,
} from './setupServer.js'

const SESSION_CONTROL_MATRIX = readMiddlewareMatrix('sessionControl')
const CORS_MATRIX = readMiddlewareMatrix('cors')
const CSRF_MATRIX = readMiddlewareMatrix('csrf')

describe('SessionControl lifecycle transition matrix', () => {
	it('passes structural soundness and formal transition checks across all states and events', () => {
		expect(SESSION_CONTROL_MATRIX.findings).toEqual([])
		expect(scanMatrix(SESSION_CONTROL_MATRIX)).toEqual([])
		expect(scanMatrixUnlisted(SESSION_CONTROL_MATRIX, 'from', SESSION_CONTROL_STATES)).toEqual([])
		expect(scanMatrixUnlisted(SESSION_CONTROL_MATRIX, 'event', SESSION_CONTROL_EVENTS)).toEqual([])
		expect(
			scanMatrixTransitions(SESSION_CONTROL_MATRIX, {
				states: SESSION_CONTROL_STATES,
				events: SESSION_CONTROL_EVENTS,
				initial: ['active'],
				terminal: ['destroyed'],
				time: 'ruled',
			}),
		).toEqual([])
		expect(
			scanMatrixSilent(SESSION_CONTROL_MATRIX, SESSION_CONTROL_SUBJECTS, 'to', 'ruled'),
		).toEqual([])
		expect(scanMatrixIdle(SESSION_CONTROL_MATRIX, SESSION_CONTROL_SUBJECTS, 'ruled')).toEqual([])
	})

	it('executes real SessionControl lifecycle transition scenarios cleanly', async () => {
		const scenarios = buildSessionControlScenarios()
		expect(scenarios).toHaveLength(6)
		await executeScenarios(scenarios, () => new SessionControl(new Session('matrix-session')))
	})

	it('rejects planted missing transitions, terminal leaks, and conflicting rules', () => {
		const time: MatrixTime = 'ruled'
		const options = {
			states: SESSION_CONTROL_STATES,
			events: SESSION_CONTROL_EVENTS,
			initial: ['active'],
			terminal: ['destroyed'],
			time,
		}
		expect(
			scanMatrixTransitions(dropMatrixRow(SESSION_CONTROL_MATRIX, 'sessionControl-2'), options)
				.length,
		).toBeGreaterThan(0)
		expect(
			scanMatrixTransitions(
				replaceMatrixOutcome(SESSION_CONTROL_MATRIX, 'sessionControl-5', 'to', 'rotated'),
				options,
			).length,
		).toBeGreaterThan(0)
		expect(
			scanMatrix(
				appendMatrixConflict(SESSION_CONTROL_MATRIX, 'sessionControl-1', 'to', 'destroyed'),
			).length,
		).toBeGreaterThan(0)
	})
})

describe('CORS header resolution decision matrix', () => {
	it('passes structural soundness and matches createCORS across all 18 combinations', async () => {
		expect(CORS_MATRIX.findings).toEqual([])
		expect(scanMatrix(CORS_MATRIX)).toEqual([])
		expect(scanMatrixUnlisted(CORS_MATRIX, 'originMode', ['wildcard', 'fixed', 'list'])).toEqual([])
		expect(
			scanMatrixUnlisted(CORS_MATRIX, 'originMatch', ['matched', 'unmatched', 'missing']),
		).toEqual([])
		expect(scanMatrixUnlisted(CORS_MATRIX, 'preflight', [false, true])).toEqual([])
		const cases = await buildCORSCases()
		expect(cases).toHaveLength(18)
		expect(scanMatrixCases(CORS_MATRIX, cases, 'ruled')).toEqual([])
		expect(scanMatrixSilent(CORS_MATRIX, CORS_SUBJECTS, 'allowOrigin', 'ruled')).toEqual([])
		expect(scanMatrixIdle(CORS_MATRIX, CORS_SUBJECTS, 'ruled')).toEqual([])
		expect(
			scanMatrixSpoken(CORS_MATRIX, [[/\b(matched|unmatched|missing)\b/i, ['originMatch']]]),
		).toEqual([])
	})

	it('rejects planted gaps, wrong outcomes, ungrounded rationales, and filtered silence', async () => {
		const cases = await buildCORSCases()
		expect(
			scanMatrixCases(dropMatrixRow(CORS_MATRIX, 'cors-5'), cases, 'ruled').length,
		).toBeGreaterThan(0)
		expect(
			scanMatrixCases(
				replaceMatrixOutcome(CORS_MATRIX, 'cors-5', 'allowOrigin', 'absent'),
				cases,
				'ruled',
			).length,
		).toBeGreaterThan(0)
		expect(
			scanMatrixCases(
				replaceMatrixRow(CORS_MATRIX, 'cors-1', (row) => ({
					...row,
					checks: [{ field: 'originMode', comparison: 'equals', value: 'unknown' }],
				})),
				cases,
				'ruled',
			).length,
		).toBeGreaterThan(0)
		expect(
			scanMatrixSpoken(
				replaceMatrixWhy(CORS_MATRIX, 'cors-1', 'Wildcard mode ignores matched origins.'),
				[[/\b(matched|unmatched|missing)\b/i, ['originMatch']]],
			).length,
		).toBeGreaterThan(0)
		expect(
			scanMatrixSilent(
				filterMatrixRows(CORS_MATRIX, (row) => row.id !== 'cors-1'),
				CORS_SUBJECTS,
				'allowOrigin',
				'ruled',
			).length,
		).toBeGreaterThan(0)
	})
})

describe('CSRF verification and cookie issuance decision matrix', () => {
	it('passes structural soundness and matches createCSRF across all 18 combinations', async () => {
		expect(CSRF_MATRIX.findings).toEqual([])
		expect(scanMatrix(CSRF_MATRIX)).toEqual([])
		expect(scanMatrixUnlisted(CSRF_MATRIX, 'safeMethod', [false, true])).toEqual([])
		expect(scanMatrixUnlisted(CSRF_MATRIX, 'binding', ['session', 'nonce', 'empty'])).toEqual([])
		expect(scanMatrixUnlisted(CSRF_MATRIX, 'token', ['valid', 'invalid', 'absent'])).toEqual([])
		const cases = await buildCSRFCases()
		expect(cases).toHaveLength(18)
		expect(scanMatrixCases(CSRF_MATRIX, cases, 'ruled')).toEqual([])
		expect(scanMatrixSilent(CSRF_MATRIX, CSRF_SUBJECTS, 'decision', 'ruled')).toEqual([])
		expect(scanMatrixIdle(CSRF_MATRIX, CSRF_SUBJECTS, 'ruled')).toEqual([])
		expect(
			scanMatrixSpoken(CSRF_MATRIX, [
				[/\b(session-bound|nonce-bound|no binding)\b/i, ['binding']],
				[/\bsubmitted token\b/i, ['token']],
			]),
		).toEqual([])
	})

	it('rejects planted gaps, wrong outcomes, ungrounded rationales, and conflicting rules', async () => {
		const cases = await buildCSRFCases()
		expect(
			scanMatrixCases(dropMatrixRow(CSRF_MATRIX, 'csrf-4'), cases, 'ruled').length,
		).toBeGreaterThan(0)
		expect(
			scanMatrixCases(
				replaceMatrixOutcome(CSRF_MATRIX, 'csrf-4', 'decision', 'forbidden'),
				cases,
				'ruled',
			).length,
		).toBeGreaterThan(0)
		expect(
			scanMatrixSpoken(
				replaceMatrixWhy(
					CSRF_MATRIX,
					'csrf-7',
					'Unsafe requests with no binding reject an invalid submitted token.',
				),
				[[/\b(session-bound|nonce-bound|no binding)\b/i, ['binding']]],
			).length,
		).toBeGreaterThan(0)
		expect(
			scanMatrix(appendMatrixConflict(CSRF_MATRIX, 'csrf-4', 'decision', 'forbidden')).length,
		).toBeGreaterThan(0)
	})
})

describe('TLA-ts concurrency models', () => {
	it('lists every tracked TLA-ts specification 1:1 with TLA_CASES', () => {
		const names = TLA_CASES.map((entry: TLACase) => entry.name)
		expect(listTLASpecs(TLA_FIXTURES_DIRECTORY)).toStrictEqual(
			names.toSorted((left, right) => left.localeCompare(right, 'en')),
		)
	})

	it.for(TLA_CASES)(
		'verifies $name TLA-ts model and negative controls',
		{ timeout: 60_000 },
		async (entry) => {
			const source = readTLASpec(TLA_FIXTURES_DIRECTORY, entry.name)
			expect(renderTLAFindings(scanTLACitations(WORKSPACE_ROOT, entry, source))).toBe('')
			const result = await scanTLA(tla, entry, source)
			expect(renderTLAFindings(result.findings)).toBe('')
			expect(result.distinct).toBeGreaterThan(0)
		},
	)
})
