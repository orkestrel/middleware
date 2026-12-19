import type {
	SessionInterface,
	SessionLimits,
	SessionRestoreFunction,
	SessionRow,
	SessionStoreInterface,
} from '../types.js'
import type { Guard } from '@orkestrel/contract'
import type { TableInterface } from '@orkestrel/database'
import type { Session } from '../Session.js'
import { SESSION_LIMITS_CONTRACT } from '../contracts.js'
import { admitOptions, sessionExpired, snapshotSession } from '../helpers.js'

/**
 * Implements a durable {@link SessionStoreInterface} over an `@orkestrel/database`
 * table — the same idle-timeout + absolute-lifetime contract as
 * {@link InMemorySessionStore}, backed by a caller-supplied `TableInterface`
 * instead of an in-process `Map`.
 *
 * @typeParam S - The stored session entity type
 *
 * @remarks
 * `get` reads the row, evicts (removes the row) when `sessionExpired`
 * reports either threshold elapsed, then rebuilds the session through the
 * `restore` step it was constructed with — a malformed snapshot or one that
 * fails the caller's guard resolves `undefined` rather than throwing.
 * `createDatabaseSessionStore` supplies `createRestoredSession` as that step,
 * so a caller reaching the factory never states it. A live read
 * touches `seen`. `set` preserves an existing row's `created` across a
 * re-`set` of the same id (stamped once at the first `set`), mirroring
 * {@link InMemorySessionStore}. `delete` of an absent id is a no-op (the
 * table's `remove` contract).
 *
 * A malformed-snapshot or failed-guard `undefined` leaves the row in place —
 * unlike the expired path, which removes it. This is deliberate: a
 * caller-contextual guard may reject a session that is still perfectly
 * valid for another flow reading the same table (a differently-shaped `S`,
 * a stricter guard mid-rollout), so `get` never destroys data on a guard
 * miss. A row that no caller's guard ever accepts again self-heals after its
 * `ttl`/`lifetime` elapses on a later `get`.
 *
 * @throws {ContractError} When the constructor refuses its options bag whole: an undeclared key, or a `ttl` or `lifetime` that is not a positive finite number
 *
 * @example
 * ```ts
 * const store = new DatabaseSessionStore(table, isSession, createRestoredSession, {
 * 	ttl: 60_000,
 * })
 * await store.set(new Session('abc'), Date.now())
 * ```
 */
export class DatabaseSessionStore<
	S extends SessionInterface = Session,
> implements SessionStoreInterface<S> {
	readonly #table: TableInterface<SessionRow>
	readonly #guard: Guard<S>
	readonly #restore: SessionRestoreFunction
	readonly #ttl: number | undefined
	readonly #lifetime: number | undefined

	constructor(
		table: TableInterface<SessionRow>,
		guard: Guard<S>,
		restore: SessionRestoreFunction,
		options?: SessionLimits,
	) {
		admitOptions('DatabaseSessionStore', SESSION_LIMITS_CONTRACT, options)
		this.#table = table
		this.#guard = guard
		this.#restore = restore
		this.#ttl = options?.ttl
		this.#lifetime = options?.lifetime
	}

	/**
	 * Reads a session by id, applying the idle and absolute expiry against `now`.
	 *
	 * @param id - The session id to read
	 * @param now - The caller's clock reading the expiry is measured against
	 * @returns The stored session, or `undefined` when it is absent or expired
	 */
	async get(id: string, now: number): Promise<S | undefined> {
		const row = await this.#table.get(id)
		if (row === undefined) return undefined
		if (
			sessionExpired(row, now, {
				...(this.#ttl === undefined ? {} : { ttl: this.#ttl }),
				...(this.#lifetime === undefined ? {} : { lifetime: this.#lifetime }),
			})
		) {
			await this.#table.remove(id)
			return undefined
		}
		const session = this.#restore(row.session)
		if (session === undefined || !this.#guard(session)) return undefined
		const touched = await this.#table.update(id, { seen: now })
		if (!touched) return undefined
		return session
	}

	/**
	 * Persists a session under its own `id`, refreshing its idle window.
	 *
	 * @param session - The session to persist, keyed by its own `id`
	 * @param now - The caller's clock reading stamped as the session's `seen`
	 * @returns A promise that resolves after the session is stored
	 */
	async set(session: S, now: number): Promise<void> {
		const id = session.id
		const existing = await this.#table.get(id)
		const created = existing?.created ?? now
		await this.#table.set({ id, session: snapshotSession(session), seen: now, created })
	}

	/**
	 * Removes a session by id — a no-op on an absent id, never throws.
	 *
	 * @param id - The session id to remove
	 * @returns A promise that resolves after the id is absent from the store
	 */
	async delete(id: string): Promise<void> {
		await this.#table.remove(id)
	}
}
