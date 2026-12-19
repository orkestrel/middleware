import { ContractError } from '@orkestrel/contract'
import type { CapstoneState, ExchangeFixtureInterface, ExchangeState } from '../../setupServer.js'
import { MiddlewareValue, createOversizedContext, createCountedStore } from '../../setup.js'
import type {
	BearerOptions,
	BearerState,
	BodyState,
	ClientState,
	CSRFState,
	MultipartState,
	SessionInterface,
	SessionState,
} from '@src/server'
import { join } from 'node:path'
import { symlink } from 'node:fs/promises'
import http from 'node:http'
import { brotliCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecorder, waitForCondition, waitForDelay } from '@orkestrel/test'
import { isTimeoutError } from '@orkestrel/timeout'
import { createLoopback, createScratch } from '@orkestrel/test/server'
import {
	CSRF_LABEL,
	createAssets,
	createBearer,
	createBody,
	createBoundary,
	createCompression,
	createCookieTransport,
	createCORS,
	createCSRF,
	createDeadline,
	createETag,
	createForwarded,
	createHeaderTransport,
	createLimiter,
	createInMemorySessionStore,
	createMultipart,
	createNodeCompression,
	createSecurity,
	createSession,
	createStatic,
	createTelemetry,
	createUploadedFile,
	except,
	isMultipartBody,
	InMemoryLimiterStore,
	moveUploadedFile,
	only,
	verifyCSRFToken,
} from '@src/server'
import {
	compose,
	ContentTooLargeError,
	createSigner,
	HTTPError,
	signToken,
	verifyToken,
} from '@orkestrel/server'
import { createDispatcher } from '@orkestrel/router'
import { buildRequest as buildRouterRequest, sendResponse } from '@orkestrel/router/server'
import {
	buildDirectoryIndexFixture,
	buildMultipartRequest,
	buildStaticFixture,
	buildSymlinkFixture,
	createAssetSource,
	holdsValue,
	PNG_MAGIC,
	startExchange,
} from '../../setupServer.js'
import {
	buildTestRequest,
	compressibleBody,
	createEchoTerminal,
	createManualClock,
	createRecordingNext,
	createRecordingTerminal,
	buildSession,
	createTestContext,
	createTestTransport,
	createRecordingSigner,
	createWritingTerminal,
	decompress,
	ECHO_MARKER,
	issueToken,
	readChainStatus,
	runChain,
	SESSION_WRITE_CASES,
	TEST_SIGNER,
} from '../../setup.js'

// ── createAssets ─────────────────────────────────────────────────────────────

