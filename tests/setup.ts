import type {
	Connection,
	MiddlewareContext,
	MiddlewareHandler,
	NextFunction,
	SignerInterface,
} from '@orkestrel/server'
import type { MatrixCase, MatrixSubject, StateScenario } from '@orkestrel/test'
import type { TableInterface } from '@orkestrel/database'
import type {
	CSRFState,
	LimiterStoreInterface,
	SessionControlInterface,
	SessionInterface,
	SessionLimits,
	SessionRow,
	SessionState,
	SessionStoreInterface,
	SessionTransportInterface,
} from '@src/server'
import type { SessionControl } from '@src/server'
import {
	ContentTooLargeError,
	compose,
	createSigner,
	isHTTPError,
	readBody,
} from '@orkestrel/server'
import { createDatabase, createInMemoryDriver } from '@orkestrel/database'
import { buildMatrixSubjects, createRecorder } from '@orkestrel/test'
import {
	createCORS,
	createCSRF,
	createDatabaseSessionStore,
	createRestoredSession,
	isSession,
	InMemoryLimiterStore,
	InMemorySessionStore,
	Session,
	sessionColumns,
	signCSRFToken,
} from '@src/server'

// ── Middleware test harness ──────────────────────────────────────────────────
//
// Loaded first by every test project (`vite.config.ts` `setupFiles[0]`). Holds
// ONLY helpers with no `node:*` / DOM / Vue dependency. Helpers that read
// the filesystem or a socket live in `setupServer.ts`. This harness composes the
// primitives `@orkestrel/server` and vitest already provide (`compose`,
// `readBody`) rather than re-deriving them.

/** Limits a test request's body to the default byte cap the test harness's {@link createTestContext} applies. */
export const TEST_BODY_LIMIT = 1_048_576

/** Signs every bearer, CSRF, and cookie-transport scenario — the signer each one shares. */
export const TEST_SIGNER = createSigner('test-secret')

/**
 * Builds a `Request` for a test — a tiny, centralized request builder so
 * scenario setup stays uniform across the battery suite.
 *
 * @param path - The request path (and optional query), joined onto a fixed test origin
 * @param init - Standard `RequestInit` fields (`method`, `headers`, `body`, `signal`, …)
 * @returns A `Request` ready to drive through a `MiddlewareHandler`
 *
 * @example
 * ```ts
 * const request = buildTestRequest('/users', { method: 'POST', body: '{"name":"a"}' })
 * ```
 */
export function buildTestRequest(path: string, init?: RequestInit): Request {
	return new Request(new URL(path, 'http://test.local/'), init)
}

/**
 * Builds a {@link MiddlewareContext} over a `Request` — `url`/`method` derived
 * from the request, a given `state` object threaded through in place, and a
 * `body()` backed by the peer's `readBody`, so no suite reimplements the
 * substrate's body-collection pipeline.
 *
 * @typeParam TState - The state slice shape the scenario under test needs
 * @param request - The request the context is derived from
 * @param state - The mutable state object every battery under test reads/writes
 * @param options - The connection facts (a plain socket by default) and the `abort` observer (a recorder of the exchange's abort)
 * @returns A {@link MiddlewareContext} ready to drive a `MiddlewareHandler`
 *
 * @example
 * ```ts
 * const context = createTestContext(buildTestRequest('/'), {})
 * ```
 */
export function createTestContext<TState>(
	request: Request,
	state: TState,
	options?: TestContextOptions,
): MiddlewareContext<TState> {
	const url = new URL(request.url)
	const cached = new MiddlewareValue<Promise<unknown> | undefined>(undefined)
	const connection = options?.connection ?? { encrypted: false }
	const abort = options?.abort
	return {
		url,
		method: request.method,
		state,
		connection,
		body() {
			if (cached.value === undefined) cached.value = readBody(request, { limit: TEST_BODY_LIMIT })
			return cached.value
		},
		abort(reason) {
			abort?.(reason)
		},
	}
}

/** Configures {@link createTestContext}: the connection facts and the observer of the context's `abort`. */
export interface TestContextOptions {
	readonly connection?: Connection
	readonly abort?: (reason?: unknown) => void
}

/** Marks {@link createEchoTerminal}'s default `Response` body, for chain-reached assertions. */
export const ECHO_MARKER = 'echo'

/**
 * Builds a terminal handler for {@link runChain} that returns a fixed marker
 * `Response` — the default innermost handler for a composition scenario that
 * doesn't need its own route logic.
 *
 * @param status - The marker response's status; defaults to `200`
 * @returns A terminal `(request, context) => Promise<Response>` for `compose`
 *
 * @example
 * ```ts
 * const terminal = createEchoTerminal()
 * ```
 */
export function createEchoTerminal<TState>(
	status = 200,
): (request: Request, context: MiddlewareContext<TState>) => Promise<Response> {
	return async () => new Response(ECHO_MARKER, { status })
}

