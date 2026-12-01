import { Session } from '@src/server'
import { describe, expect, it } from 'vitest'

// ============================================================================
//  @orkestrel/middleware — Session entity unit tests.
// ============================================================================

describe('Session', () => {
	it('publishes the given id through a readonly getter', () => {
		const session = new Session('abc123')
		expect(session.id).toBe('abc123')
	})

	it('starts with an empty state view', () => {
		const session = new Session('abc123')
		expect(session.state).toBeInstanceOf(Map)
		expect(session.state.size).toBe(0)
	})

	it('reads state directly and mutates it via the mutators', () => {
		const session = new Session('abc123')
		session.set('userId', 'u_1')
		expect(session.state.get('userId')).toBe('u_1')
		expect(session.delete('userId')).toBe(true)
		expect(session.state.has('userId')).toBe(false)
	})

	it('reports false from delete for a key the session never held', () => {
		const session = new Session('abc123')
		expect(session.delete('absent')).toBe(false)
	})

	it('empties the state on clear and leaves the id in place', () => {
		const session = new Session('abc123')
		session.set('userId', 'u_1')
		session.set('role', 'admin')
		session.clear()
		expect(session.state.size).toBe(0)
		expect(session.id).toBe('abc123')
	})

	it('keeps independent state across two sessions constructed with the same id', () => {
		const first = new Session('same-id')
		const second = new Session('same-id')
		first.set('key', 'value')
		expect(second.state.has('key')).toBe(false)
	})
})