describe('createAssets', () => {
	it('serves and owns an identity root asset with media and validator headers', async () => {
		const bytes = new TextEncoder().encode('<!doctype html><title>Embedded</title>')
		const source = createAssetSource(new Map([['index.html', { body: bytes }]]))
		const handler = createAssets({ source: source.source })
		const request = buildTestRequest('/')
		const response = await handler(
			request,
			createTestContext(request, {}),
			async () => new Response('miss'),
		)
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
		expect(response.headers.get('content-encoding')).toBeNull()
		expect(response.headers.get('vary')).toBe('accept-encoding')
		expect(response.headers.get('etag')).not.toBeNull()
		expect(response.headers.get('content-length')).toBe(String(bytes.byteLength))
		expect(await response.text()).toBe('<!doctype html><title>Embedded</title>')

		bytes.fill(0)
		const repeated = await handler(
			request,
			createTestContext(request, {}),
			async () => new Response('miss'),
		)
		expect(await repeated.text()).toBe('<!doctype html><title>Embedded</title>')
		expect(source.paths).toEqual(['index.html'])

		const rangeRequest = buildTestRequest('/', { headers: { range: 'bytes=0-3' } })
		const ranged = await handler(
			rangeRequest,
			createTestContext(rangeRequest, {}),
			async () => new Response('miss'),
		)
		expect(ranged.status).toBe(200)
		expect(await ranged.text()).toBe('<!doctype html><title>Embedded</title>')

		const missingRequest = buildTestRequest('/missing.js')
		const missing = await handler(
			missingRequest,
			createTestContext(missingRequest, {}),
			async () => new Response('miss'),
		)
		expect(await missing.text()).toBe('miss')
		expect(source.paths).toEqual(['index.html', 'missing.js'])
	})

	it('negotiates one Brotli asset against identity without changing its ETag', async () => {
		const plain = new TextEncoder().encode('globalThis.embedded = true')
		const compressed = Uint8Array.from(brotliCompressSync(plain))
		const source = createAssetSource(
			new Map([['operator.js', { body: compressed, encoding: 'br' }]]),
		)
		const handler = createAssets({ source: source.source })
		const identityRequest = buildTestRequest('/operator.js', {
			headers: { 'accept-encoding': 'identity' },
		})
		const identity = await handler(
			identityRequest,
			createTestContext(identityRequest, {}),
			async () => new Response('miss'),
		)
		expect(identity.headers.get('content-encoding')).toBeNull()
		expect(await identity.text()).toBe('globalThis.embedded = true')

		const brotliRequest = buildTestRequest('/operator.js', {
			headers: { 'accept-encoding': 'gzip;q=1, br;q=0.8' },
		})
		const brotli = await handler(
			brotliRequest,
			createTestContext(brotliRequest, {}),
			async () => new Response('miss'),
		)
		expect(brotli.headers.get('content-encoding')).toBe('br')
		expect(brotli.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
		expect(brotli.headers.get('etag')).toBe(identity.headers.get('etag'))
		expect(new Uint8Array(await brotli.arrayBuffer())).toEqual(compressed)

		const refusedRequest = buildTestRequest('/operator.js', {
			headers: { 'accept-encoding': 'br;q=0, *;q=1' },
		})
		const refused = await handler(
			refusedRequest,
			createTestContext(refusedRequest, {}),
			async () => new Response('miss'),
		)
		expect(refused.headers.get('content-encoding')).toBeNull()
		expect(await refused.text()).toBe('globalThis.embedded = true')
		expect(source.paths).toEqual(['operator.js'])
	})

	it('uses the selected representation for HEAD and returns shared validators on 304', async () => {
		const plain = new TextEncoder().encode('const embedded = true')
		const compressed = Uint8Array.from(brotliCompressSync(plain))
		const source = createAssetSource(
			new Map([['operator.js', { body: compressed, encoding: 'br' }]]),
		)
		const handler = createAssets({ source: source.source })
		const firstRequest = buildTestRequest('/operator.js')
		const first = await handler(
			firstRequest,
			createTestContext(firstRequest, {}),
			async () => new Response('miss'),
		)
		const etag = first.headers.get('etag')
		if (etag === null) throw new Error('expected an asset ETag')

		const headRequest = buildTestRequest('/operator.js', {
			method: 'HEAD',
			headers: { 'accept-encoding': 'br' },
		})
		const head = await handler(
			headRequest,
			createTestContext(headRequest, {}),
			async () => new Response('miss'),
		)
		expect(head.status).toBe(200)
		expect(head.headers.get('content-encoding')).toBe('br')
		expect(head.headers.get('content-length')).toBe(String(compressed.byteLength))
		expect(await head.text()).toBe('')

		const cachedRequest = buildTestRequest('/operator.js', {
			headers: { 'accept-encoding': 'br', 'if-none-match': etag },
		})
		const cached = await handler(
			cachedRequest,
			createTestContext(cachedRequest, {}),
			async () => new Response('miss'),
		)
		expect(cached.status).toBe(304)
		expect(cached.headers.get('content-encoding')).toBe('br')
		expect(cached.headers.get('etag')).toBe(etag)
		expect(cached.headers.get('content-length')).toBeNull()
	})

	it('retains a successful read for the factory lifetime while an unknown key is read again', async () => {
		const source = createAssetSource(
			new Map([['app.js', { body: new TextEncoder().encode('bounded') }]]),
		)
		const handler = createAssets({ source: source.source })
		const first = await handler(
			buildTestRequest('/app.js'),
			createTestContext(buildTestRequest('/app.js'), {}),
			async () => new Response('miss'),
		)
		expect(await first.text()).toBe('bounded')
		const second = await handler(
			buildTestRequest('/app.js'),
			createTestContext(buildTestRequest('/app.js'), {}),
			async () => new Response('miss'),
		)
		expect(await second.text()).toBe('bounded')
		// The retained entry answers the repeat, so a key `read` has answered
		// once is never read again — the reason `read` owes a BOUNDED key set.
		expect(source.paths).toEqual(['app.js'])

		const miss = await handler(
			buildTestRequest('/absent.js'),
			createTestContext(buildTestRequest('/absent.js'), {}),
			async () => new Response('miss'),
		)
		expect(await miss.text()).toBe('miss')
		const missAgain = await handler(
			buildTestRequest('/absent.js'),
			createTestContext(buildTestRequest('/absent.js'), {}),
			async () => new Response('miss'),
		)
		expect(await missAgain.text()).toBe('miss')
		expect(source.paths).toEqual(['app.js', 'absent.js', 'absent.js'])
	})

	it('decodes valid keys and refuses malformed, climbing, empty, backslash, and dotfile keys', async () => {
		const asset = { body: new TextEncoder().encode('asset') }
		const source = createAssetSource(new Map([['nested/app shell.js', asset]]), asset)
		const handler = createAssets({ source: source.source })
		const validRequest = buildTestRequest('/nested/app%20shell.js')
		const valid = await handler(
			validRequest,
			createTestContext(validRequest, {}),
			async () => new Response('miss'),
		)
		expect(await valid.text()).toBe('asset')
		expect(source.paths).toEqual(['nested/app shell.js'])

		for (const path of [
			'/%zz',
			'/safe%2F..%2Fsecret.js',
			'/safe%2F.%2Fsecret.js',
			'/safe%5Csecret.js',
			'/nested//secret.js',
			'/.secret',
			'/nested/.secret/file.js',
		]) {
			const request = buildTestRequest(path)
			const response = await handler(
				request,
				createTestContext(request, {}),
				async () => new Response('miss'),
			)
			expect(await response.text()).toBe('miss')
		}
		expect(source.paths).toEqual(['nested/app shell.js'])

		const postRequest = buildTestRequest('/operator.js', { method: 'POST' })
		const post = await handler(
			postRequest,
			createTestContext(postRequest, {}),
			async () => new Response('miss'),
		)
		expect(await post.text()).toBe('miss')
		expect(source.paths).toEqual(['nested/app shell.js'])
	})
})

// ── createStatic ─────────────────────────────────────────────────────────────

describe('createStatic', () => {
	it('refuses an outside canonical path before trying the SPA fallback', async () => {
		const root = createScratch({ files: { 'index.html': 'spa shell' } })
		const outside = createScratch({ files: { 'index.html': 'outside secret' } })
		try {
			await symlink(outside.path, join(root.path, 'outside'), 'junction')
			const handler = createStatic({ root: root.path, fallback: true })
			const request = buildTestRequest('/outside', { headers: { accept: 'text/html' } })
			const response = await handler(
				request,
				createTestContext(request, {}),
				async () => new Response('miss', { status: 404 }),
			)
			expect(response.status).toBe(404)
			expect(await response.text()).toBe('miss')
		} finally {
			root.destroy()
			outside.destroy()
		}
	})

	it('serves a file when the method getter throws on its third read', async () => {
		const root = createScratch({ files: { 'index.html': 'static body' } })
		try {
			const handler = createStatic({ root: root.path })
			const request = buildTestRequest('/index.html')
			const context = createTestContext(request, {})
			const reads = new MiddlewareValue(0)
			Object.defineProperty(context, 'method', {
				get() {
					reads.value += 1
					if (reads.value === 3) throw new Error('third method read')
					return 'GET'
				},
			})
			const response = await handler(request, context, async () => new Response('miss'))
			expect(response.status).toBe(200)
			expect(await response.text()).toBe('static body')
		} finally {
			root.destroy()
		}
	})

	it('serves a file with the correct MIME and a cache header', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path, cache: 60 })
			const context = createTestContext(buildTestRequest('/index.html'), {})
			const response = await handler(
				buildTestRequest('/index.html'),
				context,
				async () => new Response('miss'),
			)
			expect(response.status).toBe(200)
			expect(response.headers.get('content-type')).toContain('text/html')
			expect(response.headers.get('cache-control')).toBe('max-age=60')
			expect(await response.text()).toContain('root index')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('serves a nested file', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const context = createTestContext(buildTestRequest('/nested/deep/page.html'), {})
			const response = await handler(
				buildTestRequest('/nested/deep/page.html'),
				context,
				async () => new Response('miss'),
			)
			expect(response.status).toBe(200)
			expect(await response.text()).toContain('nested page')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('carries headers with no body on HEAD requests', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const request = buildTestRequest('/index.html', { method: 'HEAD' })
			const context = createTestContext(request, {})
			Object.defineProperty(context, 'method', { value: 'HEAD' })
			const response = await handler(request, context, async () => new Response('miss'))
			expect(response.status).toBe(200)
			expect(response.headers.get('content-length')).toBeDefined()
			expect(await response.text()).toBe('')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('calls next() on a miss', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const context = createTestContext(buildTestRequest('/nope.html'), {})
			const called = new MiddlewareValue(false)
			const response = await handler(buildTestRequest('/nope.html'), context, async () => {
				called.value = true
				return new Response('miss', { status: 200 })
			})
			expect(called.value).toBe(true)
			expect(await response.text()).toBe('miss')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('dotfiles matrix — ignore falls through, deny 403s, allow serves', async () => {
		const fixture = buildStaticFixture()
		try {
			const ignoreHandler = createStatic({ root: fixture.scratch.path, dotfiles: 'ignore' })
			const nextCalled = new MiddlewareValue(false)
			const ignoreResponse = await ignoreHandler(
				buildTestRequest('/.env'),
				createTestContext(buildTestRequest('/.env'), {}),
				async () => {
					nextCalled.value = true
					return new Response('miss')
				},
			)
			expect(nextCalled.value).toBe(true)
			expect(await ignoreResponse.text()).toBe('miss')

			const denyHandler = createStatic({ root: fixture.scratch.path, dotfiles: 'deny' })
			await expect(
				denyHandler(
					buildTestRequest('/.env'),
					createTestContext(buildTestRequest('/.env'), {}),
					async () => new Response('miss'),
				),
			).rejects.toSatisfy((error: unknown) => error instanceof HTTPError && error.status === 403)

			const allowHandler = createStatic({ root: fixture.scratch.path, dotfiles: 'allow' })
			const allowResponse = await allowHandler(
				buildTestRequest('/.env'),
				createTestContext(buildTestRequest('/.env'), {}),
				async () => new Response('miss'),
			)
			expect(allowResponse.status).toBe(200)
			expect(await allowResponse.text()).toContain('SECRET')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('never escapes root on traversal requests, returning 404 or falling through with no leaked content', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			for (const path of [
				'/../../../etc/passwd',
				'/%2e%2e/%2e%2e/etc/passwd',
				'/..%2f..%2fetc%2fpasswd',
			]) {
				const nextCalled = new MiddlewareValue(false)
				const response = await handler(
					buildTestRequest(path),
					createTestContext(buildTestRequest(path), {}),
					async () => {
						nextCalled.value = true
						return new Response('fell through')
					},
				)
				expect(nextCalled.value).toBe(true)
				expect(await response.text()).not.toContain('root:')
			}
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('falls through with 404 on a reserved-device path while serving a console.js-like file', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const nextCalled = new MiddlewareValue(false)
			const reservedResponse = await handler(
				buildTestRequest('/NUL.json'),
				createTestContext(buildTestRequest('/NUL.json'), {}),
				async () => {
					nextCalled.value = true
					return new Response('miss')
				},
			)
			expect(nextCalled.value).toBe(true)
			expect(await reservedResponse.text()).toBe('miss')

			const okResponse = await handler(
				buildTestRequest('/nullable.css'),
				createTestContext(buildTestRequest('/nullable.css'), {}),
				async () => new Response('miss'),
			)
			expect(okResponse.status).toBe(200)
			expect(await okResponse.text()).toContain('color: red')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('falls through to next() for an ignored extensionless dotfile instead of serving the SPA shell', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({
				root: fixture.scratch.path,
				dotfiles: 'ignore',
				fallback: true,
			})
			const request = new Request('http://test.local/.env', { headers: { accept: 'text/html' } })
			const nextCalled = new MiddlewareValue(false)
			const response = await handler(request, createTestContext(request, {}), async () => {
				nextCalled.value = true
				return new Response('fell through', { status: 404 })
			})
			expect(nextCalled.value).toBe(true)
			expect(response.status).toBe(404)
			expect(await response.text()).not.toContain('root index')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('resolves index and SPA fallback paths including exclusions', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path, fallback: { exclude: '/api' } })
			const spaRequest = new Request('http://test.local/app/dashboard', {
				headers: { accept: 'text/html' },
			})
			const spaResponse = await handler(
				spaRequest,
				createTestContext(spaRequest, {}),
				async () => new Response('miss'),
			)
			expect(spaResponse.status).toBe(200)
			expect(await spaResponse.text()).toContain('root index')

			const apiRequest = new Request('http://test.local/api/missing', {
				headers: { accept: 'text/html' },
			})
			const nextCalled = new MiddlewareValue(false)
			const apiResponse = await handler(apiRequest, createTestContext(apiRequest, {}), async () => {
				nextCalled.value = true
				return new Response('api miss', { status: 404 })
			})
			expect(nextCalled.value).toBe(true)
			expect(apiResponse.status).toBe(404)

			// SEGMENT-boundary exclude: `/apifoo` is not under `/api`, so it still
			// falls back to the SPA shell rather than being wrongly excluded.
			const apifooRequest = new Request('http://test.local/apifoo', {
				headers: { accept: 'text/html' },
			})
			const apifooResponse = await handler(
				apifooRequest,
				createTestContext(apifooRequest, {}),
				async () => new Response('miss'),
			)
			expect(apifooResponse.status).toBe(200)
			expect(await apifooResponse.text()).toContain('root index')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it("answers GET, HEAD, and revalidation through the SPA shell handle's own fstat headers", async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({
				root: fixture.scratch.path,
				fallback: true,
				cache: 60,
				etag: true,
			})
			const primary = await handler(
				buildTestRequest('/index.html'),
				createTestContext(buildTestRequest('/index.html'), {}),
				async () => new Response('miss'),
			)
			expect(primary.status).toBe(200)
			const shellETag = primary.headers.get('etag')
			if (shellETag === null) throw new Error('expected an ETag on the primary shell response')
			const shellLength = primary.headers.get('content-length')
			await primary.text()

			const spaRequest = new Request('http://test.local/dashboard', {
				headers: { accept: 'text/html' },
			})
			const spa = await handler(
				spaRequest,
				createTestContext(spaRequest, {}),
				async () => new Response('miss'),
			)
			expect(spa.status).toBe(200)
			expect(spa.headers.get('etag')).toBe(shellETag)
			expect(spa.headers.get('cache-control')).toBe('max-age=60')
			expect(spa.headers.get('content-length')).toBe(shellLength)
			expect(spa.headers.get('accept-ranges')).toBe('bytes')
			expect(await spa.text()).toContain('root index')

			const headRequest = new Request('http://test.local/dashboard', {
				method: 'HEAD',
				headers: { accept: 'text/html' },
			})
			const head = await handler(
				headRequest,
				createTestContext(headRequest, {}),
				async () => new Response('miss', { status: 404 }),
			)
			expect(head.status).toBe(200)
			expect(head.headers.get('etag')).toBe(shellETag)
			expect(head.headers.get('cache-control')).toBe('max-age=60')
			expect(head.headers.get('content-length')).toBe(shellLength)
			expect(await head.text()).toBe('')

			const revalidateRequest = new Request('http://test.local/dashboard', {
				headers: { accept: 'text/html', 'if-none-match': shellETag },
			})
			const revalidated = await handler(
				revalidateRequest,
				createTestContext(revalidateRequest, {}),
				async () => new Response('miss'),
			)
			expect(revalidated.status).toBe(304)
			expect(revalidated.headers.get('etag')).toBe(shellETag)
			expect(await revalidated.text()).toBe('')

			const rangeRequest = new Request('http://test.local/dashboard', {
				headers: { accept: 'text/html', range: 'bytes=0-9' },
			})
			const ranged = await handler(
				rangeRequest,
				createTestContext(rangeRequest, {}),
				async () => new Response('miss'),
			)
			expect(ranged.status).toBe(206)
			expect(ranged.headers.get('content-range')).toBe(`bytes 0-9/${shellLength ?? ''}`)
			expect(ranged.headers.get('content-length')).toBe('10')
			expect(await ranged.text()).toBe('<!doctype ')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('serves the configured index via SPA fallback even when dotfiles deny that path directly', async () => {
		const scratch = createScratch({
			prefix: 'middleware-dotshell-',
			files: {
				'.shell.html': '<!doctype html><html><body>configured shell</body></html>',
				'.env': 'SECRET=hidden',
			},
		})
		try {
			const handler = createStatic({
				root: scratch.path,
				index: '.shell.html',
				dotfiles: 'deny',
				fallback: true,
			})
			const directRequest = new Request('http://test.local/.shell.html', {
				headers: { accept: 'text/html' },
			})
			await expect(
				handler(
					directRequest,
					createTestContext(directRequest, {}),
					async () => new Response('miss'),
				),
			).rejects.toSatisfy((error: unknown) => error instanceof HTTPError && error.status === 403)

			const spaRequest = new Request('http://test.local/dashboard', {
				headers: { accept: 'text/html' },
			})
			const spa = await handler(
				spaRequest,
				createTestContext(spaRequest, {}),
				async () => new Response('miss'),
			)
			expect(spa.status).toBe(200)
			expect(await spa.text()).toContain('configured shell')
		} finally {
			scratch.destroy()
		}
	})

	it('falls through to next() for a non-HTML Accept header under the SPA fallback Accept gate', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path, fallback: true })
			const request = new Request('http://test.local/app/dashboard', {
				headers: { accept: 'application/json' },
			})
			const nextCalled = new MiddlewareValue(false)
			const response = await handler(request, createTestContext(request, {}), async () => {
				nextCalled.value = true
				return new Response('json miss', { status: 404 })
			})
			expect(nextCalled.value).toBe(true)
			expect(response.status).toBe(404)
			expect(await response.text()).not.toContain('root index')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('returns 304 on matching If-None-Match', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const first = await handler(
				buildTestRequest('/index.html'),
				createTestContext(buildTestRequest('/index.html'), {}),
				async () => new Response('miss'),
			)
			const etag = first.headers.get('etag')
			expect(etag).not.toBeNull()
			await first.body?.cancel()
			if (etag === null) throw new Error('expected an etag header on the first response')
			const conditional = new Request('http://test.local/index.html', {
				headers: { 'if-none-match': etag },
			})
			const response = await handler(
				conditional,
				createTestContext(conditional, {}),
				async () => new Response('miss'),
			)
			expect(response.status).toBe(304)
			expect(await response.text()).toBe('')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('returns 200 with the full body for a non-matching If-None-Match', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const conditional = new Request('http://test.local/index.html', {
				headers: { 'if-none-match': '"not-a-real-etag"' },
			})
			const response = await handler(
				conditional,
				createTestContext(conditional, {}),
				async () => new Response('miss'),
			)
			expect(response.status).toBe(200)
			expect(await response.text()).toContain('root index')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('omits the ETag header entirely when etag is false', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path, etag: false })
			const response = await handler(
				buildTestRequest('/index.html'),
				createTestContext(buildTestRequest('/index.html'), {}),
				async () => new Response('miss'),
			)
			expect(response.status).toBe(200)
			expect(response.headers.get('etag')).toBeNull()
			await response.body?.cancel()
		} finally {
			fixture.scratch.destroy()
		}
	})

	it.runIf(process.platform !== 'win32')(
		'falls through to next() for an out-of-root symlink while serving an in-root symlink target with 200',
		async () => {
			const symlinkFixture = buildSymlinkFixture()
			try {
				const handler = createStatic({ root: symlinkFixture.scratch.path })

				const nextCalled = new MiddlewareValue(false)
				const escapeResponse = await handler(
					buildTestRequest('/link-outside.html'),
					createTestContext(buildTestRequest('/link-outside.html'), {}),
					async () => {
						nextCalled.value = true
						return new Response('miss', { status: 404 })
					},
				)
				expect(nextCalled.value).toBe(true)
				expect(escapeResponse.status).toBe(404)
				expect(await escapeResponse.text()).not.toContain('outside secret')

				const insideResponse = await handler(
					buildTestRequest('/link-inside.html'),
					createTestContext(buildTestRequest('/link-inside.html'), {}),
					async () => new Response('miss'),
				)
				expect(insideResponse.status).toBe(200)
				expect(await insideResponse.text()).toContain('inside target')
			} finally {
				symlinkFixture.destroy()
			}
		},
	)

	it.runIf(process.platform !== 'win32')(
		'treats a directory whose index.html symlinks outside root as a miss without serving it',
		async () => {
			const fixture = buildDirectoryIndexFixture()
			try {
				const handler = createStatic({ root: fixture.scratch.path })
				const nextCalled = new MiddlewareValue(false)
				const response = await handler(
					buildTestRequest('/sub/'),
					createTestContext(buildTestRequest('/sub/'), {}),
					async () => {
						nextCalled.value = true
						return new Response('miss', { status: 404 })
					},
				)
				expect(nextCalled.value).toBe(true)
				expect(response.status).toBe(404)
				expect(await response.text()).not.toContain('outside secret')
			} finally {
				fixture.destroy()
			}
		},
	)

	it.runIf(process.platform !== 'win32')(
		'serves the root index.html normally through SPA fallback when no symlink escapes',
		async () => {
			const scratch = createScratch({
				prefix: 'middleware-spashell-root-',
				files: { 'index.html': '<!doctype html><html><body>spa shell</body></html>' },
			})
			try {
				const handler = createStatic({ root: scratch.path, fallback: true })
				const request = buildTestRequest('/missing-route', { headers: { accept: 'text/html' } })
				const response = await handler(
					request,
					createTestContext(request, {}),
					async () => new Response('miss', { status: 404 }),
				)
				expect(response.status).toBe(200)
				expect(await response.text()).toContain('spa shell')
			} finally {
				scratch.destroy()
			}
		},
	)

	it('returns 206 with the exact byte slice for a single range request', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const rangeRequest = new Request('http://test.local/large.bin', {
				headers: { range: 'bytes=10-19' },
			})
			const response = await handler(
				rangeRequest,
				createTestContext(rangeRequest, {}),
				async () => new Response('miss'),
			)
			expect(response.status).toBe(206)
			expect(response.headers.get('content-range')).toBe('bytes 10-19/200000')
			const bytes = new Uint8Array(await response.arrayBuffer())
			expect(bytes).toHaveLength(10)
			expect(Array.from(bytes)).toEqual(Array(10).fill(0x41))
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('serves suffix and open byte ranges cleanly', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const suffixRequest = new Request('http://test.local/large.bin', {
				headers: { range: 'bytes=-10' },
			})
			const suffixResponse = await handler(
				suffixRequest,
				createTestContext(suffixRequest, {}),
				async () => new Response('miss'),
			)
			expect(suffixResponse.status).toBe(206)
			expect(suffixResponse.headers.get('content-range')).toBe('bytes 199990-199999/200000')
			await suffixResponse.body?.cancel()

			const openRequest = new Request('http://test.local/large.bin', {
				headers: { range: 'bytes=199990-' },
			})
			const openResponse = await handler(
				openRequest,
				createTestContext(openRequest, {}),
				async () => new Response('miss'),
			)
			expect(openResponse.status).toBe(206)
			expect(openResponse.headers.get('content-range')).toBe('bytes 199990-199999/200000')
			await openResponse.body?.cancel()
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('returns 416 for an unsatisfiable byte range', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const request = new Request('http://test.local/large.bin', {
				headers: { range: 'bytes=999999999-' },
			})
			const response = await handler(
				request,
				createTestContext(request, {}),
				async () => new Response('miss'),
			)
			expect(response.status).toBe(416)
			expect(response.headers.get('content-range')).toBe('bytes */200000')
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('refuses multi-range and malformed ranges and serves the full 200 response', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const multiRequest = new Request('http://test.local/large.bin', {
				headers: { range: 'bytes=0-9,20-29' },
			})
			const multiResponse = await handler(
				multiRequest,
				createTestContext(multiRequest, {}),
				async () => new Response('miss'),
			)
			expect(multiResponse.status).toBe(200)
			expect((await multiResponse.arrayBuffer()).byteLength).toBe(200_000)

			const malformedRequest = new Request('http://test.local/large.bin', {
				headers: { range: 'not-a-range' },
			})
			const malformedResponse = await handler(
				malformedRequest,
				createTestContext(malformedRequest, {}),
				async () => new Response('miss'),
			)
			expect(malformedResponse.status).toBe(200)
			await malformedResponse.body?.cancel()
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('serves the full 200 for a Range request carrying any If-Range validator', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path })
			const probe = new Request('http://test.local/large.bin', { method: 'HEAD' })
			const head = await handler(
				probe,
				createTestContext(probe, {}),
				async () => new Response('miss'),
			)
			const etag = head.headers.get('etag') ?? ''
			expect(etag.startsWith('W/"')).toBe(true)
			const replies = await Promise.all(
				[etag, etag.slice(2), '"stale"', new Date().toUTCString()].map(async (condition) => {
					const request = new Request('http://test.local/large.bin', {
						headers: { range: 'bytes=10-19', 'if-range': condition },
					})
					const response = await handler(
						request,
						createTestContext(request, {}),
						async () => new Response('miss'),
					)
					return [response.status, (await response.arrayBuffer()).byteLength]
				}),
			)
			expect(replies).toEqual([
				[200, 200_000],
				[200, 200_000],
				[200, 200_000],
				[200, 200_000],
			])
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('serves a prefix written with a trailing slash on its bare form', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({ root: fixture.scratch.path, prefix: '/static/' })
			const statuses = await Promise.all(
				['/static', '/static/', '/static/nested/deep/page.html', '/staticx/index.html'].map(
					async (path) => {
						const request = buildTestRequest(path)
						const response = await handler(
							request,
							createTestContext(request, {}),
							async () => new Response('miss', { status: 404 }),
						)
						return [response.status, await response.text()]
					},
				),
			)
			expect(statuses).toEqual([
				[200, '<!doctype html><html><body>root index</body></html>'],
				[200, '<!doctype html><html><body>root index</body></html>'],
				[200, '<!doctype html><html><body>nested page</body></html>'],
				[404, 'miss'],
			])
		} finally {
			fixture.scratch.destroy()
		}
	})

	it('excludes the bare form of a fallback exclude written with a trailing slash', async () => {
		const fixture = buildStaticFixture()
		try {
			const handler = createStatic({
				root: fixture.scratch.path,
				fallback: { exclude: '/api/' },
			})
			const statuses = await Promise.all(
				['/api', '/api/users', '/dashboard'].map(async (path) => {
					const request = buildTestRequest(path, { headers: { accept: 'text/html' } })
					const response = await handler(
						request,
						createTestContext(request, {}),
						async () => new Response('miss', { status: 404 }),
					)
					await response.body?.cancel()
					return response.status
				}),
			)
			expect(statuses).toEqual([404, 404, 200])
		} finally {
			fixture.scratch.destroy()
		}
	})
})

// ── createMultipart ──────────────────────────────────────────────────────────

describe('createMultipart', () => {
	it('stages files and fields under random names rather than client filenames', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const handler = createMultipart<MultipartState>({ directory: directory.path })
			const request = buildMultipartRequest([
				{ kind: 'field', name: 'title', value: 'hello' },
				{
					kind: 'file',
					name: 'avatar',
					filename: 'a.png',
					contentType: 'image/png',
					bytes: Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.from('body')]),
				},
			])
			const state: MultipartState = {}
			const context = createTestContext(request, state)
			const staged = new MiddlewareValue<readonly string[]>([])
			await handler(request, context, async () => {
				staged.value = directory.names()
				return new Response('ok')
			})
			expect(staged.value).toHaveLength(1)
			expect(isMultipartBody(state.multipart)).toBe(true)
			const files = state.multipart?.files.avatar
			expect(files?.[0]?.name).toBe('a.png')
			expect(files?.[0]?.path).not.toContain('a.png')
		} finally {
			directory.destroy()
		}
	})

	it('preserves a traversal filename as metadata only', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const handler = createMultipart<MultipartState>({ directory: directory.path })
			const request = buildMultipartRequest([
				{
					kind: 'file',
					name: 'avatar',
					filename: '../../etc/passwd',
					bytes: new TextEncoder().encode('x'),
				},
			])
			const state: MultipartState = {}
			const context = createTestContext(request, state)
			await handler(request, context, async () => new Response('ok'))
			expect(state.multipart?.files.avatar?.[0]?.name).toBe('../../etc/passwd')
			expect(state.multipart?.files.avatar?.[0]?.path.includes('..')).toBe(false)
		} finally {
			directory.destroy()
		}
	})

	it('trips every configured limit with a 413 HTTPError and removes temporary files', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const handler = createMultipart<MultipartState>({
				directory: directory.path,
				limits: { file: { size: 5 } },
			})
			const request = buildMultipartRequest([
				{ kind: 'file', name: 'avatar', filename: 'big.bin', bytes: new Uint8Array(500) },
			])
			const context = createTestContext(request, {})
			await expect(handler(request, context, async () => new Response('ok'))).rejects.toSatisfy(
				(error: unknown) => error instanceof HTTPError && error.status === 413,
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('rejects a declared-vs-sniffed mismatch with 415 including signature-less types', async () => {
		const handler = createMultipart<MultipartState>({ allowed: ['image/png'] })
		const mismatchRequest = buildMultipartRequest([
			{
				kind: 'file',
				name: 'avatar',
				filename: 'a.png',
				contentType: 'image/png',
				bytes: new TextEncoder().encode('<html>not a png</html>'),
			},
		])
		await expect(
			handler(
				mismatchRequest,
				createTestContext(mismatchRequest, {}),
				async () => new Response('ok'),
			),
		).rejects.toSatisfy((error: unknown) => error instanceof HTTPError && error.status === 415)

		const textHandler = createMultipart<MultipartState>({ allowed: ['text/plain'] })
		const textRequest = buildMultipartRequest([
			{
				kind: 'file',
				name: 'note',
				filename: 'note.txt',
				contentType: 'text/plain',
				bytes: new TextEncoder().encode('signature-less plain text'),
			},
		])
		await expect(
			textHandler(textRequest, createTestContext(textRequest, {}), async () => new Response('ok')),
		).rejects.toSatisfy((error: unknown) => error instanceof HTTPError && error.status === 415)
	})

	it('rejects everything when the allowed list is empty', async () => {
		const handler = createMultipart<MultipartState>({ allowed: [] })
		const request = buildMultipartRequest([
			{
				kind: 'file',
				name: 'avatar',
				filename: 'a.png',
				contentType: 'image/png',
				bytes: Buffer.from(PNG_MAGIC),
			},
		])
		await expect(
			handler(request, createTestContext(request, {}), async () => new Response('ok')),
		).rejects.toSatisfy((error: unknown) => error instanceof HTTPError && error.status === 415)
	})

	it('skips a __proto__-named file part without keying it or crashing the handler', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const handler = createMultipart<MultipartState>({ directory: directory.path })
			const request = buildMultipartRequest([
				{
					kind: 'file',
					name: '__proto__',
					filename: 'a.png',
					contentType: 'image/png',
					bytes: Buffer.from(PNG_MAGIC),
				},
			])
			const state: MultipartState = {}
			const nextCalled = new MiddlewareValue(false)
			const response = await handler(request, createTestContext(request, state), async () => {
				nextCalled.value = true
				return new Response('ok', { status: 200 })
			})
			expect(nextCalled.value).toBe(true)
			expect(response.status).toBe(200)
			expect(Object.prototype.hasOwnProperty.call(state.multipart?.files ?? {}, '__proto__')).toBe(
				false,
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('skips a __proto__ field cleanly', async () => {
		const handler = createMultipart<MultipartState>()
		const request = buildMultipartRequest([{ kind: 'field', name: '__proto__', value: 'polluted' }])
		const state: MultipartState = {}
		await handler(request, createTestContext(request, state), async () => new Response('ok'))
		expect(Object.prototype.hasOwnProperty.call(state.multipart?.fields ?? {}, '__proto__')).toBe(
			false,
		)
	})

	it('passes a non-multipart request through untouched', async () => {
		const handler = createMultipart<MultipartState>()
		const request = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{}',
		})
		const state: MultipartState = {}
		const nextCalled = new MiddlewareValue(false)
		await handler(request, createTestContext(request, state), async () => {
			nextCalled.value = true
			return new Response('ok')
		})
		expect(nextCalled.value).toBe(true)
		expect(state.multipart).toBeUndefined()
	})

	it('unlinks staged temporary files on downstream throw while keeping moved files', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const handler = createMultipart<MultipartState>({ directory: directory.path })
			const request = buildMultipartRequest([
				{
					kind: 'file',
					name: 'keep',
					filename: 'a.png',
					contentType: 'image/png',
					bytes: Buffer.from(PNG_MAGIC),
				},
				{
					kind: 'file',
					name: 'discard',
					filename: 'b.png',
					contentType: 'image/png',
					bytes: Buffer.from(PNG_MAGIC),
				},
			])
			const state: MultipartState = {}
			const context = createTestContext(request, state)
			const destination = join(directory.path, 'moved.png')
			await expect(
				handler(request, context, async () => {
					const keep = state.multipart?.files.keep?.[0]
					if (keep !== undefined) {
						const record = createUploadedFile({
							field: keep.field,
							name: keep.name,
							size: keep.size,
							mime: keep.mime,
							validated: keep.validated,
							status: 'staged',
							path: keep.path,
						})
						await moveUploadedFile(record, destination)
					}
					throw new Error('downstream failure')
				}),
			).rejects.toThrow('downstream failure')

			const remaining = directory.names()
			// The moved file (renamed to `moved.png`) survives; the still-staged
			// `discard` file was unlinked by the fail-closed cleanup.
			expect(remaining).toEqual(['moved.png'])
		} finally {
			directory.destroy()
		}
	})

	it('unlinks every still-staged file when the handler returns, and a moved file survives', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const handler = createMultipart<MultipartState>({ directory: directory.path })
			const request = buildMultipartRequest([
				{ kind: 'field', name: 'title', value: 'lamp' },
				{
					kind: 'file',
					name: 'keep',
					filename: 'a.png',
					contentType: 'image/png',
					bytes: Buffer.from(PNG_MAGIC),
				},
				{
					kind: 'file',
					name: 'left',
					filename: 'b.png',
					contentType: 'image/png',
					bytes: Buffer.from(PNG_MAGIC),
				},
			])
			const state: MultipartState = {}
			const destination = join(directory.path, 'moved.png')
			const staged = new MiddlewareValue<readonly string[]>([])
			const response = await handler(request, createTestContext(request, state), async () => {
				staged.value = directory.names()
				const keep = state.multipart?.files.keep?.[0]
				if (keep !== undefined)
					await moveUploadedFile(createUploadedFile({ ...keep, status: 'staged' }), destination)
				return new Response('ok', { status: 201 })
			})
			expect(response.status).toBe(201)
			expect(staged.value).toHaveLength(2)
			expect(directory.names()).toEqual(['moved.png'])
		} finally {
			directory.destroy()
		}
	})

	it('refuses a boundary longer than 70 characters with a 400', async () => {
		const handler = createMultipart<MultipartState>()
		const request = buildMultipartRequest(
			[{ kind: 'field', name: 'title', value: 'lamp' }],
			'b'.repeat(71),
		)
		const nextCalled = new MiddlewareValue(false)
		await expect(
			handler(request, createTestContext(request, {}), async () => {
				nextCalled.value = true
				return new Response('ok')
			}),
		).rejects.toSatisfy((error: unknown) => error instanceof HTTPError && error.status === 400)
		expect(nextCalled.value).toBe(false)
	})
})

// ── createNodeCompression (node face) ────────────────────────────────────────────