/** Records every request/context this terminal handler was reached with — for asserting the chain reached the terminal, and with what. */
export interface RecordingTerminalInterface<TState> {
	readonly calls: ReadonlyArray<{
		readonly request: Request
		readonly context: MiddlewareContext<TState>
	}>
	readonly count: number
	readonly handler: (request: Request, context: MiddlewareContext<TState>) => Promise<Response>
}

/**
 * Builds a {@link RecordingTerminalInterface} — a real terminal handler, not a
 * mock, that records each invocation's `request` and `context` before answering
 * with the echo marker.
 *
 * @param status - The marker response's status; defaults to `200`
 * @returns A {@link RecordingTerminalInterface}
 *
 * @example
 * ```ts
 * const terminal = createRecordingTerminal()
 * await runChain([middleware], terminal.handler, buildTestRequest('/'), context)
 * terminal.count // 1
 * ```
 */
export function createRecordingTerminal<TState>(status = 200): RecordingTerminalInterface<TState> {
	const calls: Array<{ request: Request; context: MiddlewareContext<TState> }> = []
	return {
		get calls() {
			return calls
		},
		get count() {
			return calls.length
		},
		async handler(request, context) {
			calls.push({ request, context })
			return new Response(ECHO_MARKER, { status })
		},
	}
}

/** Records each call's argument count before answering with a fixed `Response` — a recording {@link NextFunction}, a real downstream continuation. */
export interface RecordingNextInterface {
	readonly calls: readonly number[]
	readonly count: number
	readonly next: NextFunction
}

/**
 * Builds a {@link RecordingNextInterface} — a real `NextFunction` recorder for
 * driving a SINGLE middleware in isolation (without a full `compose` chain),
 * recording each call's argument count.
 *
 * @param response - The `Response` the recorded `next()` resolves with; defaults to a fresh echo `Response`
 * @returns A {@link RecordingNextInterface}
 *
 * @example
 * ```ts
 * const next = createRecordingNext()
 * await middleware(request, context, next.next)
 * next.count // 1
 * ```
 */
export function createRecordingNext(response?: Response): RecordingNextInterface {
	const calls: number[] = []
	return {
		get calls() {
			return calls
		},
		get count() {
			return calls.length
		},
		async next(...args: readonly unknown[]) {
			calls.push(args.length)
			return response ?? new Response(ECHO_MARKER, { status: 200 })
		},
	}
}

/**
 * Runs an ordered middleware chain around a `terminal` handler against one
 * `request`/`context` — a thin invocation of `@orkestrel/server`'s own
 * `compose`, so test files call one helper instead of re-deriving the
 * invocation shape everywhere.
 *
 * @typeParam TState - The consumer's opaque per-request state type
 * @param middleware - The ordered chain, outermost first
 * @param terminal - The innermost handler the chain ultimately reaches
 * @param request - The request driving the chain
 * @param context - The request's {@link MiddlewareContext}
 * @returns The chain's resolved `Response`
 *
 * @example
 * ```ts
 * const response = await runChain([bearer], createEchoTerminal(), request, context)
 * ```
 */
export function runChain<TState>(
	middleware: ReadonlyArray<MiddlewareHandler<TState>>,
	terminal: (request: Request, context: MiddlewareContext<TState>) => Promise<Response>,
	request: Request,
	context: MiddlewareContext<TState>,
): Promise<Response> {
	return compose(middleware, terminal)(request, context)
}

/** Advances a clock by hand for limiter/session determinism, so no suite sleeps on the wall clock. */
export interface ManualClockInterface {
	readonly clock: () => number
	advance(ms: number): void
	set(value: number): void
}

/**
 * Builds a {@link ManualClockInterface} — an injectable `() => number` time
 * source a test advances explicitly, replacing every wall-clock sleep in the
 * limiter/session suites so each one stays deterministic and fast.
 *
 * @param start - The clock's initial value; defaults to `0`
 * @returns A {@link ManualClockInterface}
 *
 * @example
 * ```ts
 * const clock = createManualClock()
 * const limiter = createLimiter({ max: 1, window: 1_000, clock: clock.clock })
 * clock.advance(1_000)
 * ```
 */
export function createManualClock(start = 0): ManualClockInterface {
	const now = new MiddlewareValue(start)
	return {
		clock: () => now.value,
		advance(ms) {
			now.value += ms
		},
		set(value) {
			now.value = value
		},
	}
}

/**
 * Builds a {@link Session} carrying one optional state entry — the scenario
 * builder every session proof drives, so a store or battery test states an id
 * and one distinguishing value instead of re-deriving the entity.
 *
 * @param id - The session id the store keys the entity by
 * @param mark - The value written under the `mark` key; omitted leaves the state empty
 * @returns A `Session` ready to hand to a `SessionStoreInterface`
 *
 * @example
 * ```ts
 * await store.set(buildSession('id-1', 'first'), 0)
 * ```
 */
export function buildSession(id: string, mark?: string): Session {
	const session = new Session(id)
	if (mark !== undefined) session.set('mark', mark)
	return session
}

/**
 * Decompress response bytes back to text through the platform's
 * `DecompressionStream` — the round-trip read every compression proof asserts
 * against, over either shape a buffered body arrives in.
 *
 * @param bytes - The compressed body, as read from `arrayBuffer()` or as a view over one
 * @param encoding - The coding the bytes were compressed with
 * @returns The decoded original text
 *
 * @example
 * ```ts
 * expect(await decompress(await response.arrayBuffer(), 'gzip')).toBe(body)
 * ```
 */
export async function decompress(
	bytes: Uint8Array<ArrayBuffer> | ArrayBuffer,
	encoding: 'gzip' | 'deflate',
): Promise<string> {
	const stream = new Response(bytes).body
	if (stream === null) throw new Error('decompress: the compressed body carried no stream')
	const buffer = await new Response(
		stream.pipeThrough(new DecompressionStream(encoding)),
	).arrayBuffer()
	return new TextDecoder().decode(buffer)
}

/**
 * Builds a body of `length` highly compressible bytes.
 *
 * @param length - The body's character length
 * @returns A single repeated character, so every codec clears its threshold
 *
 * @example
 * ```ts
 * const body = compressibleBody(2048)
 * ```
 */
export function compressibleBody(length: number): string {
	return 'a'.repeat(length)
}

/** Records every `write` and `clear` a {@link SessionTransportInterface} was driven with. */
export interface RecordingTransportInterface extends SessionTransportInterface {
	readonly written: ReadonlyArray<{ readonly response: Response; readonly id: string }>
	readonly cleared: readonly Response[]
}

/**
 * Builds a {@link RecordingTransportInterface} — a real header-backed session
 * transport that records each `write` and `clear` instead of standing in for one.
 *
 * @returns A {@link RecordingTransportInterface} carrying its own `x-test-session` header
 *
 * @example
 * ```ts
 * const transport = createTestTransport()
 * const session = createSession({ transport })
 * transport.written.length // 1 after a mint
 * ```
 */
export function createTestTransport(): RecordingTransportInterface {
	const written: Array<{ response: Response; id: string }> = []
	const cleared: Response[] = []
	const header = 'x-test-session'
	return {
		written,
		cleared,
		read(request) {
			return request.headers.get(header) ?? undefined
		},
		write(response, id) {
			written.push({ response, id })
			response.headers.set(header, id)
		},
		clear(response) {
			cleared.push(response)
			response.headers.delete(header)
		},
	}
}

/** Pairs a real in-memory database table with the {@link SessionStoreInterface} built over it. */
export interface SessionStoreFixtureInterface {
	readonly table: TableInterface<SessionRow>
	readonly store: SessionStoreInterface<SessionInterface>
}

/**
 * Builds a durable session store over a real in-memory database table — the
 * scenario builder every `DatabaseSessionStore` proof drives, so a case states
 * its limits and reads the table directly rather than re-deriving the wiring.
 *
 * @param options - The store's idle and absolute-lifetime limits
 * @returns The table and the store built over it
 *
 * @example
 * ```ts
 * const { table, store } = buildStore({ ttl: 1_000 })
 * await store.set(buildSession('a'), 0)
 * ```
 */
export function buildStore(options?: SessionLimits): SessionStoreFixtureInterface {
	const database = createDatabase({
		driver: createInMemoryDriver(),
		tables: { sessions: sessionColumns },
	})
	const table = database.table('sessions')
	return { table, store: createDatabaseSessionStore(table, isSession, options) }
}

/** Holds the callback state of one middleware fixture. */
export class MiddlewareValue<T> {
	#value: T

	constructor(value: T) {
		this.#value = value
	}

	get value(): T {
		return this.#value
	}

	set value(value: T) {
		this.#value = value
	}
}

/** Restores a session and records use of the injected restore step. */
export function restoreMarkedSession(value: unknown): Session | undefined {
	const session = createRestoredSession(value)
	session?.set('rebuilt', 'injected')
	return session
}

/** Checks the authorization entry in addition to the session contract. */
export function isAuthorizedSession(value: unknown): value is Session {
	return isSession(value) && value.state.get('authorized') === true
}

/** Builds a context whose cached body rejects with the configured size error. */
export function createOversizedContext(request: Request): MiddlewareContext<Record<string, never>> {
	const cached = new MiddlewareValue<Promise<unknown> | undefined>(undefined)
	return {
		url: new URL(request.url),
		method: request.method,
		state: {},
		connection: { encrypted: false },
		body() {
			cached.value ??= Promise.reject(new ContentTooLargeError(1024))
			return cached.value
		},
		abort() {},
	}
}