describe('createNodeCompression (node face)', () => {
	it('compresses a large compressible response with gzip', async () => {
		const handler = createNodeCompression({ threshold: 10 })
		const body = 'x'.repeat(5000)
		const request = new Request('http://test.local/', { headers: { 'accept-encoding': 'gzip' } })
		const response = await handler(
			request,
			createTestContext(request, {}),
			async () => new Response(body, { headers: { 'content-type': 'text/plain' } }),
		)
		expect(response.headers.get('content-encoding')).toBe('gzip')
		expect(response.headers.get('vary')).toContain('Accept-Encoding')
	})

	it('compresses with deflate when the client only sends Accept-Encoding: deflate, and it decodes correctly', async () => {
		const handler = createNodeCompression({ threshold: 10 })
		const body = 'y'.repeat(5000)
		const request = new Request('http://test.local/', { headers: { 'accept-encoding': 'deflate' } })
		const response = await handler(
			request,
			createTestContext(request, {}),
			async () => new Response(body, { headers: { 'content-type': 'text/plain' } }),
		)
		expect(response.headers.get('content-encoding')).toBe('deflate')
		const compressed = new Uint8Array(await response.arrayBuffer())
		const { inflateSync } = await import('node:zlib')
		const decoded = inflateSync(Buffer.from(compressed)).toString('utf8')
		expect(decoded).toBe(body)
	})

	it('exercises brotli only when negotiated by the runtime while guaranteeing gzip and deflate', async () => {
		// The node face's `Encoding` union (peer-typed) is `'gzip' | 'deflate' |
		// 'identity'` — no `'br'` — so this battery never negotiates brotli
		// regardless of what the client sends. Documented, not silently skipped.
		const handler = createNodeCompression({ threshold: 10 })
		const request = new Request('http://test.local/', { headers: { 'accept-encoding': 'br' } })
		const response = await handler(
			request,
			createTestContext(request, {}),
			async () => new Response('x'.repeat(5000), { headers: { 'content-type': 'text/plain' } }),
		)
		expect(response.headers.get('content-encoding')).toBeNull()
	})

	it('skips below threshold', async () => {
		const handler = createNodeCompression({ threshold: 10_000 })
		const request = new Request('http://test.local/', { headers: { 'accept-encoding': 'gzip' } })
		const response = await handler(
			request,
			createTestContext(request, {}),
			async () => new Response('small', { headers: { 'content-type': 'text/plain' } }),
		)
		expect(response.headers.get('content-encoding')).toBeNull()
	})

	it('leaves a 206 and a no-transform response identity-coded, in both compression batteries', async () => {
		const handlers = [
			createNodeCompression({ threshold: 10 }),
			createCompression({ threshold: 10 }),
		]
		const answers = [
			new Response('x'.repeat(5000), {
				status: 206,
				headers: { 'content-type': 'text/plain', 'content-range': 'bytes 0-4999/10000' },
			}),
			new Response('x'.repeat(5000), {
				headers: { 'content-type': 'text/plain', 'cache-control': 'no-transform' },
			}),
		]
		const request = new Request('http://test.local/', { headers: { 'accept-encoding': 'gzip' } })
		const responses = await Promise.all(
			handlers.flatMap((handler) =>
				answers.map((answer) =>
					handler(request, createTestContext(request, {}), async () => answer.clone()),
				),
			),
		)
		expect(
			responses.map((response) => [response.status, response.headers.get('content-encoding')]),
		).toEqual([
			[206, null],
			[200, null],
			[206, null],
			[200, null],
		])
	})

	it('weakens the strong ETag createETag sets inside it, and that weak tag revalidates to a 304', async () => {
		const onion = [
			createNodeCompression<Record<string, never>>({ threshold: 10 }),
			createETag<Record<string, never>>({ weak: false }),
		]
		const first = buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } })
		const coded = await runChain(
			onion,
			async () => new Response('x'.repeat(5000), { headers: { 'content-type': 'text/plain' } }),
			first,
			createTestContext(first, {}),
		)
		const etag = coded.headers.get('etag') ?? ''
		expect(coded.headers.get('content-encoding')).toBe('gzip')
		expect(etag.startsWith('W/"')).toBe(true)

		const plain = buildTestRequest('/')
		const identity = await runChain(
			onion,
			async () => new Response('x'.repeat(5000), { headers: { 'content-type': 'text/plain' } }),
			plain,
			createTestContext(plain, {}),
		)
		expect(identity.headers.get('etag')).toBe(etag.slice(2))

		const again = buildTestRequest('/', {
			headers: { 'accept-encoding': 'gzip', 'if-none-match': etag },
		})
		const revalidated = await runChain(
			onion,
			async () => new Response('x'.repeat(5000), { headers: { 'content-type': 'text/plain' } }),
			again,
			createTestContext(again, {}),
		)
		expect(revalidated.status).toBe(304)
	})

	it.for([
		{
			name: 'createNodeCompression',
			engine: createNodeCompression<Record<string, never>>({ threshold: 100 }),
		},
		{
			name: 'createCompression',
			engine: createCompression<Record<string, never>>({ threshold: 100 }),
		},
	])('carries the ETag and Vary of the 200 on 304 for $name', async ({ engine }) => {
		const cases = [
			{ coding: 'gzip', body: 'x'.repeat(5000), headers: { 'content-type': 'text/plain' } },
			{ coding: 'gzip', body: 'short', headers: { 'content-type': 'text/plain' } },
			{ coding: 'identity', body: 'x'.repeat(5000), headers: { 'content-type': 'text/plain' } },
			{
				coding: 'gzip',
				body: 'x'.repeat(5000),
				headers: { 'content-type': 'text/plain', 'cache-control': 'no-transform' },
			},
		]
		const readings = await Promise.all(
			cases.map(async (item) => {
				const first = buildTestRequest('/', { headers: { 'accept-encoding': item.coding } })
				const full = await runChain(
					[engine, createETag<Record<string, never>>({ weak: false })],
					async () => new Response(item.body, { headers: item.headers }),
					first,
					createTestContext(first, {}),
				)
				await full.arrayBuffer()
				const again = buildTestRequest('/', {
					headers: {
						'accept-encoding': item.coding,
						'if-none-match': full.headers.get('etag') ?? '',
					},
				})
				const revalidated = await runChain(
					[engine, createETag<Record<string, never>>({ weak: false })],
					async () => new Response(item.body, { headers: item.headers }),
					again,
					createTestContext(again, {}),
				)
				return {
					observed: {
						status: revalidated.status,
						etag: revalidated.headers.get('etag'),
						vary: revalidated.headers.get('vary'),
					},
					expected: {
						status: 304,
						etag: full.headers.get('etag'),
						vary: full.headers.get('vary'),
					},
				}
			}),
		)
		expect(readings.map((reading) => reading.observed)).toEqual(
			readings.map((reading) => reading.expected),
		)
	})

	it('weakens a strong tag a handler answers with its own 304, in both compression batteries', async () => {
		const request = buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } })
		const responses = await Promise.all(
			[
				createNodeCompression<Record<string, never>>({ threshold: 100 }),
				createCompression<Record<string, never>>({ threshold: 100 }),
			].map((engine) =>
				runChain(
					[engine],
					async () =>
						new Response(null, {
							status: 304,
							headers: { etag: '"lamp-9"', 'content-type': 'text/plain' },
						}),
					request,
					createTestContext(request, {}),
				),
			),
		)
		expect(responses.map((response) => response.headers.get('etag'))).toEqual([
			'W/"lamp-9"',
			'W/"lamp-9"',
		])
	})

	it('refuses a threshold that is not a finite number', () => {
		expect(() => createNodeCompression({ threshold: Number.NaN })).toThrow(
			'createNodeCompression: threshold',
		)
		expect(() => createNodeCompression({ threshold: Number.POSITIVE_INFINITY })).toThrow(
			ContractError,
		)
		expect(() => createNodeCompression({ threshold: -1 })).toThrow(ContractError)
	})
})

// ── The capstone — a real socket + Dispatcher + the canonical onion ────────