/**
 * Builds a terminal handler for {@link runChain} that writes `mark` into the request's session
 * under the `mark` key, the write that makes `createSession` persist a session.
 *
 * @param mark - The value written; defaults to `lamp`
 * @returns A terminal `(request, context) => Promise<Response>` for `compose`
 *
 * @example
 * ```ts
 * await runChain([session], createWritingTerminal(), request, context)
 * ```
 */
export function createWritingTerminal<TState extends SessionState>(
	mark = 'lamp',
): (request: Request, context: MiddlewareContext<TState>) => Promise<Response> {
	return async (_request, context) => {
		context.state.session?.set('mark', mark)
		return new Response(ECHO_MARKER)
	}
}

/** Describes one handler step against a held session and how many stores `createSession` makes after it. */
export interface SessionWriteCase {
	readonly title: string
	readonly write: (session: SessionInterface) => void
	readonly stored: number
}

/** Lists the handler steps against a session held with `mark` = `lamp`: which count as a write and which do not. */
export const SESSION_WRITE_CASES: readonly SessionWriteCase[] = Object.freeze([
	{
		title: 'delete of a held key',
		write: (session: SessionInterface): void => {
			session.delete('mark')
		},
		stored: 1,
	},
	{ title: 'clear', write: (session: SessionInterface): void => session.clear(), stored: 1 },
	{
		title: 'set of another value',
		write: (session: SessionInterface): void => session.set('mark', 'wick'),
		stored: 1,
	},
	{
		title: 'delete of an absent key',
		write: (session: SessionInterface): void => {
			session.delete('absent')
		},
		stored: 0,
	},
	{
		title: 'set of the held value',
		write: (session: SessionInterface): void => session.set('mark', 'lamp'),
		stored: 0,
	},
])

/**
 * Builds a plain record carrying every member `SessionControlInterface` declares, each at its
 * declared type, for a guard proof to vary one member at a time.
 *
 * @returns A record with `destroyed`, `successor`, `fresh`, `regenerate`, and `destroy`
 *
 * @example
 * ```ts
 * isSessionControl(buildControlRecord()) // true
 * ```
 */
export function buildControlRecord(): Readonly<Record<string, unknown>> {
	return {
		destroyed: false,
		successor: undefined,
		fresh: false,
		regenerate: () => undefined,
		destroy: () => undefined,
	}
}

/** Describes what one safe request through a CSRF chain hands a page. */
export interface IssuedTokenInterface {
	/** The token `state.csrf` held, or `''` when the chain stashed none. */
	readonly token: string
	/** The `Cookie` header the response's `Set-Cookie` fields send back, `''` when it set none. */
	readonly cookie: string
	/** The request's state after the chain ran. */
	readonly state: CSRFState & SessionState
	/** The chain's response. */
	readonly response: Response
}

/**
 * Sends one safe `GET /` through a chain that ends in `createCSRF`, the way a page load reaches
 * it, and reads the token and the cookies the response sets.
 *
 * @param middleware - The ordered chain, outermost first
 * @param headers - The request headers, such as a session credential or a `Cookie` header
 * @returns The token, the cookies to send back, the state, and the response
 *
 * @example
 * ```ts
 * const { token, cookie } = await issueToken([createCSRF({ signer: TEST_SIGNER })])
 * ```
 */
export async function issueToken(
	middleware: ReadonlyArray<MiddlewareHandler<CSRFState & SessionState>>,
	headers: Readonly<Record<string, string>> = {},
): Promise<IssuedTokenInterface> {
	const request = buildTestRequest('/', { headers })
	const state: CSRFState & SessionState = {}
	const response = await runChain(
		middleware,
		createEchoTerminal(),
		request,
		createTestContext(request, state),
	)
	const cookie = response.headers
		.getSetCookie()
		.map((field) => field.split(';')[0] ?? '')
		.join('; ')
	return { token: state.csrf ?? '', cookie, state, response }
}

/**
 * Sends one request through a chain and reads its status, taking a thrown `HTTPError`'s status
 * as the answer a boundary would render.
 *
 * @param middleware - The ordered chain, outermost first
 * @param init - The request's method, headers, and body
 * @returns The response status, or the thrown `HTTPError`'s status
 * @throws Thrown when the chain throws anything but an `HTTPError`
 *
 * @example
 * ```ts
 * await readChainStatus([csrf], { method: 'POST' }) // 403
 * ```
 */
export async function readChainStatus(
	middleware: ReadonlyArray<MiddlewareHandler<CSRFState & SessionState>>,
	init: RequestInit,
): Promise<number> {
	const request = buildTestRequest('/', init)
	try {
		const response = await runChain(
			middleware,
			createEchoTerminal(),
			request,
			createTestContext(request, {}),
		)
		return response.status
	} catch (error) {
		if (isHTTPError(error)) return error.status
		throw error
	}
}

/** Records every message a signer signs and verifies, in call order, over a real signer. */
export interface RecordingSignerInterface extends SignerInterface {
	readonly signed: readonly string[]
	readonly verified: readonly string[]
}

/**
 * Wraps a real signer so a proof can count the HMAC calls a battery makes and read the messages
 * it signs.
 *
 * @param signer - The real signer every call reaches
 * @returns A signer that answers as `signer` does and records each call
 *
 * @example
 * ```ts
 * const recording = createRecordingSigner(TEST_SIGNER)
 * await recording.sign('lamp')
 * recording.signed // ['lamp']
 * ```
 */
export function createRecordingSigner(signer: SignerInterface): RecordingSignerInterface {
	const signs = createRecorder<readonly [string]>()
	const verifies = createRecorder<readonly [string]>()
	return {
		get signed() {
			return signs.calls.map(([message]) => message)
		},
		get verified() {
			return verifies.calls.map(([message]) => message)
		},
		sign(message) {
			signs.handler(message)
			return signer.sign(message)
		},
		verify(message, signature) {
			verifies.handler(message)
			return signer.verify(message, signature)
		},
	}
}

/**
 * Bounds the growth ratio t(4n)/t(n) of a `InMemorySessionStore` insert at capacity, where an
 * insert evicts one entry. Read on 2026-11-16 at n = 2,000, 30 solo readings per arm: the base
 * store that scans every entry at capacity (`c00f055`, load average 1.6 to 2.4) read 3.52 to
 * 4.16 beside identical sides (n against n) at 0.95 to 1.09; the store that evicts through one
 * long-lived iterator (load average near 4) read 1.08 to 1.36 beside identical sides at 0.88 to
 * 1.25. With one live read of a held id before each insert (12 solo readings, load average 1.1
 * to 2.2), `132ae21` read 2.50 to 3.54 and the tick ledger read 1.14 to 1.91. 2 sits above the
 * constant arms' maximum and below the scanning and iterator arms' minimum.
 */
export const SESSION_GROWTH_BOUND = 2

/** Holds the store size n at which the eviction cost row reads t(n), and 4n for t(4n). */
export const SESSION_GROWTH_SIZE = 2_000

/**
 * Builds a `InMemorySessionStore` of capacity `size` that holds `size` sessions, so its next insert
 * of an unseen id evicts.
 *
 * @param size - The capacity and the number of sessions held
 * @returns The full store
 *
 * @example
 * ```ts
 * const store = await fillSessionStore(4)
 * await store.get('full-0', 0) // the oldest session, still held
 * ```
 */
export async function fillSessionStore(size: number): Promise<InMemorySessionStore<Session>> {
	const store = new InMemorySessionStore<Session>({ capacity: size })
	await Promise.all(
		Array.from({ length: size }, (_, index) => store.set(new Session(`full-${index}`), 0)),
	)
	return store
}

/**
 * Times inserting every session of `sessions` into `store`, in milliseconds. Each insert runs to
 * completion before `set` returns, so the time covers the store's whole work.
 *
 * @param store - The store
 * @param sessions - The sessions to insert, each under an id the store does not hold
 * @param held - The id of a held session to read live before each insert, or `undefined` for no read
 * @returns The duration of the inserts
 *
 * @example
 * ```ts
 * const ms = timeSessionInserts(await fillSessionStore(4), [new Session('lamp')], 'full-0')
 * ```
 */
export function timeSessionInserts(
	store: SessionStoreInterface<Session>,
	sessions: readonly Session[],
	held?: string,
): number {
	const start = performance.now()
	const settled = sessions.flatMap((session) => [
		...(held === undefined ? [] : [store.get(held, 0)]),
		store.set(session, 0),
	])
	const elapsed = performance.now() - start
	void Promise.all(settled)
	return elapsed
}

/** Holds the limits every limiter growth consume carries: a window that outlasts the run. */
export const LIMITER_LIMITS = { max: 1, window: 1_000_000_000 }

/**
 * Bounds the growth ratio t(4n)/t(n) of a `InMemoryLimiterStore` consume at capacity. Read on
 * 2026-11-17 at n = 2,000 on `132ae21`, load average 1.7 to 2.2, 12 solo readings with one held
 * key consumed before each insert: 1.04 to 1.70 beside identical sides (n against n) at 0.80 to
 * 1.40. 3 sits above that maximum and below the near-4 reading of a linear eviction.
 */
export const LIMITER_GROWTH_BOUND = 3

/** Holds the store size n at which the limiter eviction row reads t(n), and 4n for t(4n). */
export const LIMITER_GROWTH_SIZE = 2_000

/**
 * Builds a `InMemoryLimiterStore` of capacity `size` that holds `size` keys, so its next consume of
 * an unseen key evicts.
 *
 * @param size - The capacity and the number of keys held
 * @returns The full store
 *
 * @example
 * ```ts
 * const store = await fillLimiterStore(4)
 * await store.consume('full-0', 0, LIMITER_LIMITS) // the oldest key, still held
 * ```
 */