describe('capstone: real socket + Dispatcher + canonical onion', () => {
	it('fingerprints every layer on an authenticated JSON round-trip plus 429 and CSRF 403', async () => {
		const signer = createSigner('capstone-secret')
		const bearerToken = await signToken('capstone-user', { signer })
		const telemetryEntries: Array<{
			readonly method: string
			readonly pathname: string
			readonly status: number
		}> = []

		const dispatcher = createDispatcher<CapstoneState>()
		dispatcher.add({
			method: 'POST',
			path: '/echo',
			handler: async () => Response.json({ ok: true, large: 'y'.repeat(3000) }),
		})
		dispatcher.add({
			method: 'GET',
			path: '/prime',
			// Exposes `state.csrf` through a response header, as a page template or a JSON body
			// field hands it to the client.
			handler: async (_request, context) =>
				new Response('primed', {
					headers: context.state.csrf === undefined ? {} : { 'x-csrf-issued': context.state.csrf },
				}),
		})

		const onion = [
			createTelemetry<CapstoneState>({ record: (entry) => telemetryEntries.push(entry) }),
			createNodeCompression<CapstoneState>({ threshold: 100 }),
			createSecurity<CapstoneState>(),
			createCORS<CapstoneState>({ origin: ['https://app.example'] }),
			createBoundary<CapstoneState>({ expose: false }),
			createForwarded<CapstoneState>({ proxies: 1 }),
			createETag<CapstoneState>(),
			createBearer<CapstoneState>({ verify: (token) => verifyToken(token, signer) }),
			createLimiter<CapstoneState>({ max: 3, window: 60_000 }),
			createSession<SessionInterface, CapstoneState>({
				transport: createCookieTransport({ signer }),
			}),
			createCSRF<CapstoneState>({ signer }),
		]

		const composed = compose(onion, async (request, context) =>
			dispatcher.handle(request, context.state),
		)

		const server = http.createServer(async (message, response) => {
			const request = buildRouterRequest(message)
			const ip = message.socket.remoteAddress
			const state: CapstoneState = {}
			const context = createTestContext(request, state, {
				connection: { ...(ip !== undefined ? { ip } : {}), encrypted: false },
			})
			const result = await composed(request, context)
			await sendResponse(result, response)
		})
		const handle = await createLoopback(server)
		try {
			const base = handle.url

			const auth = await fetch(`${base}/echo`, {
				method: 'POST',
				headers: { authorization: `Bearer ${bearerToken}`, origin: 'https://app.example' },
				body: JSON.stringify({}),
			})
			expect(auth.status).toBe(403) // no CSRF token submitted on the first mutating request

			// Prime a CSRF token through a safe GET, carrying forward cookies.
			const primed = await fetch(`${base}/prime`, {
				headers: { authorization: `Bearer ${bearerToken}`, origin: 'https://app.example' },
			})
			expect(primed.status).toBe(200)
			expect(primed.headers.get('x-content-type-options')).toBe('nosniff')
			expect(primed.headers.get('x-request-id')).toBeDefined()
			expect(primed.headers.get('access-control-allow-origin')).toBe('https://app.example')
			expect(primed.headers.get('etag')).toBeDefined()
			const setCookies = primed.headers.getSetCookie()
			const sessionCookie = setCookies.find((value) => value.startsWith('session='))
			const csrfCookie = setCookies.find((value) => value.startsWith('csrf='))
			// The handler wrote nothing to the session, so no session cookie; CSRF runs on its nonce.
			expect(sessionCookie).toBeUndefined()
			expect(csrfCookie).toBeDefined()
			expect(telemetryEntries.length).toBeGreaterThan(0)

			const cookieHeader = (csrfCookie ?? '').split(';')[0] ?? ''
			// The token travels through the `x-csrf-issued` header the `/prime` handler exposes,
			// as a page embeds it; the nonce cookie is HttpOnly and never holds the token.
			const csrfToken = primed.headers.get('x-csrf-issued')
			expect(csrfToken).toBeDefined()

			const authenticated = await fetch(`${base}/echo`, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${bearerToken}`,
					origin: 'https://app.example',
					cookie: cookieHeader,
					'x-csrf-token': csrfToken ?? '',
					'content-type': 'application/json',
				},
				body: JSON.stringify({}),
			})
			expect(authenticated.status).toBe(200)
			expect(authenticated.headers.get('content-encoding')).toBe('gzip') // large body, compressed
			const payload: { readonly ok: boolean } = await authenticated.json()
			expect(payload.ok).toBe(true)

			// Third request against the max:3/window limiter → 429.
			const limited = await fetch(`${base}/prime`, {
				headers: { authorization: `Bearer ${bearerToken}`, origin: 'https://app.example' },
			})
			expect(limited.status).toBe(429)
			expect(limited.headers.get('retry-after')).toBeDefined()
		} finally {
			await handle.destroy()
		}
	})

	it('keys by client address when mounted behind a bearer stashing an object credential', async () => {
		type Principal = { readonly subject: string }
		type PrincipalState = BearerState<Principal> & ClientState
		const keys = createRecorder<[string]>()
		const memory = new InMemoryLimiterStore()
		const bearer = createBearer<PrincipalState, Principal>({
			verify: (token) => ({ subject: token }),
		})
		const limiter = createLimiter<PrincipalState>({
			max: 1,
			window: 60_000,
			store: {
				consume: (key, now, limits) => {
					keys.handler(key)
					return memory.consume(key, now, limits)
				},
			},
		})
		const composed = compose<PrincipalState>(
			[bearer, limiter],
			async () => new Response('admitted'),
		)
		const server = http.createServer(async (message, response) => {
			const request = buildRouterRequest(message)
			const ip = message.socket.remoteAddress
			const state: PrincipalState = {}
			const context = createTestContext(request, state, {
				connection: { ...(ip !== undefined ? { ip } : {}), encrypted: false },
			})
			await sendResponse(await composed(request, context), response)
		})
		const handle = await createLoopback(server)
		try {
			const first = await fetch(handle.url, { headers: { authorization: 'Bearer alice' } })
			const second = await fetch(handle.url, { headers: { authorization: 'Bearer bob' } })
			expect(first.status).toBe(200)
			expect(second.status).toBe(429)
			expect(keys.calls.map(([key]) => key)).toEqual(['ip:127.0.0.1', 'ip:127.0.0.1'])
		} finally {
			await handle.destroy()
		}
	})
})

// ── createBoundary ────────────────────────────────────────────────────────

describe('createBoundary', () => {
	it('renders a thrown HTTPError with its status and message', async () => {
		const boundary = createBoundary()
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await boundary(buildTestRequest('/'), context, async () => {
			throw new HTTPError(404, 'not found')
		})
		expect(response.status).toBe(404)
		expect(await response.text()).toBe('not found')
	})

	it('renders a ContentTooLargeError as a 413', async () => {
		const boundary = createBoundary()
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await boundary(buildTestRequest('/'), context, async () => {
			throw new ContentTooLargeError(1024)
		})
		expect(response.status).toBe(413)
	})

	it('never leaks the generic throw message when expose is false by default', async () => {
		const boundary = createBoundary()
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await boundary(buildTestRequest('/'), context, async () => {
			throw new Error('secret internal detail')
		})
		expect(response.status).toBe(500)
		expect(await response.text()).not.toContain('secret internal detail')
	})

	it('surfaces the generic throw message when expose is true', async () => {
		const boundary = createBoundary({ expose: true })
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await boundary(buildTestRequest('/'), context, async () => {
			throw new Error('visible detail')
		})
		expect(await response.text()).toBe('visible detail')
	})

	it('invokes the report sink with the caught error and swallows errors thrown by the sink', async () => {
		const seen: unknown[] = []
		const boundary = createBoundary({
			report: (error) => {
				seen.push(error)
				throw new Error('report sink is broken')
			},
		})
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await boundary(buildTestRequest('/'), context, async () => {
			throw new HTTPError(400, 'bad')
		})
		expect(response.status).toBe(400)
		expect(seen).toHaveLength(1)
	})

	it('passes a successful response through unchanged', async () => {
		const boundary = createBoundary()
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await runChain(
			[boundary],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})
})

// ── createTelemetry ───────────────────────────────────────────────────────

describe('createTelemetry', () => {
	it('records status 500 and preserves a synchronous downstream error', async () => {
		const entries: Array<{ readonly status: number }> = []
		const error = new Error('synchronous downstream failure')
		const telemetry = createTelemetry({ record: (entry) => entries.push(entry) })
		const request = buildTestRequest('/')
		await expect(
			telemetry(request, createTestContext(request, {}), () => {
				throw error
			}),
		).rejects.toBe(error)
		expect(entries.map((entry) => entry.status)).toEqual([500])
	})

	it('records one entry per request with method/pathname/status/duration', async () => {
		const entries: Array<{ method: string; pathname: string; status: number; duration: number }> =
			[]
		const telemetry = createTelemetry({ record: (entry) => entries.push(entry) })
		const context = createTestContext(buildTestRequest('/users?x=1'), {})
		await runChain([telemetry], createEchoTerminal(201), buildTestRequest('/users?x=1'), context)
		expect(entries).toHaveLength(1)
		expect(entries[0]?.method).toBe('GET')
		expect(entries[0]?.pathname).toBe('/users')
		expect(entries[0]?.status).toBe(201)
		expect(entries[0]?.duration).toBeGreaterThanOrEqual(0)
	})

	it('records status 500 when the downstream throws (no boundary present)', async () => {
		const entries: Array<{ status: number }> = []
		const telemetry = createTelemetry({ record: (entry) => entries.push(entry) })
		const context = createTestContext(buildTestRequest('/'), {})
		await expect(
			telemetry(buildTestRequest('/'), context, async () => {
				throw new Error('boom')
			}),
		).rejects.toThrow('boom')
		expect(entries[0]?.status).toBe(500)
	})

	it('records the boundary-mapped status when boundary sits inside telemetry', async () => {
		const entries: Array<{ status: number }> = []
		const telemetry = createTelemetry({ record: (entry) => entries.push(entry) })
		const boundary = createBoundary()
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await runChain(
			[telemetry, boundary],
			async () => {
				throw new HTTPError(418, 'teapot')
			},
			buildTestRequest('/'),
			context,
		)
		expect(response.status).toBe(418)
		expect(entries[0]?.status).toBe(418)
	})

	it('swallows a broken record sink without failing the response', async () => {
		const telemetry = createTelemetry({
			record: () => {
				throw new Error('sink broken')
			},
		})
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await runChain(
			[telemetry],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})
})

// ── createCompression ─────────────────────────────────────────────────────

describe('createCompression', () => {
	it('compresses an eligible, over-threshold, compressible response and the output round-trips through DecompressionStream', async () => {
		const compression = createCompression<Record<string, never>>({ threshold: 16 })
		const body = compressibleBody(2048)
		const context = createTestContext(
			buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } }),
			{},
		)
		const response = await runChain(
			[compression],
			async () => new Response(body, { headers: { 'content-type': 'text/plain' } }),
			buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } }),
			context,
		)
		expect(response.headers.get('content-encoding')).toBe('gzip')
		const compressed = await response.arrayBuffer()
		const decoded = await decompress(compressed, 'gzip')
		expect(decoded).toBe(body)
	})

	it('skips a response under the threshold', async () => {
		const compression = createCompression<Record<string, never>>({ threshold: 100_000 })
		const context = createTestContext(
			buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } }),
			{},
		)
		const response = await runChain(
			[compression],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'text/plain' } }),
			buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } }),
			context,
		)
		expect(response.headers.has('content-encoding')).toBe(false)
	})

	it('skips an incompressible content type', async () => {
		const compression = createCompression<Record<string, never>>({ threshold: 16 })
		const context = createTestContext(
			buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } }),
			{},
		)
		const response = await runChain(
			[compression],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'image/png' } }),
			buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } }),
			context,
		)
		expect(response.headers.has('content-encoding')).toBe(false)
	})

	it('skips a response already carrying Content-Encoding', async () => {
		const compression = createCompression<Record<string, never>>({ threshold: 16 })
		const context = createTestContext(
			buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } }),
			{},
		)
		const response = await runChain(
			[compression],
			async () =>
				new Response(compressibleBody(2048), {
					headers: { 'content-type': 'text/plain', 'content-encoding': 'identity' },
				}),
			buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } }),
			context,
		)
		expect(response.headers.get('content-encoding')).toBe('identity')
	})

	it('skips a HEAD request, a 204, and an event-stream response', async () => {
		const compression = createCompression<Record<string, never>>({ threshold: 16 })
		const headRequest = buildTestRequest('/', {
			method: 'HEAD',
			headers: { 'accept-encoding': 'gzip' },
		})
		const headContext = createTestContext(headRequest, {})
		const headResponse = await runChain(
			[compression],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'text/plain' } }),
			headRequest,
			headContext,
		)
		expect(headResponse.headers.has('content-encoding')).toBe(false)

		const noBodyRequest = buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } })
		const noBodyContext = createTestContext(noBodyRequest, {})
		const noBodyResponse = await runChain(
			[compression],
			async () => new Response(null, { status: 204 }),
			noBodyRequest,
			noBodyContext,
		)
		expect(noBodyResponse.headers.has('content-encoding')).toBe(false)

		const sseRequest = buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } })
		const sseContext = createTestContext(sseRequest, {})
		const sseResponse = await runChain(
			[compression],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'text/event-stream' } }),
			sseRequest,
			sseContext,
		)
		expect(sseResponse.headers.has('content-encoding')).toBe(false)
	})

	it('merges Vary: Accept-Encoding onto an existing Vary header', async () => {
		const compression = createCompression<Record<string, never>>({ threshold: 16 })
		const request = buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } })
		const context = createTestContext(request, {})
		const response = await runChain(
			[compression],
			async () =>
				new Response(compressibleBody(2048), {
					headers: { 'content-type': 'text/plain', vary: 'Origin' },
				}),
			request,
			context,
		)
		expect(response.headers.get('vary')).toBe('Origin, Accept-Encoding')
	})

	it('respects a filter opt-out', async () => {
		const compression = createCompression<Record<string, never>>({
			threshold: 16,
			filter: () => false,
		})
		const request = buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } })
		const context = createTestContext(request, {})
		const response = await runChain(
			[compression],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'text/plain' } }),
			request,
			context,
		)
		expect(response.headers.has('content-encoding')).toBe(false)
	})

	it('rejects a negative threshold at construction', () => {
		expect(() => createCompression({ threshold: -1 })).toThrow(ContractError)
	})

	it('rejects a q=0 coding through negotiation (nothing negotiated)', async () => {
		const compression = createCompression<Record<string, never>>({ threshold: 16 })
		const request = buildTestRequest('/', {
			headers: { 'accept-encoding': 'gzip;q=0, deflate;q=0' },
		})
		const context = createTestContext(request, {})
		const response = await runChain(
			[compression],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'text/plain' } }),
			request,
			context,
		)
		expect(response.headers.has('content-encoding')).toBe(false)
	})
})

// ── createSecurity ────────────────────────────────────────────────────────

describe('createSecurity', () => {
	it('sets the full default header set including nosniff and cluster', async () => {
		const security = createSecurity<{ identifier?: string }>()
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await runChain(
			[security],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(response.headers.get('x-content-type-options')).toBe('nosniff')
		expect(response.headers.get('x-frame-options')).toBe('DENY')
		expect(response.headers.get('origin-agent-cluster')).toBe('?1')
		expect(response.headers.get('content-security-policy')).toBeTruthy()
		expect(response.headers.has('cross-origin-embedder-policy')).toBe(false)
		expect(response.headers.has('strict-transport-security')).toBe(false)
	})

	it('replaces the default Content-Security-Policy wholesale when csp option is set', async () => {
		const security = createSecurity<{ identifier?: string }>({ csp: "default-src 'none'" })
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await runChain(
			[security],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(response.headers.get('content-security-policy')).toBe("default-src 'none'")
	})

	it('omits the Content-Security-Policy header entirely when csp is false', async () => {
		const security = createSecurity<{ identifier?: string }>({ csp: false })
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await runChain(
			[security],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(response.headers.has('content-security-policy')).toBe(false)
	})

	it('mints a fresh identifier by default and stashes it on state', async () => {
		const security = createSecurity<{ identifier?: string }>()
		const state: { identifier?: string } = {}
		const context = createTestContext(buildTestRequest('/'), state)
		const response = await runChain(
			[security],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(state.identifier).toBeTruthy()
		expect(response.headers.get('x-request-id')).toBe(state.identifier)
	})

	it('echoes a valid incoming request id when trust is true', async () => {
		const security = createSecurity<{ identifier?: string }>({ identifier: { trust: true } })
		const state: { identifier?: string } = {}
		const request = buildTestRequest('/', { headers: { 'x-request-id': 'req_abc-123' } })
		const context = createTestContext(request, state)
		const response = await runChain([security], createEchoTerminal(), request, context)
		expect(state.identifier).toBe('req_abc-123')
		expect(response.headers.get('x-request-id')).toBe('req_abc-123')
	})

	it('regenerates an invalid incoming id failing isValidRequestId rather than echoing it', async () => {
		const security = createSecurity<{ identifier?: string }>({ identifier: { trust: true } })
		const state: { identifier?: string } = {}
		const request = buildTestRequest('/', {
			headers: { 'x-request-id': 'bad header with spaces!' },
		})
		const context = createTestContext(request, state)
		await runChain([security], createEchoTerminal(), request, context)
		expect(state.identifier).not.toBe('bad header with spaces!')
	})

	it('replaces any incoming id with a fresh mint when trust is false by default', async () => {
		const security = createSecurity<{ identifier?: string }>()
		const state: { identifier?: string } = {}
		const request = buildTestRequest('/', { headers: { 'x-request-id': 'req_abc-123' } })
		const context = createTestContext(request, state)
		await runChain([security], createEchoTerminal(), request, context)
		expect(state.identifier).not.toBe('req_abc-123')
	})

	it('disables request id minting entirely when identifier is false', async () => {
		const security = createSecurity<{ identifier?: string }>({ identifier: false })
		const state: { identifier?: string } = {}
		const context = createTestContext(buildTestRequest('/'), state)
		const response = await runChain(
			[security],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(state.identifier).toBeUndefined()
		expect(response.headers.has('x-request-id')).toBe(false)
	})

	it('coep/hsts are opt-in: true uses the secure default, a string overrides, omitted stays off', async () => {
		const security = createSecurity<{ identifier?: string }>({ coep: true, hsts: 'max-age=1' })
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await runChain(
			[security],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(response.headers.get('cross-origin-embedder-policy')).toBe('require-corp')
		expect(response.headers.get('strict-transport-security')).toBe('max-age=1')
	})
})

// ── createCORS ────────────────────────────────────────────────────────────

describe('createCORS', () => {
	it('sets Access-Control-Allow-Origin to * without Vary for wildcard origin', async () => {
		const cors = createCORS()
		const request = buildTestRequest('/', { headers: { origin: 'https://app.example' } })
		const context = createTestContext(request, {})
		const response = await runChain([cors], createEchoTerminal(), request, context)
		expect(response.headers.get('access-control-allow-origin')).toBe('*')
		expect(response.headers.has('vary')).toBe(false)
	})

	it('reflects a matching request Origin and merges Vary Origin in list origin mode', async () => {
		const cors = createCORS({ origin: ['https://app.example'] })
		const request = buildTestRequest('/', { headers: { origin: 'https://app.example' } })
		const context = createTestContext(request, {})
		const response = await runChain([cors], createEchoTerminal(), request, context)
		expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example')
		expect(response.headers.get('vary')).toBe('Origin')
	})

	it('merges Vary Origin onto disallowed or missing Origin responses without allow-origin', async () => {
		const cors = createCORS({ origin: ['https://app.example'] })
		const foreign = buildTestRequest('/', { headers: { origin: 'https://other.example' } })
		const absent = buildTestRequest('/')
		const responses = await Promise.all(
			[foreign, absent].map((request) =>
				runChain(
					[cors],
					async () => new Response('page', { headers: { vary: 'Accept-Language' } }),
					request,
					createTestContext(request, {}),
				),
			),
		)
		expect(
			responses.map((response) => ({
				vary: response.headers.get('vary'),
				origin: response.headers.has('access-control-allow-origin'),
			})),
		).toEqual([
			{ vary: 'Accept-Language, Origin', origin: false },
			{ vary: 'Accept-Language, Origin', origin: false },
		])
	})

	it('answers a preflight from an allowed origin with Vary Origin and CORS headers', async () => {
		const cors = createCORS({ origin: ['https://app.example'] })
		const request = buildTestRequest('/', {
			method: 'OPTIONS',
			headers: { origin: 'https://app.example', 'access-control-request-method': 'POST' },
		})
		const response = await runChain(
			[cors],
			createEchoTerminal(),
			request,
			createTestContext(request, {}),
		)
		expect(response.status).toBe(204)
		expect(response.headers.get('vary')).toBe('Origin')
		expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example')
		expect(response.headers.has('access-control-allow-methods')).toBe(true)
		expect(response.headers.has('access-control-allow-headers')).toBe(true)
	})

	it('answers a disallowed or originless preflight with 204, Vary Origin, and no CORS headers', async () => {
		const cors = createCORS({ origin: ['https://app.example'] })
		const terminal = createRecordingTerminal()
		const requests = [
			{ origin: 'https://other.example', 'access-control-request-method': 'POST' },
			{ 'access-control-request-method': 'POST' },
		].map((headers) => buildTestRequest('/', { method: 'OPTIONS', headers }))
		const responses = await Promise.all(
			requests.map((request) =>
				runChain([cors], terminal.handler, request, createTestContext(request, {})),
			),
		)
		expect(
			responses.map((response) => ({
				status: response.status,
				vary: response.headers.get('vary'),
				cors: [...response.headers.keys()].filter((name) => name.startsWith('access-control-')),
			})),
		).toEqual([
			{ status: 204, vary: 'Origin', cors: [] },
			{ status: 204, vary: 'Origin', cors: [] },
		])
		expect(terminal.count).toBe(0)
	})

	it('never reflects literal Origin null even when listed in the allow-list', async () => {
		const cors = createCORS({ origin: ['null'] })
		const request = buildTestRequest('/', { headers: { origin: 'null' } })
		const context = createTestContext(request, {})
		const response = await runChain([cors], createEchoTerminal(), request, context)
		expect(response.headers.has('access-control-allow-origin')).toBe(false)
	})

	it('short-circuits preflight OPTIONS with 204 and advertised methods and headers', async () => {
		const cors = createCORS({ methods: ['GET', 'POST'], headers: ['Content-Type'] })
		const request = buildTestRequest('/', {
			method: 'OPTIONS',
			headers: { origin: 'https://app.example', 'access-control-request-method': 'POST' },
		})
		const context = createTestContext(request, {})
		const terminal = createRecordingTerminal()
		const response = await runChain([cors], terminal.handler, request, context)
		expect(response.status).toBe(204)
		expect(response.headers.get('access-control-allow-methods')).toBe('GET, POST')
		expect(response.headers.get('access-control-allow-headers')).toBe('Content-Type')
		expect(terminal.count).toBe(0)
	})

	it('passes a non-preflight OPTIONS without Access-Control-Request-Method to the terminal', async () => {
		const cors = createCORS()
		const request = buildTestRequest('/', { method: 'OPTIONS' })
		const context = createTestContext(request, {})
		const terminal = createRecordingTerminal()
		await runChain([cors], terminal.handler, request, context)
		expect(terminal.count).toBe(1)
	})

	it('sets the configured fixed-string origin verbatim without Vary', async () => {
		const cors = createCORS({ origin: 'https://static.example' })

		const matching = buildTestRequest('/', { headers: { origin: 'https://static.example' } })
		const matchingResponse = await runChain(
			[cors],
			createEchoTerminal(),
			matching,
			createTestContext(matching, {}),
		)
		expect(matchingResponse.headers.get('access-control-allow-origin')).toBe(
			'https://static.example',
		)
		expect(matchingResponse.headers.has('vary')).toBe(false)

		const mismatched = buildTestRequest('/', { headers: { origin: 'https://evil.example' } })
		const mismatchedResponse = await runChain(
			[cors],
			createEchoTerminal(),
			mismatched,
			createTestContext(mismatched, {}),
		)
		expect(mismatchedResponse.headers.get('access-control-allow-origin')).toBe(
			'https://static.example',
		)
		expect(mismatchedResponse.headers.has('vary')).toBe(false)
	})
})

// ── createDeadline ────────────────────────────────────────────────────────

describe('createDeadline', () => {
	it('clears the timer and leaves a fast handler unaffected', async () => {
		const deadline = createDeadline<Record<string, never>>({ ms: 200 })
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await runChain(
			[deadline],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})

	it('triggers default 503 on a slow handler and aborts context once with the deadline reason', async () => {
		const deadline = createDeadline<Record<string, never>>({ ms: 20 })
		const reasons: unknown[] = []
		const context = createTestContext(
			buildTestRequest('/'),
			{},
			{ abort: (reason) => reasons.push(reason) },
		)
		const response = await deadline(buildTestRequest('/'), context, async () => {
			await waitForDelay(100)
			return new Response('too slow')
		})
		expect(response.status).toBe(503)
		expect(reasons).toHaveLength(1)
		expect(isTimeoutError(reasons[0])).toBe(true)
		expect(reasons[0]).toMatchObject({ name: 'TimeoutError' })
	})

	it('never aborts the context for a fast handler', async () => {
		const deadline = createDeadline<Record<string, never>>({ ms: 200 })
		const reasons: unknown[] = []
		const context = createTestContext(
			buildTestRequest('/'),
			{},
			{ abort: (reason) => reasons.push(reason) },
		)
		const next = createRecordingNext()
		await deadline(buildTestRequest('/'), context, next.next)
		expect(next.calls).toEqual([0])
		expect(reasons).toEqual([])
	})

	it('accepts a custom status', async () => {
		const deadline = createDeadline<Record<string, never>>({ ms: 20, status: 504 })
		const context = createTestContext(buildTestRequest('/'), {})
		const response = await deadline(buildTestRequest('/'), context, async () => {
			await waitForDelay(100)
			return new Response('too slow')
		})
		expect(response.status).toBe(504)
	})

	it('rejects a non-finite ms at construction', () => {
		expect(() => createDeadline({ ms: Number.NaN })).toThrow(ContractError)
	})

	it('rejects a non-positive ms at construction', () => {
		expect(() => createDeadline({ ms: 0 })).toThrow(ContractError)
		expect(() => createDeadline({ ms: -1 })).toThrow(ContractError)
	})

	it('suppresses unhandled rejections from downstream throws after the deadline wins', async () => {
		const deadline = createDeadline<Record<string, never>>({ ms: 20 })
		const context = createTestContext(buildTestRequest('/'), {})
		// `handler` is a stable reference, so `off` removes the listener `on`
		// added rather than leaking it into the rest of the run.
		const unhandled = createRecorder<[unknown]>()
		process.on('unhandledRejection', unhandled.handler)
		try {
			const response = await deadline(buildTestRequest('/'), context, async () => {
				await waitForDelay(20)
				throw new Error('downstream failed after deadline')
			})
			expect(response.status).toBe(503)
			await waitForDelay(60)
			expect(unhandled.count).toBe(0)
		} finally {
			process.off('unhandledRejection', unhandled.handler)
		}
	})

	it('clears the deadline timer when next throws synchronously', async () => {
		const deadline = createDeadline<Record<string, never>>({ ms: 50 })
		const context = createTestContext(buildTestRequest('/'), {})
		const before = process
			.getActiveResourcesInfo()
			.filter((resource) => resource === 'Timeout').length
		await expect(
			deadline(buildTestRequest('/'), context, () => {
				throw new Error('sync-boom')
			}),
		).rejects.toThrow('sync-boom')
		const after = process
			.getActiveResourcesInfo()
			.filter((resource) => resource === 'Timeout').length
		expect(after).toBe(before)
	})
})

// ── The exchange seam through a real Server ───────────────────────────────

describe('the exchange seam through a real Server', () => {
	const running: ExchangeFixtureInterface[] = []

	afterEach(async () => {
		await Promise.all(running.splice(0).map((fixture) => fixture.stop()))
	})

	const json = { 'content-type': 'application/json' }

	it('answers 200 with the parsed body when `createDeadline` precedes `createBody`', async () => {
		const fixture = await startExchange(running, [
			createDeadline<ExchangeState>({ ms: 5_000 }),
			createBody(),
		])
		const response = await fetch(`${fixture.url}/echo`, {
			method: 'POST',
			headers: json,
			body: '{"item":"lamp"}',
		})
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ body: { item: 'lamp' } })
	})

	it('answers 200 with the body when the deadline composition runs behind `createBoundary`', async () => {
		const fixture = await startExchange(running, [
			createBoundary<ExchangeState>({ expose: false }),
			createDeadline<ExchangeState>({ ms: 5_000 }),
			createBody(),
		])
		const response = await fetch(`${fixture.url}/echo`, {
			method: 'POST',
			headers: json,
			body: '{"item":"lamp"}',
		})
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ body: { item: 'lamp' } })
	})

	it('answers its status on expiry and aborts the handler request with the deadline reason', async () => {
		const fixture = await startExchange(running, [
			createDeadline<ExchangeState>({ ms: 20, status: 504 }),
		])
		const response = await fetch(`${fixture.url}/slow`)
		expect(response.status).toBe(504)
		await waitForCondition(
			'the slow route received its request',
			() => fixture.requests.length === 1,
		)
		const signal = fixture.requests[0]?.signal
		expect(signal?.aborted).toBe(true)
		expect(isTimeoutError(signal?.reason)).toBe(true)
		expect(signal?.reason).toMatchObject({ name: 'TimeoutError' })
	})

	it('resolves the client ip from the socket peer via `createForwarded` under empty state', async () => {
		const fixture = await startExchange(running, [createForwarded<ExchangeState>({ proxies: 1 })])
		const response = await fetch(`${fixture.url}/client`)
		expect(await response.text()).toBe('127.0.0.1')
	})

	it('omits Secure over a plain Server in `createSession` and `createCSRF`', async () => {
		const fixture = await startExchange(running, [
			createSession<SessionInterface, ExchangeState>({
				transport: createCookieTransport({ signer: TEST_SIGNER }),
			}),
			createCSRF<ExchangeState>({ signer: TEST_SIGNER }),
			async (_request, context, next) => {
				context.state.session?.set('mark', 'lamp')
				return next()
			},
		])
		const response = await fetch(`${fixture.url}/plain`)
		const cookies = response.headers.getSetCookie()
		expect(cookies.find((value) => value.startsWith('session='))).toBeDefined()
		expect(cookies.find((value) => value.startsWith('csrf='))).toBeDefined()
		for (const cookie of cookies) expect(cookie).not.toContain('Secure')
	})

	it('hands the terminal the server Request across every battery', async () => {
		const fixture = buildStaticFixture()
		const outer: Request[] = []
		try {
			const server = await startExchange(running, [
				async (request, _context, next) => {
					outer.push(request)
					return next()
				},
				createTelemetry<ExchangeState>({ record: () => {} }),
				createBoundary<ExchangeState>({ expose: false }),
				createSecurity<ExchangeState>(),
				createCORS<ExchangeState>({ origin: ['https://app.example'] }),
				createDeadline<ExchangeState>({ ms: 5_000 }),
				createForwarded<ExchangeState>({ proxies: 1 }),
				createETag<ExchangeState>(),
				createCompression<ExchangeState>(),
				createNodeCompression<ExchangeState>(),
				createBearer<ExchangeState>({ verify: (token) => token }),
				createLimiter<ExchangeState>({ max: 10, window: 60_000 }),
				createSession<SessionInterface, ExchangeState>({
					transport: createCookieTransport({ signer: TEST_SIGNER }),
				}),
				createCSRF<ExchangeState>({ signer: TEST_SIGNER }),
				createBody(),
				createMultipart<ExchangeState>(),
				createStatic<ExchangeState>({ root: fixture.scratch.path, prefix: '/static' }),
				createAssets<ExchangeState>({ source: createAssetSource(new Map()).source }),
			])
			const response = await fetch(`${server.url}/plain`, {
				headers: { authorization: 'Bearer token-1', origin: 'https://app.example' },
			})
			expect(response.status).toBe(200)
			expect(await response.text()).toBe('plain')
			expect(server.requests).toHaveLength(1)
			expect(outer).toHaveLength(1)
			expect(server.requests[0]).toBe(outer[0])
		} finally {
			fixture.scratch.destroy()
		}
	})
})

// ── createForwarded ───────────────────────────────────────────────────────

describe('createForwarded', () => {
	it('resolves the hop appended by one proxy', async () => {
		const forwarded = createForwarded<ClientState>({ proxies: 1 })
		const request = buildTestRequest('/', {
			headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' },
		})
		const state: ClientState = {}
		const context = createTestContext(request, state, {
			connection: { ip: '10.0.0.2', encrypted: false },
		})
		await runChain([forwarded], createEchoTerminal(), request, context)
		expect(state.client?.ip).toBe('10.0.0.1')
	})

	it('walks left from a trusted socket peer to the first untrusted hop', async () => {
		const forwarded = createForwarded<ClientState>({ trusted: ['10.0.0.0/8'] })
		const request = buildTestRequest('/', {
			headers: { 'x-forwarded-for': '198.51.100.66, 203.0.113.7, 10.0.0.1' },
		})
		const state: ClientState = {}
		const context = createTestContext(request, state, {
			connection: { ip: '10.0.0.2', encrypted: false },
		})
		await runChain([forwarded], createEchoTerminal(), request, context)
		expect(state.client?.ip).toBe('203.0.113.7')
	})

	it('resolves an untrusted socket peer even when naming a trusted hop', async () => {
		const forwarded = createForwarded<ClientState>({ trusted: ['10.0.0.0/8'] })
		const request = buildTestRequest('/', {
			headers: { 'x-forwarded-for': '198.51.100.66, 10.0.0.1' },
		})
		const state: ClientState = {}
		const context = createTestContext(request, state, {
			connection: { ip: '192.0.2.55', encrypted: false },
		})
		await runChain([forwarded], createEchoTerminal(), request, context)
		expect(state.client?.ip).toBe('192.0.2.55')
	})

	it('walks past an IPv4-mapped socket peer reported by a dual-stack listener', async () => {
		const forwarded = createForwarded<ClientState>({ trusted: ['10.0.0.0/8'] })
		const request = buildTestRequest('/', {
			headers: { 'x-forwarded-for': '198.51.100.66, 203.0.113.9, 10.0.0.5' },
		})
		const state: ClientState = {}
		const context = createTestContext(request, state, {
			connection: { ip: '::ffff:10.0.0.6', encrypted: false },
		})
		await runChain([forwarded], createEchoTerminal(), request, context)
		expect(state.client?.ip).toBe('203.0.113.9')
	})

	it('reads no Forwarded header: a Forwarded hop alone resolves the socket peer', async () => {
		const forwarded = createForwarded<ClientState>({ proxies: 1 })
		const request = buildTestRequest('/', { headers: { forwarded: 'for=198.51.100.66' } })
		const state: ClientState = {}
		const context = createTestContext(request, state, {
			connection: { ip: '10.0.0.2', encrypted: false },
		})
		await runChain([forwarded], createEchoTerminal(), request, context)
		expect(state.client?.ip).toBe('10.0.0.2')
	})

	it('requires exactly one of proxies/trusted at construction', () => {
		expect(() => createForwarded({ proxies: 1, trusted: ['10.0.0.0/8'] })).toThrow(ContractError)
	})

	it('rejects a non-positive-integer proxies at construction (proxies:0 would trust zero hops, letting an attacker-controlled rightmost hop resolve as the client)', () => {
		expect(() => createForwarded({ proxies: 0 })).toThrow(ContractError)
		expect(() => createForwarded({ proxies: 1.5 })).toThrow(ContractError)
		expect(() => createForwarded({ proxies: -1 })).toThrow(ContractError)
	})

	it('never resolves a client-supplied hop ahead of the hop appended by one proxy', async () => {
		const forwarded = createForwarded<ClientState>({ proxies: 1 })
		const request = buildTestRequest('/', {
			headers: { 'x-forwarded-for': '198.51.100.66, 203.0.113.7, 10.0.0.1' },
		})
		const state: ClientState = {}
		const context = createTestContext(request, state, {
			connection: { ip: '10.0.0.2', encrypted: false },
		})
		await runChain([forwarded], createEchoTerminal(), request, context)
		expect(state.client?.ip).toBe('10.0.0.1')
	})

	it('resolves the socket peer when proxies count exceeds the header hops', async () => {
		const forwarded = createForwarded<ClientState>({ proxies: 2 })
		const request = buildTestRequest('/', { headers: { 'x-forwarded-for': '198.51.100.66' } })
		const state: ClientState = {}
		const context = createTestContext(request, state, {
			connection: { ip: '10.0.0.2', encrypted: false },
		})
		await runChain([forwarded], createEchoTerminal(), request, context)
		expect(state.client?.ip).toBe('10.0.0.2')
	})

	it('falls back to the connection ip when no forwarded hop qualifies', async () => {
		const forwarded = createForwarded<ClientState>({ proxies: 1 })
		const request = buildTestRequest('/')
		const state: ClientState = {}
		const context = createTestContext(request, state, {
			connection: { ip: '198.51.100.9', encrypted: false },
		})
		await runChain([forwarded], createEchoTerminal(), request, context)
		expect(state.client?.ip).toBe('198.51.100.9')
	})
})

// ── createETag ────────────────────────────────────────────────────────────

describe('createETag', () => {
	it('mints a weak ETag by default', async () => {
		const etag = createETag<Record<string, never>>()
		const request = buildTestRequest('/')
		const context = createTestContext(request, {})
		const response = await runChain(
			[etag],
			async () => new Response('body content'),
			request,
			context,
		)
		const header = response.headers.get('etag')
		expect(header).not.toBeNull()
		expect(header?.startsWith('W/"')).toBe(true)
	})

	it('mints a strong ETag when weak: false', async () => {
		const etag = createETag<Record<string, never>>({ weak: false })
		const request = buildTestRequest('/')
		const context = createTestContext(request, {})
		const response = await runChain(
			[etag],
			async () => new Response('body content'),
			request,
			context,
		)
		expect(response.headers.get('etag')?.startsWith('W/')).toBe(false)
	})

	it('states the buffered body length on its 304 when the downstream declares a stale one', async () => {
		const etag = createETag<Record<string, never>>({ weak: false })
		const first = buildTestRequest('/')
		const known = await runChain(
			[etag],
			async () =>
				new Response('x'.repeat(5000), {
					headers: { 'content-type': 'text/plain', 'content-length': '12' },
				}),
			first,
			createTestContext(first, {}),
		)
		const again = buildTestRequest('/', {
			headers: { 'if-none-match': known.headers.get('etag') ?? '' },
		})
		const revalidated = await runChain(
			[etag],
			async () =>
				new Response('x'.repeat(5000), {
					headers: { 'content-type': 'text/plain', 'content-length': '12' },
				}),
			again,
			createTestContext(again, {}),
		)
		expect([revalidated.status, revalidated.headers.get('content-length')]).toEqual([304, '5000'])
	})

	it('returns 304 without a body when If-None-Match matches a single value', async () => {
		const etag = createETag<Record<string, never>>()
		const first = await runChain(
			[etag],
			async () => new Response('body content'),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const known = first.headers.get('etag')
		expect(known).not.toBeNull()
		const request = buildTestRequest('/', { headers: { 'if-none-match': known ?? '' } })
		const context = createTestContext(request, {})
		const response = await runChain(
			[etag],
			async () => new Response('body content'),
			request,
			context,
		)
		expect(response.status).toBe(304)
		expect(await response.text()).toBe('')
	})

	it('carries ETag and buffered body Content-Length on the 304 response', async () => {
		const etag = createETag<Record<string, never>>()
		const first = await runChain(
			[etag],
			async () => new Response('body content'),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const known = first.headers.get('etag')
		expect(known).not.toBeNull()
		const request = buildTestRequest('/', { headers: { 'if-none-match': known ?? '' } })
		const context = createTestContext(request, {})
		const response = await runChain(
			[etag],
			async () => new Response('body content', { headers: { 'content-length': '12' } }),
			request,
			context,
		)
		expect(response.status).toBe(304)
		expect(response.headers.get('etag')).toBe(known)
		expect(response.headers.get('content-length')).toBe('12')
	})

	it('short-circuits with 304 when If-None-Match holds a list or *', async () => {
		const etag = createETag<Record<string, never>>()
		const first = await runChain(
			[etag],
			async () => new Response('body content'),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const known = first.headers.get('etag')
		const listRequest = buildTestRequest('/', {
			headers: { 'if-none-match': `"other", ${known ?? ''}` },
		})
		const listResponse = await runChain(
			[etag],
			async () => new Response('body content'),
			listRequest,
			createTestContext(listRequest, {}),
		)
		expect(listResponse.status).toBe(304)

		const starRequest = buildTestRequest('/', { headers: { 'if-none-match': '*' } })
		const starResponse = await runChain(
			[etag],
			async () => new Response('body content'),
			starRequest,
			createTestContext(starRequest, {}),
		)
		expect(starResponse.status).toBe(304)
	})

	it('respects an existing ETag on the response without overwriting it', async () => {
		const etag = createETag<Record<string, never>>()
		const request = buildTestRequest('/')
		const context = createTestContext(request, {})
		const response = await runChain(
			[etag],
			async () => new Response('body content', { headers: { etag: '"preset"' } }),
			request,
			context,
		)
		expect(response.headers.get('etag')).toBe('"preset"')
	})

	it('leaves a non-GET or non-200 response untouched', async () => {
		const etag = createETag<Record<string, never>>()
		const postRequest = buildTestRequest('/', { method: 'POST' })
		const postResponse = await runChain(
			[etag],
			async () => new Response('body content'),
			postRequest,
			createTestContext(postRequest, {}),
		)
		expect(postResponse.headers.has('etag')).toBe(false)

		const errorRequest = buildTestRequest('/')
		const errorResponse = await runChain(
			[etag],
			async () => new Response('nope', { status: 404 }),
			errorRequest,
			createTestContext(errorRequest, {}),
		)
		expect(errorResponse.headers.has('etag')).toBe(false)
	})
})

// ── createBearer ──────────────────────────────────────────────────────────

describe('createBearer', () => {
	it('answers a 401 challenge when Authorization is missing without running handler', async () => {
		const bearer = createBearer<BearerState>({
			verify: () => 'user-1',
			challenge: { realm: 'taverna' },
		})
		const next = createRecordingNext()
		const request = buildTestRequest('/')
		const response = await bearer(request, createTestContext(request, {}), next.next)
		expect(response.status).toBe(401)
		expect(await response.text()).toBe('missing token')
		expect(response.headers.get('www-authenticate')).toBe('Bearer realm="taverna"')
		expect(response.headers.get('www-authenticate')).not.toContain('error')
		expect(next.count).toBe(0)
	})

	it('answers the missing-token challenge on a non-matching scheme', async () => {
		const bearer = createBearer<BearerState>({
			verify: () => 'user-1',
			challenge: { realm: 'taverna' },
		})
		const next = createRecordingNext()
		const request = buildTestRequest('/', { headers: { authorization: 'Basic dXNlcjpwYXNz' } })
		const response = await bearer(request, createTestContext(request, {}), next.next)
		expect(response.status).toBe(401)
		expect(await response.text()).toBe('missing token')
		expect(response.headers.get('www-authenticate')).toBe('Bearer realm="taverna"')
		expect(next.count).toBe(0)
	})

	it('answers the missing-token challenge on a bare scheme without calling verify', async () => {
		const calls = createRecorder<[string, Request]>()
		const bearer = createBearer<BearerState>({
			verify: (token, request) => {
				calls.handler(token, request)
				return 'user-1'
			},
			challenge: { realm: 'taverna' },
		})
		const next = createRecordingNext()
		const request = buildTestRequest('/', { headers: { authorization: 'Bearer ' } })
		const response = await bearer(request, createTestContext(request, {}), next.next)
		expect(response.status).toBe(401)
		expect(await response.text()).toBe('missing token')
		expect(response.headers.get('www-authenticate')).toBe('Bearer realm="taverna"')
		expect(calls.count).toBe(0)
		expect(next.count).toBe(0)
	})

	it('answers the missing-token challenge on an empty header when scheme is empty without calling verify', async () => {
		const calls = createRecorder<[string, Request]>()
		const bearer = createBearer<BearerState>({
			verify: (token, request) => {
				calls.handler(token, request)
				return 'user-1'
			},
			scheme: '',
		})
		const next = createRecordingNext()
		const request = buildTestRequest('/', { headers: { authorization: '' } })
		expect(request.headers.get('authorization')).toBe('')
		const response = await bearer(request, createTestContext(request, {}), next.next)
		expect(response.status).toBe(401)
		expect(await response.text()).toBe('missing token')
		expect(response.headers.get('www-authenticate')).toBe('Bearer')
		expect(calls.count).toBe(0)
		expect(next.count).toBe(0)
	})

	it('answers an invalid_token challenge when verify resolves undefined without running handler', async () => {
		const bearer = createBearer<BearerState>({
			verify: () => undefined,
			challenge: { realm: 'taverna' },
		})
		const next = createRecordingNext()
		const request = buildTestRequest('/', { headers: { authorization: 'Bearer abc' } })
		const response = await bearer(request, createTestContext(request, {}), next.next)
		expect(response.status).toBe(401)
		expect(await response.text()).toBe('invalid token')
		expect(response.headers.get('www-authenticate')).toBe(
			'Bearer realm="taverna", error="invalid_token"',
		)
		expect(next.count).toBe(0)
	})

	it('rethrows a synchronous throw from verify without running the handler', async () => {
		const failure = new Error('verifier is down')
		const bearer = createBearer<BearerState>({
			verify: () => {
				throw failure
			},
		})
		const next = createRecordingNext()
		const request = buildTestRequest('/', { headers: { authorization: 'Bearer abc' } })
		await expect(bearer(request, createTestContext(request, {}), next.next)).rejects.toBe(failure)
		expect(next.count).toBe(0)
	})

	it('propagates a rejection from verify', async () => {
		const failure = new Error('verifier rejected')
		const bearer = createBearer<BearerState>({ verify: () => Promise.reject(failure) })
		const next = createRecordingNext()
		const request = buildTestRequest('/', { headers: { authorization: 'Bearer abc' } })
		await expect(bearer(request, createTestContext(request, {}), next.next)).rejects.toBe(failure)
		expect(next.count).toBe(0)
	})

	it('stashes an object credential on state.token and calls next once', async () => {
		const credential = { subject: 'user-1', scope: 'read' }
		const bearer = createBearer<BearerState<typeof credential>, typeof credential>({
			verify: () => credential,
		})
		const state: BearerState<typeof credential> = {}
		const next = createRecordingNext()
		const request = buildTestRequest('/', { headers: { authorization: 'Bearer abc' } })
		const response = await bearer(request, createTestContext(request, state), next.next)
		expect(response.status).toBe(200)
		expect(state.token).toBe(credential)
		expect(next.count).toBe(1)
	})

	it('passes the extracted token and the same Request object to verify', async () => {
		const calls = createRecorder<[string, Request]>()
		const bearer = createBearer<BearerState>({
			verify: (token, request) => {
				calls.handler(token, request)
				return 'user-1'
			},
		})
		const request = buildTestRequest('/', { headers: { authorization: 'Bearer abc.def' } })
		await bearer(request, createTestContext(request, {}), createRecordingNext().next)
		expect(calls.count).toBe(1)
		expect(calls.calls[0]?.[0]).toBe('abc.def')
		expect(calls.calls[0]?.[1]).toBe(request)
	})

	it('admits the request when synchronous verify returns a credential', async () => {
		const bearer = createBearer<BearerState>({ verify: (token) => `sync:${token}` })
		const state: BearerState = {}
		const request = buildTestRequest('/', { headers: { authorization: 'Bearer abc' } })
		const response = await runChain(
			[bearer],
			createEchoTerminal(),
			request,
			createTestContext(request, state),
		)
		expect(await response.text()).toBe(ECHO_MARKER)
		expect(state.token).toBe('sync:abc')
	})

	it('stashes a valid HMAC token on state and continues the chain', async () => {
		const token = await signToken('user-1', { signer: TEST_SIGNER })
		const bearer = createBearer<BearerState>({ verify: (value) => verifyToken(value, TEST_SIGNER) })
		const state: BearerState = {}
		const request = buildTestRequest('/', { headers: { authorization: `Bearer ${token}` } })
		const context = createTestContext(request, state)
		const response = await runChain([bearer], createEchoTerminal(), request, context)
		expect(await response.text()).toBe(ECHO_MARKER)
		expect(state.token).toBe('user-1')
	})

	it('answers 401 when the HMAC token is missing', async () => {
		const bearer = createBearer<BearerState>({ verify: (value) => verifyToken(value, TEST_SIGNER) })
		const request = buildTestRequest('/')
		const response = await bearer(
			request,
			createTestContext(request, {}),
			createRecordingNext().next,
		)
		expect(response.status).toBe(401)
		expect(await response.text()).toBe('missing token')
	})

	it('answers 401 when the HMAC token is tampered', async () => {
		const token = await signToken('user-1', { signer: TEST_SIGNER })
		const bearer = createBearer<BearerState>({ verify: (value) => verifyToken(value, TEST_SIGNER) })
		const next = createRecordingNext()
		const request = buildTestRequest('/', { headers: { authorization: `Bearer ${token}xx` } })
		const response = await bearer(request, createTestContext(request, {}), next.next)
		expect(response.status).toBe(401)
		expect(await response.text()).toBe('invalid token')
		expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"')
		expect(next.count).toBe(0)
	})

	it('answers 401 when the HMAC token is expired', async () => {
		const token = await signToken('user-1', { signer: TEST_SIGNER, ttl: 1 })
		await waitForDelay(20)
		const bearer = createBearer<BearerState>({ verify: (value) => verifyToken(value, TEST_SIGNER) })
		const next = createRecordingNext()
		const request = buildTestRequest('/', { headers: { authorization: `Bearer ${token}` } })
		const response = await bearer(request, createTestContext(request, {}), next.next)
		expect(response.status).toBe(401)
		expect(await response.text()).toBe('invalid token')
		expect(next.count).toBe(0)
	})

	it('verifies a token signed with an older secret against a rotation list', async () => {
		const oldToken = await signToken('user-1', { signer: createSigner('old-secret') })
		const rotation = createSigner(['new-secret', 'old-secret'])
		const bearer = createBearer<BearerState>({
			verify: (value) => verifyToken(value, rotation),
		})
		const state: BearerState = {}
		const request = buildTestRequest('/', { headers: { authorization: `Bearer ${oldToken}` } })
		const context = createTestContext(request, state)
		await runChain([bearer], createEchoTerminal(), request, context)
		expect(state.token).toBe('user-1')
	})

	it('matches the HMAC scheme prefix case-insensitively', async () => {
		const token = await signToken('user-1', { signer: TEST_SIGNER })
		const bearer = createBearer<BearerState>({ verify: (value) => verifyToken(value, TEST_SIGNER) })
		const state: BearerState = {}
		const request = buildTestRequest('/', { headers: { authorization: `bearer ${token}` } })
		const context = createTestContext(request, state)
		await runChain([bearer], createEchoTerminal(), request, context)
		expect(state.token).toBe('user-1')
	})

	it('treats the whole header value as the raw HMAC token when scheme is empty', async () => {
		const token = await signToken('user-1', { signer: TEST_SIGNER })
		const bearer = createBearer<BearerState>({
			verify: (value) => verifyToken(value, TEST_SIGNER),
			scheme: '',
		})
		const state: BearerState = {}
		const request = buildTestRequest('/', { headers: { authorization: token } })
		const context = createTestContext(request, state)
		await runChain([bearer], createEchoTerminal(), request, context)
		expect(state.token).toBe('user-1')
	})

	it('answers a challenge naming Bearer when scheme is empty and header is missing', async () => {
		const bearer = createBearer<BearerState>({ verify: () => 'user-1', scheme: '' })
		const request = buildTestRequest('/')
		const response = await bearer(
			request,
			createTestContext(request, {}),
			createRecordingNext().next,
		)
		expect(response.headers.get('www-authenticate')).toBe('Bearer')
	})

	it('answers a challenge naming Token when scheme is Token', async () => {
		const bearer = createBearer<BearerState>({ verify: () => undefined, scheme: 'Token' })
		const missing = buildTestRequest('/')
		const invalid = buildTestRequest('/', { headers: { authorization: 'Token abc' } })
		const first = await bearer(missing, createTestContext(missing, {}), createRecordingNext().next)
		const second = await bearer(invalid, createTestContext(invalid, {}), createRecordingNext().next)
		expect(first.headers.get('www-authenticate')).toBe('Token')
		expect(second.headers.get('www-authenticate')).toBe('Token error="invalid_token"')
	})

	it('answers exactly Bearer when no challenge is given and header is missing', async () => {
		const bearer = createBearer<BearerState>({ verify: () => 'user-1' })
		const request = buildTestRequest('/')
		const response = await bearer(
			request,
			createTestContext(request, {}),
			createRecordingNext().next,
		)
		expect(response.headers.get('www-authenticate')).toBe('Bearer')
	})

	it('refuses a missing or non-function verify at construction', () => {
		const missing: BearerOptions = JSON.parse('{}')
		const text: BearerOptions = JSON.parse('{"verify":"not-a-function"}')
		expect(() => createBearer(missing)).toThrow(ContractError)
		expect(() => createBearer(text)).toThrow(ContractError)
	})

	it('refuses a non-string header or scheme at construction', () => {
		// JSON.parse supplies the malformed member, absorbed by the annotated binding.
		const header: BearerOptions = Object.assign({ verify: () => 'x' }, JSON.parse('{"header":1}'))
		const scheme: BearerOptions = Object.assign({ verify: () => 'x' }, JSON.parse('{"scheme":1}'))
		expect(() => createBearer(header)).toThrow(ContractError)
		expect(() => createBearer(scheme)).toThrow(ContractError)
	})

	it('refuses a challenge that is not a record of string values at construction', () => {
		const number: BearerOptions = Object.assign(
			{ verify: () => 'x' },
			JSON.parse('{"challenge":{"realm":1}}'),
		)
		const list: BearerOptions = Object.assign(
			{ verify: () => 'x' },
			JSON.parse('{"challenge":["realm"]}'),
		)
		expect(() => createBearer(number)).toThrow(ContractError)
		expect(() => createBearer(list)).toThrow(ContractError)
	})

	it('refuses a challenge that names error in any case, because the battery owns it', () => {
		expect(() => createBearer({ verify: () => 'x', challenge: { error: 'x' } })).toThrow(
			ContractError,
		)
		expect(() => createBearer({ verify: () => 'x', challenge: { Error: 'x' } })).toThrow(
			ContractError,
		)
	})

	it('refuses a challenge name that is not a token at construction', () => {
		expect(() => createBearer({ verify: () => 'x', challenge: { 'two words': 'x' } })).toThrow(
			ContractError,
		)
	})

	it('refuses a challenge value holding a quote, a backslash, a CR, or an LF at construction', () => {
		for (const value of ['a"b', 'a\\b', 'a\rb', 'a\nb']) {
			expect(() => createBearer({ verify: () => 'x', challenge: { realm: value } })).toThrow(
				ContractError,
			)
		}
	})
})

// ── createLimiter ─────────────────────────────────────────────────────────

describe('createLimiter', () => {
	it('admits exactly max requests then 429s with Retry-After >= 1', async () => {
		const clock = createManualClock()
		const limiter = createLimiter<BearerState & ClientState>({
			max: 2,
			window: 1_000,
			clock: clock.clock,
		})
		const state: BearerState & ClientState = { client: { ip: '203.0.113.1' } }
		const context = createTestContext(buildTestRequest('/'), state)
		const first = await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		const second = await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		const third = await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		expect(first.status).toBe(200)
		expect(second.status).toBe(200)
		expect(third.status).toBe(429)
		const retryAfter = Number(third.headers.get('retry-after'))
		expect(retryAfter).toBeGreaterThanOrEqual(1)
	})

	it('rolls the window lazily once the clock passes resetAt', async () => {
		const clock = createManualClock()
		const limiter = createLimiter<BearerState & ClientState>({
			max: 1,
			window: 1_000,
			clock: clock.clock,
		})
		const state: BearerState & ClientState = { client: { ip: '203.0.113.1' } }
		const context = createTestContext(buildTestRequest('/'), state)
		const first = await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		const blocked = await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		clock.advance(1_000)
		const afterRoll = await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			context,
		)
		expect(first.status).toBe(200)
		expect(blocked.status).toBe(429)
		expect(afterRoll.status).toBe(200)
	})

	it('isolates buckets per key, including the token: vs ip: idiom', async () => {
		const clock = createManualClock()
		const limiter = createLimiter<BearerState & ClientState>({
			max: 1,
			window: 1_000,
			clock: clock.clock,
		})
		const tokenState: BearerState & ClientState = { token: 'abc' }
		const ipState: BearerState & ClientState = { client: { ip: '203.0.113.1' } }
		const tokenContext = createTestContext(buildTestRequest('/'), tokenState)
		const ipContext = createTestContext(buildTestRequest('/'), ipState)
		const tokenResponse1 = await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			tokenContext,
		)
		const ipResponse1 = await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			ipContext,
		)
		expect(tokenResponse1.status).toBe(200)
		expect(ipResponse1.status).toBe(200)
	})

	it('collapses an IPv6 client address to its /64 network for the bucket key', async () => {
		const clock = createManualClock()
		const limiter = createLimiter<BearerState & ClientState>({
			max: 1,
			window: 1_000,
			clock: clock.clock,
		})
		const stateA: BearerState & ClientState = {
			client: { ip: '2001:db8:1:2:dead:beef:0:9' },
		}
		const stateB: BearerState & ClientState = {
			client: { ip: '2001:db8:1:2:aaaa:bbbb:0:1' },
		}
		const first = await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateA),
		)
		const second = await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateB),
		)
		expect(first.status).toBe(200)
		expect(second.status).toBe(429)
	})

	it('evicts by access recency rather than insertion order under true LRU', async () => {
		const clock = createManualClock()
		const limiter = createLimiter<BearerState & ClientState>({
			max: 1,
			window: 1_000,
			capacity: 2,
			clock: clock.clock,
		})
		const stateA: BearerState & ClientState = { client: { ip: '203.0.113.1' } }
		const stateB: BearerState & ClientState = { client: { ip: '203.0.113.2' } }
		const stateC: BearerState & ClientState = { client: { ip: '203.0.113.3' } }
		// Insert A then B (buckets: A, B — both exhausted at max:1).
		await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateA),
		)
		await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateB),
		)
		// Re-access A — under FIFO this would not matter, but true LRU moves A to
		// the most-recently-used position, leaving B as the least-recently-used.
		await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateA),
		)
		// Inserting a brand-new key C exceeds capacity 2 — evicts the LRU entry, B.
		await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateC),
		)
		// A's bucket survived (still exhausted from its earlier requests) —
		// FIFO would instead have evicted A here, admitting it fresh.
		const retryA = await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateA),
		)
		expect(retryA.status).toBe(429)
		// B's bucket was evicted, so it is re-admitted fresh.
		const retryB = await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateB),
		)
		expect(retryB.status).toBe(200)
	})

	it('invokes evict with the evicted bucket key', async () => {
		const clock = createManualClock()
		const evicted: string[] = []
		const limiter = createLimiter<BearerState & ClientState>({
			max: 1,
			window: 1_000,
			capacity: 1,
			clock: clock.clock,
			evict: (key) => evicted.push(key),
		})
		const stateA: BearerState & ClientState = { client: { ip: '203.0.113.1' } }
		const stateB: BearerState & ClientState = { client: { ip: '203.0.113.2' } }
		await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateA),
		)
		await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateB),
		)
		expect(evicted).toEqual(['ip:203.0.113.1'])
	})

	it('honors a custom key function', async () => {
		const clock = createManualClock()
		const limiter = createLimiter<BearerState & ClientState>({
			max: 1,
			window: 1_000,
			clock: clock.clock,
			key: () => 'fixed-key',
		})
		const stateA: BearerState & ClientState = { client: { ip: '203.0.113.1' } }
		const stateB: BearerState & ClientState = { client: { ip: '203.0.113.2' } }
		const first = await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateA),
		)
		const second = await runChain(
			[limiter],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), stateB),
		)
		expect(first.status).toBe(200)
		expect(second.status).toBe(429)
	})

	it('honors a custom message on the 429 body', async () => {
		const clock = createManualClock()
		const limiter = createLimiter<BearerState & ClientState>({
			max: 1,
			window: 1_000,
			clock: clock.clock,
			message: 'slow down',
		})
		const state: BearerState & ClientState = { client: { ip: '203.0.113.1' } }
		const context = createTestContext(buildTestRequest('/'), state)
		await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		const second = await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		expect(second.status).toBe(429)
		expect(await second.text()).toBe('slow down')
	})

	it('rejects malformed construction options with a ContractError', () => {
		expect(() => createLimiter({ max: 0, window: 1_000 })).toThrow(ContractError)
		expect(() => createLimiter({ max: 1.5, window: 1_000 })).toThrow(ContractError)
		expect(() => createLimiter({ max: 1, window: 0 })).toThrow(ContractError)
		expect(() => createLimiter({ max: 1, window: 1_000, capacity: 0 })).toThrow(ContractError)
		expect(() => createLimiter({ max: 1, window: 1_000, capacity: 1.5 })).toThrow(ContractError)
	})

	it('emits the exact RateLimit/RateLimit-Policy wire shape when policy: true', async () => {
		const clock = createManualClock()
		const limiter = createLimiter<BearerState & ClientState>({
			max: 3,
			window: 60_000,
			policy: true,
			clock: clock.clock,
		})
		const state: BearerState & ClientState = { client: { ip: '203.0.113.1' } }
		const context = createTestContext(buildTestRequest('/'), state)
		await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		const fourth = await runChain([limiter], createEchoTerminal(), buildTestRequest('/'), context)
		expect(fourth.status).toBe(429)
		expect(fourth.headers.get('ratelimit')).toBe('"default";r=0;t=60')
		expect(fourth.headers.get('ratelimit-policy')).toBe('"default";q=3;w=60')
	})
})

// ── createBody ────────────────────────────────────────────────────────────

describe('createBody', () => {
	it('reads the body eagerly before the handler runs', async () => {
		const body = createBody<Record<string, never>>()
		const request = buildTestRequest('/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{"a":1}',
		})
		const context = createTestContext(request, {})
		const sawBody = new MiddlewareValue<unknown>(undefined)
		await runChain(
			[body],
			async (_request, requestContext) => {
				sawBody.value = await requestContext.body()
				return new Response()
			},
			request,
			context,
		)
		expect(sawBody.value).toEqual({ a: 1 })
	})

	it('stashes the parsed body onto state.body', async () => {
		const body = createBody<BodyState>()
		const request = buildTestRequest('/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{"a":1}',
		})
		const state: BodyState = {}
		const context = createTestContext(request, state)
		await runChain([body], createEchoTerminal(), request, context)
		expect(context.state.body).toEqual({ a: 1 })
	})

	it('still throws HTTPError 400 on invalid declared JSON after stashing undefined', async () => {
		const body = createBody<BodyState>()
		const request = buildTestRequest('/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '',
		})
		const state: BodyState = {}
		const context = createTestContext(request, state)
		await expect(body(request, context, async () => new Response())).rejects.toMatchObject({
			status: 400,
		})
		expect(context.state.body).toBeUndefined()
	})

	it('throws HTTPError 400 when application/json body resolves undefined (invalid JSON)', async () => {
		const body = createBody<Record<string, never>>()
		const request = buildTestRequest('/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '',
		})
		const context = createTestContext(request, {})
		await expect(body(request, context, async () => new Response())).rejects.toMatchObject({
			status: 400,
		})
	})

	it('propagates a ContentTooLargeError as a 413 through the chain', async () => {
		const body = createBody<Record<string, never>>()
		const oversized = 'x'.repeat(2_000_000)
		const request = new Request('http://test.local/', { method: 'POST', body: oversized })
		const context = createOversizedContext(request)
		await expect(body(request, context, async () => new Response())).rejects.toBeInstanceOf(
			ContentTooLargeError,
		)
	})
})

// ── createSession ─────────────────────────────────────────────────────────

describe('createSession', () => {
	it('mints a fresh session for a request with no credential and stores nothing when the handler writes nothing', async () => {
		const transport = createTestTransport()
		const count = new MiddlewareValue(0)
		const memory = createInMemorySessionStore<SessionInterface>()
		const session = createSession<SessionInterface, SessionState>({
			transport,
			store: createCountedStore(memory, count),
		})
		const request = buildTestRequest('/')
		const state: SessionState = {}
		const response = await runChain(
			[session],
			createEchoTerminal(),
			request,
			createTestContext(request, state),
		)
		expect(state.session).toBeDefined()
		expect(state.control?.fresh).toBe(true)
		expect(count.value).toBe(0)
		expect(transport.written).toEqual([])
		expect(response.headers.has('x-test-session')).toBe(false)
		expect(await memory.get(state.session?.id ?? '', Date.now())).toBeUndefined()
	})

	it('stores a fresh session and writes its credential once the handler writes to it', async () => {
		const transport = createTestTransport()
		const count = new MiddlewareValue(0)
		const memory = createInMemorySessionStore<SessionInterface>()
		const session = createSession<SessionInterface, SessionState>({
			transport,
			store: createCountedStore(memory, count),
		})
		const request = buildTestRequest('/')
		const state: SessionState = {}
		const response = await runChain(
			[session],
			createWritingTerminal(),
			request,
			createTestContext(request, state),
		)
		const id = state.session?.id ?? ''
		expect(count.value).toBe(1)
		expect(transport.written.map((entry) => entry.id)).toEqual([id])
		expect(response.headers.get('x-test-session')).toBe(id)
		expect((await memory.get(id, Date.now()))?.state.get('mark')).toBe('lamp')
	})

	it('resolves a held session and stores nothing when the handler writes nothing', async () => {
		const transport = createTestTransport()
		const count = new MiddlewareValue(0)
		const memory = createInMemorySessionStore<SessionInterface>()
		await memory.set(buildSession('held', 'lamp'), Date.now())
		const session = createSession<SessionInterface, SessionState>({
			transport,
			store: createCountedStore(memory, count),
		})
		const request = buildTestRequest('/', { headers: { 'x-test-session': 'held' } })
		const state: SessionState = {}
		const response = await runChain(
			[session],
			createEchoTerminal(),
			request,
			createTestContext(request, state),
		)
		expect(state.session?.id).toBe('held')
		expect(state.control?.fresh).toBe(false)
		expect(count.value).toBe(0)
		expect(transport.written).toEqual([])
		expect(response.headers.has('x-test-session')).toBe(false)
	})

	it('stores a held session the handler writes to, without writing its credential again', async () => {
		const transport = createTestTransport()
		const count = new MiddlewareValue(0)
		const memory = createInMemorySessionStore<SessionInterface>()
		await memory.set(buildSession('held', 'oil'), Date.now())
		const session = createSession<SessionInterface, SessionState>({
			transport,
			store: createCountedStore(memory, count),
		})
		const request = buildTestRequest('/', { headers: { 'x-test-session': 'held' } })
		const response = await runChain(
			[session],
			createWritingTerminal('wick'),
			request,
			createTestContext(request, {}),
		)
		expect(count.value).toBe(1)
		expect(transport.written).toEqual([])
		expect(response.headers.has('x-test-session')).toBe(false)
		expect((await memory.get('held', Date.now()))?.state.get('mark')).toBe('wick')
	})

	it('counts a delete of a held key, a clear, and a set of another value as writes, and a set of the held value as none', async () => {
		const observed = await Promise.all(
			SESSION_WRITE_CASES.map(async (entry) => {
				const count = new MiddlewareValue(0)
				const memory = createInMemorySessionStore<SessionInterface>()
				await memory.set(buildSession('held', 'lamp'), Date.now())
				const session = createSession<SessionInterface, SessionState>({
					transport: createTestTransport(),
					store: createCountedStore(memory, count),
				})
				const request = buildTestRequest('/', { headers: { 'x-test-session': 'held' } })
				await runChain(
					[session],
					async (_request, context) => {
						const target = context.state.session
						if (target !== undefined) entry.write(target)
						return new Response(ECHO_MARKER)
					},
					request,
					createTestContext<SessionState>(request, {}),
				)
				return { title: entry.title, stored: count.value }
			}),
		)
		expect(observed).toEqual(
			SESSION_WRITE_CASES.map((entry) => ({ title: entry.title, stored: entry.stored })),
		)
	})

	it('keeps a written session in a full store across cookie-less read-only floods', async () => {
		const transport = createTestTransport()
		const memory = createInMemorySessionStore<SessionInterface>({ capacity: 2 })
		const session = createSession<SessionInterface, SessionState>({ transport, store: memory })
		const written: SessionState = {}
		await runChain(
			[session],
			createWritingTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), written),
		)
		const id = written.session?.id ?? ''
		await Promise.all(
			Array.from({ length: 4 }, async () =>
				runChain(
					[session],
					createEchoTerminal(),
					buildTestRequest('/'),
					createTestContext(buildTestRequest('/'), {}),
				),
			),
		)
		expect((await memory.get(id, Date.now()))?.state.get('mark')).toBe('lamp')
	})

	it('stores the successor and writes its credential on regenerate() for a fresh session', async () => {
		const transport = createTestTransport()
		const memory = createInMemorySessionStore<SessionInterface>()
		const session = createSession<SessionInterface, SessionState>({ transport, store: memory })
		const request = buildTestRequest('/')
		const state: SessionState = {}
		const response = await runChain(
			[session],
			async (_request, context) => {
				context.state.control?.regenerate()
				return new Response(ECHO_MARKER)
			},
			request,
			createTestContext(request, state),
		)
		const successor = state.control?.successor?.id ?? ''
		expect(successor).not.toBe('')
		expect(response.headers.get('x-test-session')).toBe(successor)
		expect(await memory.get(successor, Date.now())).toBeDefined()
		expect(await memory.get(state.session?.id ?? '', Date.now())).toBeUndefined()
	})

	it('rejects a malformed capacity at construction (admitted by the session contract)', () => {
		const transport = createTestTransport()
		expect(() => createSession<SessionInterface, SessionState>({ transport, capacity: 0 })).toThrow(
			ContractError,
		)
	})

	it('renders 404 when required is true, no session resolves, and mint declines', async () => {
		const transport = createTestTransport()
		const session = createSession<SessionInterface, SessionState>({
			transport,
			mint: () => false,
			required: true,
		})
		const request = buildTestRequest('/')
		const context = createTestContext(request, {})
		await expect(session(request, context, async () => new Response())).rejects.toMatchObject({
			status: 404,
		})
	})

	it('rotates the id, keeps the state, and invalidates the old id on regenerate()', async () => {
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>()
		const session = createSession<SessionInterface, SessionState>({ transport, store })
		const first = await runChain(
			[session],
			createWritingTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const oldId = first.headers.get('x-test-session')
		expect(oldId).not.toBeNull()
		const seeded = await store.get(oldId ?? '', Date.now())
		expect(seeded).toBeDefined()
		if (seeded === undefined) throw new Error('Expected seeded session')
		seeded.set('k', 'v')
		await store.set(seeded, Date.now())

		const request = buildTestRequest('/', { headers: { 'x-test-session': oldId ?? '' } })
		const state: SessionState = {}
		const response = await runChain(
			[session],
			async (_request, requestContext) => {
				requestContext.state.control?.regenerate()
				return new Response()
			},
			request,
			createTestContext(request, state),
		)
		const newId = response.headers.get('x-test-session')
		expect(newId).not.toBeNull()
		expect(newId).not.toBe(oldId)
		const newStored = await store.get(newId ?? '', Date.now())
		expect(newStored?.state.get('k')).toBe('v')
		const oldStored = await store.get(oldId ?? '', Date.now())
		expect(oldStored).toBeUndefined()
	})

	it('clears the session from the store and transport on destroy()', async () => {
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>()
		const session = createSession<SessionInterface, SessionState>({ transport, store })
		const first = await runChain(
			[session],
			createWritingTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const id = first.headers.get('x-test-session')

		const request = buildTestRequest('/', { headers: { 'x-test-session': id ?? '' } })
		const state: SessionState = {}
		const response = await runChain(
			[session],
			async (_request, requestContext) => {
				requestContext.state.control?.destroy()
				return new Response()
			},
			request,
			createTestContext(request, state),
		)
		expect(response.headers.has('x-test-session')).toBe(false)
		const stored = await store.get(id ?? '', Date.now())
		expect(stored).toBeUndefined()
	})

	it('installs no route of its own on DELETE — the terminal runs and the session survives', async () => {
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>()
		const session = createSession<SessionInterface, SessionState>({ transport, store })
		const first = await runChain(
			[session],
			createWritingTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const id = first.headers.get('x-test-session') ?? ''
		expect(id).not.toBe('')

		const request = buildTestRequest('/', {
			method: 'DELETE',
			headers: { 'x-test-session': id },
		})
		const terminal = createRecordingTerminal<SessionState>()
		const state: SessionState = {}
		const response = await runChain(
			[session],
			terminal.handler,
			request,
			createTestContext(request, state),
		)
		expect(terminal.count).toBe(1)
		expect(response.status).not.toBe(204)
		expect(await store.get(id, Date.now())).toBeDefined()
	})

	it('honors synchronous and asynchronous mint predicates', async () => {
		const transport = createTestTransport()
		const session = createSession<SessionInterface, SessionState>({
			transport,
			mint: async () => Promise.resolve(false),
		})
		const request = buildTestRequest('/')
		const state: SessionState = {}
		const response = await runChain(
			[session],
			createEchoTerminal(),
			request,
			createTestContext(request, state),
		)
		expect(state.session).toBeUndefined()
		expect(response.headers.has('x-test-session')).toBe(false)
	})

	it('evicts a session on idle ttl through the manual clock and injected store', async () => {
		const clock = createManualClock()
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>({ ttl: 1_000 })
		const session = createSession<SessionInterface, SessionState>({
			transport,
			store,
			clock: clock.clock,
		})
		const first = await runChain(
			[session],
			createWritingTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const id = first.headers.get('x-test-session')
		clock.advance(2_000)
		const request = buildTestRequest('/', { headers: { 'x-test-session': id ?? '' } })
		const state: SessionState = {}
		await runChain([session], createEchoTerminal(), request, createTestContext(request, state))
		expect(state.session?.id).not.toBe(id)
	})

	it('evicts a session on absolute lifetime even when continuously touched', async () => {
		const clock = createManualClock()
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>({ lifetime: 1_000 })
		const session = createSession<SessionInterface, SessionState>({
			transport,
			store,
			clock: clock.clock,
		})
		const first = await runChain(
			[session],
			createWritingTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const id = first.headers.get('x-test-session')
		clock.advance(500)
		const midRequest = buildTestRequest('/', { headers: { 'x-test-session': id ?? '' } })
		await runChain([session], createEchoTerminal(), midRequest, createTestContext(midRequest, {}))
		clock.advance(600)
		const lateRequest = buildTestRequest('/', { headers: { 'x-test-session': id ?? '' } })
		const state: SessionState = {}
		await runChain(
			[session],
			createEchoTerminal(),
			lateRequest,
			createTestContext(lateRequest, state),
		)
		expect(state.session?.id).not.toBe(id)
	})

	it('preserves created timestamp across a re-set of the same session', async () => {
		const store = createInMemorySessionStore<SessionInterface>({ lifetime: 10_000 })
		await store.set(buildSession('s1'), 0)
		await store.set(buildSession('s1'), 5_000)
		const stillAlive = await store.get('s1', 9_000)
		expect(stillAlive).toBeDefined()
		const expired = await store.get('s1', 10_500)
		expect(expired).toBeUndefined()
	})

	it('sets Secure on the session cookie when encrypted is true and omits it when false or absent', async () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER })
		const session = createSession<SessionInterface, SessionState>({ transport })

		const secureRequest = buildTestRequest('/')
		const secureResponse = await runChain(
			[session],
			createWritingTerminal(),
			secureRequest,
			createTestContext(secureRequest, {}, { connection: { ip: '203.0.113.1', encrypted: true } }),
		)
		expect(secureResponse.headers.get('set-cookie')).toContain('Secure')

		const plainRequest = buildTestRequest('/')
		const plainResponse = await runChain(
			[session],
			createWritingTerminal(),
			plainRequest,
			createTestContext(plainRequest, {}, { connection: { ip: '203.0.113.1', encrypted: false } }),
		)
		expect(plainResponse.headers.get('set-cookie')).not.toContain('Secure')
	})

	it('persists a freshly-minted session it writes to exactly once (no redundant mint-time store.set)', async () => {
		const setCount = new MiddlewareValue(0)
		const transport = createTestTransport()
		const memory = createInMemorySessionStore<SessionInterface>()
		const store = createCountedStore(memory, setCount)
		const session = createSession<SessionInterface, SessionState>({ transport, store })
		const request = buildTestRequest('/')
		const state: SessionState = {}
		await runChain([session], createWritingTerminal(), request, createTestContext(request, state))
		expect(setCount.value).toBe(1)
	})

	it('threads capacity/evict into the default InMemorySessionStore, which evicts and notifies at capacity', async () => {
		const evicted: string[] = []
		const transport = createTestTransport()
		const session = createSession<SessionInterface, SessionState>({
			transport,
			capacity: 1,
			evict: (id) => evicted.push(id),
		})
		const first = await runChain(
			[session],
			createWritingTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const firstId = first.headers.get('x-test-session')
		expect(firstId).not.toBeNull()

		// A second request with no credential mints a brand-new session; its write exceeds
		// capacity:1 and evicts the first.
		const second = await runChain(
			[session],
			createWritingTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		expect(second.headers.get('x-test-session')).not.toBe(firstId)
		expect(evicted).toContain(firstId)
	})

	it('ensures destroy() after regenerate() wins without persisting the session', async () => {
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>()
		const session = createSession<SessionInterface, SessionState>({ transport, store })
		const first = await runChain(
			[session],
			createWritingTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const oldId = first.headers.get('x-test-session')
		expect(oldId).not.toBeNull()

		const request = buildTestRequest('/', { headers: { 'x-test-session': oldId ?? '' } })
		const state: SessionState = {}
		const response = await runChain(
			[session],
			async (_request, requestContext) => {
				requestContext.state.control?.regenerate()
				requestContext.state.control?.destroy()
				return new Response()
			},
			request,
			createTestContext(request, state),
		)
		expect(response.headers.has('x-test-session')).toBe(false)
		const oldStored = await store.get(oldId ?? '', Date.now())
		expect(oldStored).toBeUndefined()
	})
})

// ── createCSRF ────────────────────────────────────────────────────────────

describe('createCSRF', () => {
	it('mints a CSRF token over its own HttpOnly SameSite=Lax nonce cookie when unauthenticated', async () => {
		const { token, cookie, response } = await issueToken([
			createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER }),
		])
		const fields = response.headers.getSetCookie()
		const nonce = cookie.slice('csrf='.length)
		expect(fields).toHaveLength(1)
		expect(cookie).toMatch(/^csrf=[A-Za-z0-9_-]{43}$/)
		expect(fields[0]).toContain('HttpOnly')
		expect(fields[0]).toContain('SameSite=Lax')
		expect(fields[0]).toContain('Path=/')
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/)
		expect(holdsValue(token, nonce)).toBe(false)
		expect(await verifyCSRFToken(TEST_SIGNER, nonce, token)).toBe(true)
	})

	it('signs the label, the binding, and the random part, and nothing else, through the signer it was given', async () => {
		const recording = createRecordingSigner(TEST_SIGNER)
		const held: SessionInterface = buildSession('held-session')
		const request = buildTestRequest('/')
		const state: CSRFState & SessionState = { session: held }
		await runChain(
			[createCSRF<CSRFState & SessionState>({ signer: recording })],
			createEchoTerminal(),
			request,
			createTestContext(request, state),
		)
		const [random = '', signature = ''] = (state.csrf ?? '').split('.')
		expect(recording.signed).toEqual([`${CSRF_LABEL}held-session${random}`])
		expect(await TEST_SIGNER.sign(`${CSRF_LABEL}held-session${random}`)).toBe(signature)
	})

	it('accepts a nonce-bound CSRF token in header, JSON field, and urlencoded field', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const { token, cookie } = await issueToken([csrf])
		const statuses = await Promise.all([
			readChainStatus([csrf], {
				method: 'POST',
				headers: { cookie, 'x-csrf-token': token },
			}),
			readChainStatus([csrf], {
				method: 'POST',
				headers: { cookie, 'content-type': 'application/json' },
				body: JSON.stringify({ _csrf: token }),
			}),
			readChainStatus([csrf], {
				method: 'POST',
				headers: { cookie, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
				body: new URLSearchParams({ _csrf: token }).toString(),
			}),
		])
		expect(statuses).toEqual([200, 200, 200])
	})

	it('reads no field from a multipart form, which sends its token in the header, and leaves the body unread', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const { token, cookie } = await issueToken([csrf])
		const form = new FormData()
		form.set('_csrf', token)
		const fieldRequest = buildTestRequest('/', { method: 'POST', headers: { cookie }, body: form })
		await expect(
			runChain([csrf], createEchoTerminal(), fieldRequest, createTestContext(fieldRequest, {})),
		).rejects.toMatchObject({ status: 403 })
		expect(fieldRequest.bodyUsed).toBe(false)
		const headerRequest = buildTestRequest('/', {
			method: 'POST',
			headers: { cookie, 'x-csrf-token': token },
			body: form,
		})
		const response = await runChain(
			[csrf],
			createEchoTerminal(),
			headerRequest,
			createTestContext(headerRequest, {}),
		)
		expect(response.status).toBe(200)
		expect(headerRequest.bodyUsed).toBe(false)
	})

	it('keeps the nonce across page loads so the first tab token stays valid after a second tab', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const first = await issueToken([csrf])
		const second = await issueToken([csrf], { cookie: first.cookie })
		expect(second.cookie).toBe('')
		expect(second.token).not.toBe(first.token)
		const statuses = await Promise.all(
			[first.token, second.token].map((token) =>
				readChainStatus([csrf], {
					method: 'POST',
					headers: { cookie: first.cookie, 'x-csrf-token': token },
				}),
			),
		)
		expect(statuses).toEqual([200, 200])
	})

	it('refuses a request with no nonce cookie, another nonce, or a malformed nonce', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const { token, cookie } = await issueToken([csrf])
		const other = await issueToken([csrf])
		const cookies = [undefined, other.cookie, 'csrf=short', `${cookie}x`, 'csrf=']
		const statuses = await Promise.all(
			cookies.map((value) =>
				readChainStatus([csrf], {
					method: 'POST',
					headers: { ...(value === undefined ? {} : { cookie: value }), 'x-csrf-token': token },
				}),
			),
		)
		expect(statuses).toEqual(cookies.map(() => 403))
	})

	it('refuses a malformed or tampered token with 403', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const { token, cookie } = await issueToken([csrf])
		const [random = '', signature = ''] = token.split('.')
		// The substitute must differ from the first character, or the token passes unchanged.
		const substitute = random.startsWith('x') ? 'y' : 'x'
		const foreign = await issueToken([createCSRF({ signer: createSigner('other-secret') })], {
			cookie,
		})
		const tokens = [
			'',
			'.',
			random,
			`${random}.`,
			`.${signature}`,
			`${token}.${signature}`,
			`${random.slice(1)}a.${signature}`,
			`${random}x.${signature}`,
			`${random}.${signature.slice(1)}A`,
			`${substitute}${random.slice(1)}.${signature}`,
			foreign.token,
			`${random}.${'A'.repeat(8_192)}`,
		]
		const statuses = await Promise.all(
			tokens.map((value) =>
				readChainStatus([csrf], {
					method: 'POST',
					headers: { cookie, 'x-csrf-token': value },
				}),
			),
		)
		expect(statuses).toEqual(tokens.map(() => 403))
	})

	it('accepts every session-minted token without writing a csrf cookie when a session exists', async () => {
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>()
		await store.set(buildSession('held', 'lamp'), Date.now())
		const chain = [
			createSession<SessionInterface, CSRFState & SessionState>({ transport, store }),
			createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER }),
		]
		const first = await issueToken(chain, { 'x-test-session': 'held' })
		const second = await issueToken(chain, { 'x-test-session': 'held' })
		expect([first.cookie, second.cookie]).toEqual(['', ''])
		expect(second.token).not.toBe(first.token)
		const statuses = await Promise.all(
			[first.token, second.token].map((token) =>
				readChainStatus(chain, {
					method: 'POST',
					headers: { 'x-test-session': 'held', 'x-csrf-token': token },
				}),
			),
		)
		expect(statuses).toEqual([200, 200])
	})

	it('leaks no form of the session id in a session-bound CSRF token', async () => {
		const id = crypto.randomUUID()
		const tokens = await Promise.all(
			Array.from({ length: 8 }, async () => {
				const state: CSRFState & SessionState = { session: buildSession(id) }
				const request = buildTestRequest('/')
				await runChain(
					[createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })],
					createEchoTerminal(),
					request,
					createTestContext(request, state),
				)
				return state.csrf ?? ''
			}),
		)
		expect(tokens.filter((token) => token === '' || holdsValue(token, id))).toEqual([])
	})

	it('refuses a nonce-minted token when a session is held even beside that nonce cookie', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const { token, cookie } = await issueToken([csrf])
		const request = buildTestRequest('/', {
			method: 'POST',
			headers: { cookie, 'x-csrf-token': token },
		})
		const state: CSRFState & SessionState = { session: buildSession('held') }
		await expect(
			runChain([csrf], createEchoTerminal(), request, createTestContext(request, state)),
		).rejects.toMatchObject({ status: 403 })
	})

	it('keeps CSRF bound to its nonce when a fresh session is untouched by the handler', async () => {
		const chain = [
			createSession<SessionInterface, CSRFState & SessionState>({
				transport: createTestTransport(),
			}),
			createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER }),
		]
		const { token, cookie, state } = await issueToken(chain)
		expect(state.control?.fresh).toBe(true)
		expect(cookie).toMatch(/^csrf=/)
		expect(
			await readChainStatus(chain, { method: 'POST', headers: { cookie, 'x-csrf-token': token } }),
		).toBe(200)
	})

	it('never resumes a session when a CSRF token is sent as the session cookie under shared signer', async () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER })
		const store = createInMemorySessionStore<SessionInterface>()
		const chain = [
			createSession<SessionInterface, CSRFState & SessionState>({ transport, store }),
			createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER }),
		]
		const login = buildTestRequest('/')
		const opened: CSRFState & SessionState = {}
		const response = await runChain(
			chain,
			createWritingTerminal(),
			login,
			createTestContext(login, opened),
		)
		const sessionCookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
		const { token } = await issueToken(chain, { cookie: sessionCookie })
		expect(token).not.toBe('')
		const replay = await issueToken(chain, { cookie: `session=${token}` })
		expect(replay.state.control?.fresh).toBe(true)
		expect(replay.state.session?.id).not.toBe(opened.session?.id)
	})

	it('accepts a mutating request when header token matches the cookie', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const mintState: CSRFState & SessionState = {}
		const mintResponse = await runChain(
			[csrf],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), mintState),
		)
		const setCookie = mintResponse.headers.get('set-cookie') ?? ''
		const cookieValue = setCookie.split(';')[0] ?? ''
		const token = mintState.csrf ?? ''

		const postRequest = buildTestRequest('/', {
			method: 'POST',
			headers: { 'x-csrf-token': token, cookie: cookieValue },
		})
		const terminal = createRecordingTerminal()
		const response = await runChain(
			[csrf],
			terminal.handler,
			postRequest,
			createTestContext(postRequest, {}),
		)
		expect(terminal.count).toBe(1)
		expect(response.status).toBe(200)
	})

	it('accepts a mutating request when field token matches the cookie', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const mintState: CSRFState & SessionState = {}
		const mintResponse = await runChain(
			[csrf],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), mintState),
		)
		const setCookie = mintResponse.headers.get('set-cookie') ?? ''
		const cookieValue = setCookie.split(';')[0] ?? ''
		const token = mintState.csrf ?? ''

		const postRequest = buildTestRequest('/', {
			method: 'POST',
			headers: { 'content-type': 'application/json', cookie: cookieValue },
			body: JSON.stringify({ _csrf: token }),
		})
		const terminal = createRecordingTerminal()
		const response = await runChain(
			[csrf],
			terminal.handler,
			postRequest,
			createTestContext(postRequest, {}),
		)
		expect(terminal.count).toBe(1)
		expect(response.status).toBe(200)
	})

	it('throws HTTPError 403 when the submitted token is missing', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const request = buildTestRequest('/', { method: 'POST' })
		const context = createTestContext(request, {})
		await expect(csrf(request, context, async () => new Response())).rejects.toMatchObject({
			status: 403,
		})
	})

	it('throws HTTPError 403 when the submitted token does not match', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const mintResponse = await runChain(
			[csrf],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const setCookie = mintResponse.headers.get('set-cookie') ?? ''
		const cookieValue = setCookie.split(';')[0] ?? ''
		const postRequest = buildTestRequest('/', {
			method: 'POST',
			headers: { 'x-csrf-token': 'wrong-value', cookie: cookieValue },
		})
		const context = createTestContext(postRequest, {})
		await expect(csrf(postRequest, context, async () => new Response())).rejects.toMatchObject({
			status: 403,
		})
	})

	it('rejects a session-A token replayed under session B with 403 while admitting A-on-A', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const sessionA: SessionInterface = buildSession('session-a')
		const sessionB: SessionInterface = buildSession('session-b')

		const mintStateA: CSRFState & SessionState = { session: sessionA }
		const mintResponseA = await runChain(
			[csrf],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), mintStateA),
		)
		const setCookieA = mintResponseA.headers.get('set-cookie') ?? ''
		const cookieValueA = setCookieA.split(';')[0] ?? ''
		const tokenA = mintStateA.csrf ?? ''

		const aOnARequest = buildTestRequest('/', {
			method: 'POST',
			headers: { 'x-csrf-token': tokenA, cookie: cookieValueA },
		})
		const aOnAState: CSRFState & SessionState = { session: sessionA }
		const aOnAContext = createTestContext(aOnARequest, aOnAState)
		const aOnATerminal = createRecordingTerminal()
		const aOnAResponse = await runChain([csrf], aOnATerminal.handler, aOnARequest, aOnAContext)
		expect(aOnAResponse.status).toBe(200)
		expect(aOnATerminal.count).toBe(1)

		const bOnARequest = buildTestRequest('/', {
			method: 'POST',
			headers: { 'x-csrf-token': tokenA, cookie: cookieValueA },
		})
		const bOnAState: CSRFState & SessionState = { session: sessionB }
		const bOnAContext = createTestContext(bOnARequest, bOnAState)
		await expect(csrf(bOnARequest, bOnAContext, async () => new Response())).rejects.toMatchObject({
			status: 403,
		})
	})

	it('sessionless fallback still works (no session on state)', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const mintState: CSRFState & SessionState = {}
		const mintResponse = await runChain(
			[csrf],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), mintState),
		)
		const setCookie = mintResponse.headers.get('set-cookie') ?? ''
		const cookieValue = setCookie.split(';')[0] ?? ''
		const token = mintState.csrf ?? ''
		const postRequest = buildTestRequest('/', {
			method: 'POST',
			headers: { 'x-csrf-token': token, cookie: cookieValue },
		})
		const terminal = createRecordingTerminal()
		const response = await runChain(
			[csrf],
			terminal.handler,
			postRequest,
			createTestContext(postRequest, {}),
		)
		expect(terminal.count).toBe(1)
		expect(response.status).toBe(200)
	})

	it('sets Secure on the double-submit cookie when encrypted is true and omits it when false', async () => {
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })

		const secureResponse = await runChain(
			[csrf],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(
				buildTestRequest('/'),
				{},
				{ connection: { ip: '203.0.113.1', encrypted: true } },
			),
		)
		expect(secureResponse.headers.get('set-cookie')).toContain('Secure')

		const plainResponse = await runChain(
			[csrf],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(
				buildTestRequest('/'),
				{},
				{ connection: { ip: '203.0.113.1', encrypted: false } },
			),
		)
		expect(plainResponse.headers.get('set-cookie')).not.toContain('Secure')
	})
})

// ── createCSRF across a session rotation ──────────────────────────────────

describe('createCSRF session rotation', () => {
	it('holds arrived session token on state.csrf on rotation and mints valid successor tokens', async () => {
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>()
		await store.set(buildSession('arrived', 'lamp'), Date.now())
		const chain = [
			createSession<SessionInterface, CSRFState & SessionState>({ transport, store }),
			createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER }),
		]
		const { token } = await issueToken(chain, { 'x-test-session': 'arrived' })
		const loginRequest = buildTestRequest('/login', {
			method: 'POST',
			headers: { 'x-test-session': 'arrived', 'x-csrf-token': token },
		})
		const seen = createRecorder<readonly [string, string]>()
		const loginResponse = await runChain(
			chain,
			async (_request, context) => {
				context.state.control?.regenerate()
				seen.handler(context.state.csrf ?? '', context.state.control?.successor?.id ?? '')
				return Response.redirect(new URL('/', context.url), 303)
			},
			loginRequest,
			createTestContext<CSRFState & SessionState>(loginRequest, {}),
		)
		const [[handed = '', successor = ''] = []] = seen.calls
		const rotated = loginResponse.headers.get('x-test-session') ?? ''
		expect(loginResponse.status).toBe(303)
		expect(rotated).toBe(successor)
		expect(loginResponse.headers.getSetCookie()).toEqual([])
		expect(await verifyCSRFToken(TEST_SIGNER, 'arrived', handed)).toBe(true)
		expect(await verifyCSRFToken(TEST_SIGNER, successor, handed)).toBe(false)

		const page = await issueToken(chain, { 'x-test-session': rotated })
		const statuses = await Promise.all(
			[page.token, token, handed].map((value) =>
				readChainStatus(chain, {
					method: 'POST',
					headers: { 'x-test-session': rotated, 'x-csrf-token': value },
				}),
			),
		)
		expect(statuses).toEqual([200, 403, 403])
	})

	it('stashes a token bound to the arrived session on a passing unsafe request', async () => {
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>()
		await store.set(buildSession('arrived'), Date.now())
		const chain = [
			createSession<SessionInterface, CSRFState & SessionState>({ transport, store }),
			createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER }),
		]
		const { token } = await issueToken(chain, { 'x-test-session': 'arrived' })
		const request = buildTestRequest('/', {
			method: 'POST',
			headers: { 'x-test-session': 'arrived', 'x-csrf-token': token },
		})
		const state: CSRFState & SessionState = {}
		await runChain(chain, createEchoTerminal(), request, createTestContext(request, state))
		expect(state.csrf).not.toBe(token)
		expect(await verifyCSRFToken(TEST_SIGNER, 'arrived', state.csrf ?? '')).toBe(true)
	})

	it('starts session binding when a handler writes a fresh session and invalidates prior nonce tokens', async () => {
		const transport = createTestTransport()
		const chain = [
			createSession<SessionInterface, CSRFState & SessionState>({ transport }),
			createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER }),
		]
		const { token, cookie } = await issueToken(chain)
		const loginRequest = buildTestRequest('/login', {
			method: 'POST',
			headers: { cookie, 'x-csrf-token': token },
		})
		const loginResponse = await runChain(
			chain,
			createWritingTerminal(),
			loginRequest,
			createTestContext(loginRequest, {}),
		)
		const started = loginResponse.headers.get('x-test-session') ?? ''
		expect(started).not.toBe('')
		const page = await issueToken(chain, { cookie, 'x-test-session': started })
		const statuses = await Promise.all(
			[page.token, token].map((value) =>
				readChainStatus(chain, {
					method: 'POST',
					headers: { cookie, 'x-test-session': started, 'x-csrf-token': value },
				}),
			),
		)
		expect(statuses).toEqual([200, 403])
	})

	it('holds arrived token on destroy without writing csrf cookie and falls back to nonce next', async () => {
		const transport = createTestTransport()
		const store = createInMemorySessionStore<SessionInterface>()
		await store.set(buildSession('arrived'), Date.now())
		const chain = [
			createSession<SessionInterface, CSRFState & SessionState>({ transport, store }),
			createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER }),
		]
		const { token } = await issueToken(chain, { 'x-test-session': 'arrived' })
		const logoutRequest = buildTestRequest('/logout', {
			method: 'POST',
			headers: { 'x-test-session': 'arrived', 'x-csrf-token': token },
		})
		const logoutState: CSRFState & SessionState = {}
		const logoutResponse = await runChain(
			chain,
			async (_request, context) => {
				context.state.control?.destroy()
				return Response.redirect(new URL('/', context.url), 303)
			},
			logoutRequest,
			createTestContext(logoutRequest, logoutState),
		)
		expect(logoutResponse.headers.get('x-test-session')).toBeNull()
		expect(logoutResponse.headers.getSetCookie()).toEqual([])
		expect(await verifyCSRFToken(TEST_SIGNER, 'arrived', logoutState.csrf ?? '')).toBe(true)
		const page = await issueToken(chain)
		expect(page.cookie).toMatch(/^csrf=/)
		expect(
			await readChainStatus(chain, {
				method: 'POST',
				headers: { cookie: page.cookie, 'x-csrf-token': page.token },
			}),
		).toBe(200)
	})
})

// ── Composition (the canonical onion, end-to-end) ─────────────────────────

describe('composition', () => {
	it('compresses a rendered error body when boundary sits inside compression', async () => {
		const boundary = createBoundary({ expose: true })
		const compression = createCompression<Record<string, never>>({ threshold: 16 })
		const request = buildTestRequest('/', { headers: { 'accept-encoding': 'gzip' } })
		const context = createTestContext(request, {})
		const response = await runChain(
			[compression, boundary],
			async () => {
				throw new Error('x'.repeat(2048))
			},
			request,
			context,
		)
		expect(response.headers.get('content-encoding')).toBe('gzip')
	})

	it('passes 304 through compression without body or content-encoding', async () => {
		const etag = createETag<Record<string, never>>()
		const compression = createCompression<Record<string, never>>({ threshold: 16 })
		const first = await runChain(
			[compression, etag],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'text/plain' } }),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), {}),
		)
		const known = first.headers.get('etag')
		const request = buildTestRequest('/', {
			headers: { 'if-none-match': known ?? '', 'accept-encoding': 'gzip' },
		})
		const response = await runChain(
			[compression, etag],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'text/plain' } }),
			request,
			createTestContext(request, {}),
		)
		expect(response.status).toBe(304)
		expect(response.headers.has('content-encoding')).toBe(false)
	})

	it('keeps ETag hash stable when etag is mounted inside compression', async () => {
		const etag = createETag<Record<string, never>>()
		const compression = createCompression<Record<string, never>>({ threshold: 16 })
		const request = buildTestRequest('/')
		const first = await runChain(
			[compression, etag],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'text/plain' } }),
			request,
			createTestContext(request, {}),
		)
		const second = await runChain(
			[compression, etag],
			async () =>
				new Response(compressibleBody(2048), { headers: { 'content-type': 'text/plain' } }),
			request,
			createTestContext(request, {}),
		)
		expect(first.headers.get('etag')).toBe(second.headers.get('etag'))
	})

	it('preempts the terminal on preflight in a full onion', async () => {
		const cors = createCORS()
		const boundary = createBoundary()
		const terminal = createRecordingTerminal()
		const request = buildTestRequest('/', {
			method: 'OPTIONS',
			headers: { origin: 'https://app.example', 'access-control-request-method': 'GET' },
		})
		const response = await runChain(
			[boundary, cors],
			terminal.handler,
			request,
			createTestContext(request, {}),
		)
		expect(response.status).toBe(204)
		expect(terminal.count).toBe(0)
	})

	it('keys rate limiter off the bearer-stashed token in bearer-to-limiter composition', async () => {
		const clock = createManualClock()
		const token = await signToken('user-1', { signer: TEST_SIGNER })
		const bearer = createBearer<BearerState & ClientState>({
			verify: (value) => verifyToken(value, TEST_SIGNER),
		})
		const limiter = createLimiter<BearerState & ClientState>({
			max: 1,
			window: 1_000,
			clock: clock.clock,
		})
		const request = buildTestRequest('/', { headers: { authorization: `Bearer ${token}` } })
		const state: BearerState & ClientState = {}
		const context = createTestContext(request, state)
		const first = await runChain([bearer, limiter], createEchoTerminal(), request, context)
		const second = await runChain([bearer, limiter], createEchoTerminal(), request, context)
		expect(first.status).toBe(200)
		expect(second.status).toBe(429)
	})

	it('reads the body-cached field in body-to-csrf composition', async () => {
		const body = createBody<BodyState & CSRFState & SessionState>()
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })
		const mintState: CSRFState & SessionState = {}
		const mintResponse = await runChain(
			[csrf],
			createEchoTerminal(),
			buildTestRequest('/'),
			createTestContext(buildTestRequest('/'), mintState),
		)
		const setCookie = mintResponse.headers.get('set-cookie') ?? ''
		const cookieValue = setCookie.split(';')[0] ?? ''
		const token = mintState.csrf ?? ''
		const postRequest = buildTestRequest('/', {
			method: 'POST',
			headers: { 'content-type': 'application/json', cookie: cookieValue },
			body: JSON.stringify({ _csrf: token }),
		})
		const terminal = createRecordingTerminal()
		const response = await runChain(
			[body, csrf],
			terminal.handler,
			postRequest,
			createTestContext(postRequest, {}),
		)
		expect(terminal.count).toBe(1)
		expect(response.status).toBe(200)
	})

	it('reaches the HMAC across session and CSRF batteries only through their shared signer', async () => {
		const recording = createRecordingSigner(TEST_SIGNER)
		const chain = [
			createSession<SessionInterface, CSRFState & SessionState>({
				transport: createCookieTransport({ signer: recording }),
			}),
			createCSRF<CSRFState & SessionState>({ signer: recording }),
		]
		const page = await issueToken(chain)
		const counts = [{ signed: recording.signed.length, verified: recording.verified.length }]
		const loginRequest = buildTestRequest('/login', {
			method: 'POST',
			headers: { cookie: page.cookie, 'x-csrf-token': page.token },
		})
		const login = await runChain(
			chain,
			createWritingTerminal(),
			loginRequest,
			createTestContext(loginRequest, {}),
		)
		counts.push({ signed: recording.signed.length, verified: recording.verified.length })
		const session = (login.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
		await issueToken(chain, { cookie: session })
		counts.push({ signed: recording.signed.length, verified: recording.verified.length })
		// The page signs its token; the login verifies that token, signs the next one, and signs
		// the session cookie; the next page verifies the session cookie and signs its token.
		expect(counts).toEqual([
			{ signed: 1, verified: 0 },
			{ signed: 3, verified: 1 },
			{ signed: 4, verified: 2 },
		])
	})

	it('binds CSRF tokens to the session resolved upstream in session-to-csrf composition', async () => {
		const transport = createTestTransport()
		const session = createSession<SessionInterface, CSRFState & SessionState>({ transport })
		const csrf = createCSRF<CSRFState & SessionState>({ signer: TEST_SIGNER })

		const startRequest = buildTestRequest('/')
		const startResponse = await runChain(
			[session, csrf],
			createWritingTerminal(),
			startRequest,
			createTestContext(startRequest, {}),
		)
		const sessionId = startResponse.headers.get('x-test-session')
		expect(sessionId).not.toBeNull()
		const { token, cookie } = await issueToken([session, csrf], {
			'x-test-session': sessionId ?? '',
		})
		expect(cookie).toBe('')

		const postRequest = buildTestRequest('/', {
			method: 'POST',
			headers: { 'x-test-session': sessionId ?? '', 'x-csrf-token': token },
		})
		const terminal = createRecordingTerminal()
		const response = await runChain(
			[session, csrf],
			terminal.handler,
			postRequest,
			createTestContext(postRequest, {}),
		)
		expect(terminal.count).toBe(1)
		expect(response.status).toBe(200)
	})
})

// ── createCookieTransport / createHeaderTransport (from factories.ts, exercised indirectly earlier in this file; direct smoke) ──

describe('transports', () => {
	it('reads, writes, and clears the configured header via `createHeaderTransport`', async () => {
		const transport = createHeaderTransport({ header: 'x-session' })
		const request = buildTestRequest('/', { headers: { 'x-session': 'abc' } })
		expect(await transport.read(request)).toBe('abc')
		const response = new Response()
		transport.write(response, 'xyz', false)
		expect(response.headers.get('x-session')).toBe('xyz')
		transport.clear(response)
		expect(response.headers.has('x-session')).toBe(false)
	})

	it('signs and reads back a session id through a real cookie round-trip via `createCookieTransport`', async () => {
		const transport = createCookieTransport({ signer: TEST_SIGNER })
		const response = new Response()
		await transport.write(response, 'session-id-1', false)
		const setCookie = response.headers.get('set-cookie') ?? ''
		const cookieValue = setCookie.split(';')[0] ?? ''
		const request = buildTestRequest('/', { headers: { cookie: cookieValue } })
		expect(await transport.read(request)).toBe('session-id-1')
	})
})

// ── only / except ────────────────────────────────────────────────────────

describe('only', () => {
	it('runs the handler when the pathname matches a single string', async () => {
		const scoped = only('/admin', createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('unreached'),
			buildTestRequest('/admin'),
			createTestContext(buildTestRequest('/admin'), {}),
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})

	it('skips (next()) when the pathname does not match a single string', async () => {
		const scoped = only('/admin', createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/other'),
			createTestContext(buildTestRequest('/other'), {}),
		)
		expect(await response.text()).toBe('reached')
	})

	it('runs the handler when the pathname matches any entry in an array', async () => {
		const scoped = only(['/a', '/b'], createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('unreached'),
			buildTestRequest('/b'),
			createTestContext(buildTestRequest('/b'), {}),
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})

	it('skips when the pathname matches no entry in an array', async () => {
		const scoped = only(['/a', '/b'], createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/c'),
			createTestContext(buildTestRequest('/c'), {}),
		)
		expect(await response.text()).toBe('reached')
	})

	it('runs the handler on the trailing-slash form of a pattern, as the router dispatches it', async () => {
		const scoped = only('/admin', createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/admin/'),
			createTestContext(buildTestRequest('/admin/'), {}),
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})

	it('runs the handler on the bare form of a pattern written with a trailing slash', async () => {
		const scoped = only('/admin/', createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/admin'),
			createTestContext(buildTestRequest('/admin'), {}),
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})

	it('skips the paths beneath a literal pattern and a case variant of it', async () => {
		const scoped = only('/admin', createEchoTerminal())
		const beneath = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/admin/users'),
			createTestContext(buildTestRequest('/admin/users'), {}),
		)
		const folded = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/Admin'),
			createTestContext(buildTestRequest('/Admin'), {}),
		)
		expect(await beneath.text()).toBe('reached')
		expect(await folded.text()).toBe('reached')
	})

	it('runs the handler on every path a param or a wildcard pattern matches', async () => {
		const scoped = only(['/users/:id', '/admin/*rest'], createEchoTerminal())
		const paths = ['/users/7', '/users/7/', '/admin/users', '/admin/users/7/']
		const texts = await Promise.all(
			paths.map(async (path) => {
				const response = await runChain(
					[scoped],
					async () => new Response('reached'),
					buildTestRequest(path),
					createTestContext(buildTestRequest(path), {}),
				)
				return response.text()
			}),
		)
		expect(texts).toEqual([ECHO_MARKER, ECHO_MARKER, ECHO_MARKER, ECHO_MARKER])
	})

	it('skips the paths a param or a wildcard pattern does not match', async () => {
		const scoped = only(['/users/:id', '/admin/*rest'], createEchoTerminal())
		const paths = ['/users', '/users/7/posts', '/admin', '/admin/']
		const texts = await Promise.all(
			paths.map(async (path) => {
				const response = await runChain(
					[scoped],
					async () => new Response('reached'),
					buildTestRequest(path),
					createTestContext(buildTestRequest(path), {}),
				)
				return response.text()
			}),
		)
		expect(texts).toEqual(['reached', 'reached', 'reached', 'reached'])
	})

	it('matches case-sensitively when the dispatcher folds case, so a routed case variant falls outside', async () => {
		const dispatcher = createDispatcher<object>({ sensitive: false })
		dispatcher.add({ method: 'GET', path: '/admin', handler: async () => new Response('routed') })
		const scoped = only<object>('/admin', createEchoTerminal())
		const request = buildTestRequest('/ADMIN')
		const response = await runChain(
			[scoped],
			async (arrived) => dispatcher.handle(arrived, {}),
			request,
			createTestContext<object>(request, {}),
		)
		expect(await response.text()).toBe('routed')
	})

	it('refuses a wildcard segment that is not the final segment at construction', () => {
		expect(() => only('/files/*rest/edit', createEchoTerminal())).toThrow(ContractError)
		expect(() => only(['/a', '/files/*rest/edit'], createEchoTerminal())).toThrow(ContractError)
	})
})

describe('except', () => {
	it('skips (next()) when the pathname matches a single string', async () => {
		const scoped = except('/health', createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/health'),
			createTestContext(buildTestRequest('/health'), {}),
		)
		expect(await response.text()).toBe('reached')
	})

	it('runs the handler when the pathname does not match a single string', async () => {
		const scoped = except('/health', createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('unreached'),
			buildTestRequest('/other'),
			createTestContext(buildTestRequest('/other'), {}),
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})

	it('skips when the pathname matches any entry in an array', async () => {
		const scoped = except(['/a', '/b'], createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/a'),
			createTestContext(buildTestRequest('/a'), {}),
		)
		expect(await response.text()).toBe('reached')
	})

	it('runs the handler when the pathname matches no entry in an array', async () => {
		const scoped = except(['/a', '/b'], createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('unreached'),
			buildTestRequest('/c'),
			createTestContext(buildTestRequest('/c'), {}),
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})

	it('skips the trailing-slash form of a pattern, as the router dispatches it', async () => {
		const scoped = except('/health', createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/health/'),
			createTestContext(buildTestRequest('/health/'), {}),
		)
		expect(await response.text()).toBe('reached')
	})

	it('runs the handler on the paths beneath a literal pattern', async () => {
		const scoped = except('/health', createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('unreached'),
			buildTestRequest('/health/deep'),
			createTestContext(buildTestRequest('/health/deep'), {}),
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})

	it('skips every path a param pattern matches', async () => {
		const scoped = except('/files/:name', createEchoTerminal())
		const response = await runChain(
			[scoped],
			async () => new Response('reached'),
			buildTestRequest('/files/report.txt'),
			createTestContext(buildTestRequest('/files/report.txt'), {}),
		)
		expect(await response.text()).toBe('reached')
	})

	it('matches case-sensitively when the dispatcher folds case, so a routed case variant falls inside', async () => {
		const dispatcher = createDispatcher<object>({ sensitive: false })
		dispatcher.add({ method: 'GET', path: '/admin', handler: async () => new Response('routed') })
		const scoped = except<object>('/admin', createEchoTerminal())
		const request = buildTestRequest('/ADMIN')
		const response = await runChain(
			[scoped],
			async (arrived) => dispatcher.handle(arrived, {}),
			request,
			createTestContext<object>(request, {}),
		)
		expect(await response.text()).toBe(ECHO_MARKER)
	})

	it('refuses a wildcard segment that is not the final segment at construction', () => {
		expect(() => except('/files/*rest/edit', createEchoTerminal())).toThrow(ContractError)
	})
})