export async function fillLimiterStore(size: number): Promise<InMemoryLimiterStore> {
	const store = new InMemoryLimiterStore({ capacity: size })
	await Promise.all(
		Array.from({ length: size }, (_, index) => store.consume(`full-${index}`, 0, LIMITER_LIMITS)),
	)
	return store
}

/**
 * Times consuming every key of `keys` against `store`, in milliseconds. Each consume runs to
 * completion before it returns, so the time covers the store's whole work.
 *
 * @param store - The store
 * @param keys - The keys to consume, each a key the store does not hold
 * @param held - The held key to consume before each insert, or `undefined` for no refresh
 * @returns The duration of the consumes
 *
 * @example
 * ```ts
 * const ms = timeLimiterInserts(await fillLimiterStore(4), ['lamp'], 'full-0')
 * ```
 */
export function timeLimiterInserts(
	store: LimiterStoreInterface,
	keys: readonly string[],
	held?: string,
): number {
	const start = performance.now()
	const settled = keys.flatMap((key) => [
		...(held === undefined ? [] : [store.consume(held, 0, LIMITER_LIMITS)]),
		store.consume(key, 0, LIMITER_LIMITS),
	])
	const elapsed = performance.now() - start
	void Promise.all(settled)
	return elapsed
}

/** Holds the rounds one growth batch runs. */
export const GROWTH_BATCH_ROUNDS = 5

/** Lists the growth batches a measure can run, in order. */
export const GROWTH_BATCHES: readonly number[] = [0, 1, 2]

/** Reads the least large time over the least small time across every logged round. */
function readGrowthRatio(
	log: ReadonlyArray<{ readonly small: number; readonly large: number }>,
): number {
	return Math.min(...log.map((times) => times.large)) / Math.min(...log.map((times) => times.small))
}

/**
 * Measures how an insert at capacity grows from a store of `small` entries to one of `large`:
 * the batch time at `large` over the batch time at `small`, each the least over every round run,
 * with the batch sized so it takes 20 ms or more at `small`.
 *
 * @remarks
 * The rounds run in batches of 5, 3 batches at most, and the measure stops at the first batch
 * after which the ratio over every round so far is below `bound`. A scanning store reads above
 * `bound` in every round, so more rounds never lower its least time under the bound; a
 * constant-time store converges toward 1 as the rounds accumulate. The rounds interleave, the
 * small store first in the even rounds and the large store first in the odd ones, so a burst of
 * contention on the host reaches both sizes. Every round inserts ids no earlier round used, so
 * each insert evicts.
 *
 * @param small - The size of the reference store
 * @param large - The size of the measured store
 * @param bound - The ratio below which the measure stops adding batches
 * @param fill - Builds a full store of the asked size
 * @param time - Times inserting the ids into a store, in milliseconds
 * @returns t(large)/t(small) over the rounds run: near 1 for a constant-time eviction, and near
 * `large / small` for one that scans the store
 *
 * @example
 * ```ts
 * await measureStoreGrowth(64, 256, SESSION_GROWTH_BOUND, fillSessionStore, (store, ids) =>
 * 	timeSessionInserts(store, ids.map((id) => new Session(id))),
 * ) // near 1
 * ```
 */
export async function measureStoreGrowth<T>(
	small: number,
	large: number,
	bound: number,
	fill: (size: number) => Promise<T>,
	time: (store: T, ids: readonly string[]) => number,
): Promise<number> {
	const stores = { small: await fill(small), large: await fill(large) }
	const probe = Array.from({ length: 64 }, (_, index) => `probe-${index}`)
	const warm = time(stores.small, probe)
	const repeat = Math.max(64, Math.ceil((20 * probe.length) / Math.max(warm, 0.001)))
	const log: Array<{ readonly small: number; readonly large: number }> = []
	for (const batch of GROWTH_BATCHES) {
		for (let step = 0; step < GROWTH_BATCH_ROUNDS; step++) {
			const round = batch * GROWTH_BATCH_ROUNDS + step
			const ids = {
				small: Array.from({ length: repeat }, (_slot, index) => `s${round}-${index}`),
				large: Array.from({ length: repeat }, (_slot, index) => `l${round}-${index}`),
			}
			log.push(
				round % 2 === 0
					? {
							small: time(stores.small, ids.small),
							large: time(stores.large, ids.large),
						}
					: {
							large: time(stores.large, ids.large),
							small: time(stores.small, ids.small),
						},
			)
		}
		if (readGrowthRatio(log) < bound) return readGrowthRatio(log)
	}
	return readGrowthRatio(log)
}

/**
 * Measures how a `InMemorySessionStore` insert at capacity grows from `small` sessions to `large`.
 *
 * @param small - The size of the reference store
 * @param large - The size of the measured store
 * @param refresh - If `true`, one live read of a held id precedes every insert; if `false`, none does
 * @returns t(large)/t(small): near 1 for a constant-time eviction
 *
 * @example
 * ```ts
 * await measureSessionGrowth(SESSION_GROWTH_SIZE, 4 * SESSION_GROWTH_SIZE, true) // near 1
 * ```
 */
export function measureSessionGrowth(
	small: number,
	large: number,
	refresh = false,
): Promise<number> {
	return measureStoreGrowth(small, large, SESSION_GROWTH_BOUND, fillSessionStore, (store, ids) =>
		timeSessionInserts(
			store,
			ids.map((id) => new Session(id)),
			refresh ? 'full-0' : undefined,
		),
	)
}

/**
 * Measures how a `InMemoryLimiterStore` consume at capacity grows from `small` keys to `large`.
 *
 * @param small - The size of the reference store
 * @param large - The size of the measured store
 * @returns t(large)/t(small): near 1 for a constant-time eviction
 *
 * @example
 * ```ts
 * await measureLimiterGrowth(LIMITER_GROWTH_SIZE, 4 * LIMITER_GROWTH_SIZE) // near 1
 * ```
 */
export function measureLimiterGrowth(small: number, large: number): Promise<number> {
	return measureStoreGrowth(small, large, LIMITER_GROWTH_BOUND, fillLimiterStore, (store, ids) =>
		timeLimiterInserts(store, ids, 'full-0'),
	)
}

/** Records persistence calls while delegating to the real session store. */
export function createCountedStore(
	memory: SessionStoreInterface<SessionInterface>,
	count: MiddlewareValue<number>,
): SessionStoreInterface<SessionInterface> {
	return {
		get: (id, now) => memory.get(id, now),
		set: (value, now) => {
			count.value += 1
			return memory.set(value, now)
		},
		delete: (id) => memory.delete(id),
	}
}

/** Names every lifecycle state of `SessionControl`. */
export type SessionControlState = 'active' | 'rotated' | 'destroyed'

/** Names every event of `SessionControl`. */
export type SessionControlEvent = 'regenerate' | 'destroy'

/** Lists all `SessionControl` lifecycle states. */
export const SESSION_CONTROL_STATES: readonly SessionControlState[] = Object.freeze([
	'active',
	'rotated',
	'destroyed',
])

/** Lists all `SessionControl` lifecycle events. */
export const SESSION_CONTROL_EVENTS: readonly SessionControlEvent[] = Object.freeze([
	'regenerate',
	'destroy',
])

/** Enumerates every `(from, event)` subject in the `SessionControl` matrix. */
export const SESSION_CONTROL_SUBJECTS: readonly MatrixSubject[] = buildMatrixSubjects({
	from: SESSION_CONTROL_STATES,
	event: SESSION_CONTROL_EVENTS,
})

/** Reads the explicit lifecycle state of a `SessionControl` handle. */
export function resolveSessionControlState(control: SessionControlInterface): SessionControlState {
	if (control.destroyed) return 'destroyed'
	return control.successor === undefined ? 'active' : 'rotated'
}

/** Builds live `StateScenario` proofs for every `SessionControl` transition row. */
export function buildSessionControlScenarios(): ReadonlyArray<
	StateScenario<SessionControlState, SessionControlEvent, SessionControl>
> {
	const transitions: ReadonlyArray<
		readonly [string, SessionControlState, SessionControlEvent, SessionControlState]
	> = [
		['sessionControl-1', 'active', 'regenerate', 'rotated'],
		['sessionControl-2', 'active', 'destroy', 'destroyed'],
		['sessionControl-3', 'rotated', 'regenerate', 'rotated'],
		['sessionControl-4', 'rotated', 'destroy', 'destroyed'],
		['sessionControl-5', 'destroyed', 'regenerate', 'destroyed'],
		['sessionControl-6', 'destroyed', 'destroy', 'destroyed'],
	]
	const scenarios: Array<StateScenario<SessionControlState, SessionControlEvent, SessionControl>> =
		[]
	for (const [name, from, event, to] of transitions) {
		scenarios.push({
			transition: { name, from, event, to },
			arrange(control, state) {
				if (state === 'rotated') control.regenerate()
				if (state === 'destroyed') control.destroy()
			},
			act(control, applied) {
				if (applied === 'regenerate') control.regenerate()
				else control.destroy()
			},
			assert(control, expected) {
				const actual = resolveSessionControlState(control)
				if (actual !== expected) throw new Error(`expected state ${expected}, got ${actual}`)
				if (expected === 'rotated' && (control.successor === undefined || control.destroyed))
					throw new Error('rotated control must hold successor and remain active')
				if (expected === 'destroyed' && (control.successor !== undefined || !control.destroyed))
					throw new Error('destroyed control must clear successor and mark destroyed')
			},
		})
	}
	return scenarios
}

/** Enumerates all 18 `(originMode, originMatch, preflight)` subjects for `createCORS`. */
export const CORS_SUBJECTS: readonly MatrixSubject[] = buildMatrixSubjects({
	originMode: ['wildcard', 'fixed', 'list'],
	originMatch: ['matched', 'unmatched', 'missing'],
	preflight: [false, true],
})

/** Evaluates `createCORS` across every origin mode, origin match, and preflight combination. */
export async function buildCORSCases(): Promise<readonly MatrixCase[]> {
	const originByMode: Readonly<Record<string, string | readonly string[]>> = {
		wildcard: '*',
		fixed: 'https://app.example',
		list: ['https://app.example'],
	}
	const requestOriginByMatch: Readonly<Record<string, string>> = {
		matched: 'https://app.example',
		unmatched: 'https://other.example',
	}
	const cases: MatrixCase[] = []
	for (const subject of CORS_SUBJECTS) {
		const originMode = String(subject.originMode)
		const originMatch = String(subject.originMatch)
		const preflight = subject.preflight === true
		const origin = originByMode[originMode] ?? ['https://app.example']
		const requestedOrigin = requestOriginByMatch[originMatch]
		const headers: Record<string, string> = {
			...(requestedOrigin === undefined ? {} : { origin: requestedOrigin }),
			...(preflight ? { 'access-control-request-method': 'POST' } : {}),
		}
		const request = buildTestRequest('/cors', {
			method: preflight ? 'OPTIONS' : 'GET',
			headers,
		})
		const response = await createCORS<Record<string, never>>({ origin })(
			request,
			createTestContext(request, {}),
			async () => new Response('ok'),
		)
		const allowHeader = response.headers.get('access-control-allow-origin')
		const allowByHeader: Readonly<Record<string, string>> = {
			'*': 'wildcard',
			'https://app.example': originMode === 'fixed' ? 'fixed' : 'echoed',
		}
		const allowOrigin = allowHeader === null ? 'absent' : (allowByHeader[allowHeader] ?? 'absent')
		const allowMethods =
			response.headers.get('access-control-allow-methods') === null ? 'absent' : 'present'
		const vary =
			response.headers.get('vary')?.toLowerCase().includes('origin') === true ? 'origin' : 'absent'
		cases.push({
			label: `${originMode}:${originMatch}:${String(preflight)}`,
			subject,
			observed: {
				status: response.status,
				allowOrigin,
				allowMethods,
				vary,
			},
		})
	}
	return cases
}

/** Enumerates all 18 `(safeMethod, binding, token)` subjects for `createCSRF`. */
export const CSRF_SUBJECTS: readonly MatrixSubject[] = buildMatrixSubjects({
	safeMethod: [false, true],
	binding: ['session', 'nonce', 'empty'],
	token: ['valid', 'invalid', 'absent'],
})

/** Evaluates `createCSRF` across every method safety, binding source, and submitted token combination. */
export async function buildCSRFCases(): Promise<readonly MatrixCase[]> {
	const nonce = 'A'.repeat(43)
	const boundByTarget: Readonly<Record<string, string>> = {
		session: 'session-matrix-id',
		nonce,
	}
	const cases: MatrixCase[] = []
	for (const subject of CSRF_SUBJECTS) {
		const safeMethod = subject.safeMethod === true
		const binding = String(subject.binding)
		const token = String(subject.token)
		const headers: Record<string, string> = {}
		const state: SessionState & CSRFState =
			binding === 'session' ? { session: new Session('session-matrix-id') } : {}
		if (binding === 'nonce') headers.cookie = `csrf=${nonce}`
		const boundTarget = boundByTarget[binding] ?? 'other-binding'
		if (token === 'valid') headers['x-csrf-token'] = await signCSRFToken(TEST_SIGNER, boundTarget)
		if (token === 'invalid') headers['x-csrf-token'] = 'tampered.token'
		const request = buildTestRequest('/csrf', {
			method: safeMethod ? 'GET' : 'POST',
			headers,
		})
		const result = await Promise.resolve(
			createCSRF<SessionState & CSRFState>({ signer: TEST_SIGNER })(
				request,
				createTestContext(request, state),
				async () => new Response('ok'),
			),
		).then(
			(response) => ({ rejected: false, response }),
			(thrown: unknown) => {
				if (isHTTPError(thrown) && thrown.status === 403)
					return { rejected: true, response: undefined }
				throw thrown
			},
		)
		const emitted =
			result.response?.headers.getSetCookie().some((cookie) => cookie.startsWith('csrf=')) ?? false
		cases.push({
			label: `${String(safeMethod)}:${binding}:${token}`,
			subject,
			observed: {
				decision: result.rejected ? 'forbidden' : 'admitted',
				cookie: emitted ? 'issued' : 'kept',
			},
		})
	}
	return cases
}
