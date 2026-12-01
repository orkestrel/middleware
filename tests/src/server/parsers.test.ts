import { MiddlewareValue } from '../../setup.js'
import type { MultipartPartInput } from '../../setupServer.js'
import { dirname, join } from 'node:path'
import { isError } from '@orkestrel/contract'
import { readFile, stat, unlink } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { waitForDelay } from '@orkestrel/test'
import { createScratch } from '@orkestrel/test/server'
import {
	isMultipartError,
	MULTIPART_MAX_BOUNDARY,
	MULTIPART_MAX_HEADER_BLOCK,
	MULTIPART_MAX_PREAMBLE,
	parseMultipartRequest,
} from '@src/server'
import {
	PNG_MAGIC,
	buildCancelTrackingMultipartRequest,
	buildMultipartBody,
	buildMultipartRequest,
} from '../../setupServer.js'

// ── parseMultipartRequest — the streaming state machine ─────────────────────

describe('parseMultipartRequest', () => {
	it('returns undefined untouched for a non-multipart request', async () => {
		const request = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{}',
		})
		await expect(parseMultipartRequest(request)).resolves.toBeUndefined()
	})

	it('parses fields and a genuine PNG file, staging under a random name', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const request = buildMultipartRequest([
				{ kind: 'field', name: 'title', value: 'hello' },
				{
					kind: 'file',
					name: 'avatar',
					filename: 'a.png',
					contentType: 'image/png',
					bytes: Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.from('rest')]),
				},
			])
			const body = await parseMultipartRequest(request, { directory: directory.path })
			expect(body).toBeDefined()
			if (body === undefined) throw new Error('Expected parsed body')
			expect(body.fields.title).toBe('hello')
			const files = body.files.avatar
			expect(files).toBeDefined()
			if (files === undefined) throw new Error('Expected avatar files')
			expect(files).toHaveLength(1)
			const file = files[0]
			expect(file).toBeDefined()
			if (file === undefined) throw new Error('Expected staged avatar file')
			expect(file.name).toBe('a.png')
			expect(file.path).not.toContain('a.png')
			const staged = await readFile(file.path)
			expect(staged.subarray(0, 8)).toEqual(Buffer.from(PNG_MAGIC))
		} finally {
			directory.destroy()
		}
	})

	it('preserves a traversal filename as metadata only, never as a path component', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const request = buildMultipartRequest([
				{
					kind: 'file',
					name: 'avatar',
					filename: '../../etc/passwd',
					contentType: 'text/plain',
					bytes: new TextEncoder().encode('x'),
				},
			])
			const body = await parseMultipartRequest(request, { directory: directory.path })
			expect(body).toBeDefined()
			const files = body?.files.avatar
			expect(files?.[0]?.name).toBe('../../etc/passwd')
			expect(files?.[0]?.path.includes('..')).toBe(false)
		} finally {
			directory.destroy()
		}
	})

	it('skips a dangerous field key (__proto__) without pollution', async () => {
		const request = buildMultipartRequest([{ kind: 'field', name: '__proto__', value: 'polluted' }])
		const body = await parseMultipartRequest(request)
		// `fields.__proto__` always reads as `Object.prototype` (the accessor
		// every plain object inherits) — the honest assertion is that
		// `__proto__` was never set as an OWN property (the actual pollution
		// vector), not that the accessor read resolves `undefined`.
		expect(Object.prototype.hasOwnProperty.call(body?.fields ?? {}, '__proto__')).toBe(false)
		const probe: Record<string, unknown> = {}
		expect(probe.polluted).toBeUndefined()
	})

	it('skips a dangerous file field-name (__proto__) without crashing, and leaves no orphaned temp file', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const request = buildMultipartRequest([
				{
					kind: 'file',
					name: '__proto__',
					filename: 'a.png',
					contentType: 'image/png',
					bytes: Buffer.from(PNG_MAGIC),
				},
			])
			const body = await parseMultipartRequest(request, { directory: directory.path })
			expect(body).toBeDefined()
			expect(Object.prototype.hasOwnProperty.call(body?.files ?? {}, '__proto__')).toBe(false)
			const probe: Record<string, unknown> = {}
			expect(probe.polluted).toBeUndefined()
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('rejects a declared-vs-sniffed mismatch under an allow-list (415)', async () => {
		const request = buildMultipartRequest([
			{
				kind: 'file',
				name: 'avatar',
				filename: 'a.png',
				contentType: 'image/png',
				bytes: new TextEncoder().encode('<script>evil</script>'),
			},
		])
		await expect(parseMultipartRequest(request, { allowed: ['image/png'] })).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'rejected',
		)
	})

	it('rejects a signature-less declared type even when listed', async () => {
		const request = buildMultipartRequest([
			{
				kind: 'file',
				name: 'note',
				filename: 'note.txt',
				contentType: 'text/plain',
				bytes: new TextEncoder().encode('plain text, no signature'),
			},
		])
		await expect(parseMultipartRequest(request, { allowed: ['text/plain'] })).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'rejected',
		)
	})

	it('rejects everything when the allow-list is empty', async () => {
		const request = buildMultipartRequest([
			{
				kind: 'file',
				name: 'avatar',
				filename: 'a.png',
				contentType: 'image/png',
				bytes: Buffer.from(PNG_MAGIC),
			},
		])
		await expect(parseMultipartRequest(request, { allowed: [] })).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'rejected',
		)
	})

	it('refuses a file the allow-list rejects before it stages a byte, short or long', async () => {
		const scratch = createScratch({ prefix: 'middleware-sniff-' })
		try {
			// A staging directory that does not exist: opening a staged file there fails with
			// ENOENT, so the type refusal can arrive only if no staged file was opened first.
			const directory = join(scratch.path, 'absent')
			const refusals = await Promise.all(
				[
					new TextEncoder().encode('<html>lamp oil and wick, long enough to sniff</html>'),
					new TextEncoder().encode('lamp'),
					new Uint8Array(0),
				].map(async (bytes) => {
					const request = buildMultipartRequest([
						{ kind: 'file', name: 'avatar', filename: 'a.png', contentType: 'image/png', bytes },
					])
					const [outcome] = await Promise.allSettled([
						parseMultipartRequest(request, { allowed: ['image/png'], directory }),
					])
					if (outcome.status === 'fulfilled') return 'parsed'
					return isMultipartError(outcome.reason) ? outcome.reason.code : String(outcome.reason)
				}),
			)
			expect(refusals).toEqual(['rejected', 'rejected', 'rejected'])
			expect(scratch.names()).toEqual([])
		} finally {
			scratch.destroy()
		}
	})

	it('reaches the staging directory for a file the allow-list admits (control)', async () => {
		const scratch = createScratch({ prefix: 'middleware-sniff-' })
		try {
			const request = buildMultipartRequest([
				{
					kind: 'file',
					name: 'avatar',
					filename: 'a.png',
					contentType: 'image/png',
					bytes: Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.from('lamp oil and wick')]),
				},
			])
			const [outcome] = await Promise.allSettled([
				parseMultipartRequest(request, {
					allowed: ['image/png'],
					directory: join(scratch.path, 'absent'),
				}),
			])
			expect(outcome.status).toBe('rejected')
			expect(outcome.status === 'rejected' && isMultipartError(outcome.reason)).toBe(false)
			expect(
				outcome.status === 'rejected' && isError(outcome.reason) && 'code' in outcome.reason
					? outcome.reason.code
					: undefined,
			).toBe('ENOENT')
		} finally {
			scratch.destroy()
		}
	})

	it('accepts a genuine sniff-matching on-list file with validated true', async () => {
		const request = buildMultipartRequest([
			{
				kind: 'file',
				name: 'avatar',
				filename: 'a.png',
				contentType: 'image/png',
				bytes: Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.from('rest of a real png')]),
			},
		])
		const body = await parseMultipartRequest(request, { allowed: ['image/png'] })
		expect(body).toBeDefined()
		const file = body?.files.avatar?.[0]
		expect(file).toBeDefined()
		expect(file?.validated).toBe(true)
		expect(file?.mime).toBe('image/png')
	})

	it('accepts a declared-vs-sniffed mismatch when sniffed type is allowed with validated false', async () => {
		const request = buildMultipartRequest([
			{
				kind: 'file',
				name: 'avatar',
				filename: 'a.jpg',
				contentType: 'image/jpeg',
				bytes: Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.from('rest of a real png')]),
			},
		])
		const body = await parseMultipartRequest(request, { allowed: ['image/png'] })
		expect(body).toBeDefined()
		const file = body?.files.avatar?.[0]
		expect(file).toBeDefined()
		expect(file?.mime).toBe('image/png')
		expect(file?.validated).toBe(false)
	})

	it('treats an empty-filename part as a silent no-op without staging, keying, or counting', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const request = buildMultipartRequest([
				{ kind: 'field', name: 'title', value: 'hello' },
				{ kind: 'file', name: 'avatar', filename: '', bytes: new Uint8Array(0) },
				{
					kind: 'file',
					name: 'other',
					filename: 'b.png',
					contentType: 'image/png',
					bytes: Buffer.from(PNG_MAGIC),
				},
			])
			const body = await parseMultipartRequest(request, { directory: directory.path })
			expect(body).toBeDefined()
			expect(body?.files.avatar).toBeUndefined()
			expect(body?.fields.title).toBe('hello')
			expect(body?.files.other?.[0]?.name).toBe('b.png')
			// Only the non-empty file part is staged on disk.
			expect(directory.names()).toHaveLength(1)
		} finally {
			directory.destroy()
		}
	})

	it('excludes empty-filename parts from the files limit count', async () => {
		const request = buildMultipartRequest([
			{ kind: 'file', name: 'a', filename: '', bytes: new Uint8Array(0) },
			{
				kind: 'file',
				name: 'b',
				filename: 'b.png',
				contentType: 'image/png',
				bytes: Buffer.from(PNG_MAGIC),
			},
		])
		const body = await parseMultipartRequest(request, { limits: { file: { count: 1 } } })
		expect(body?.files.b?.[0]?.name).toBe('b.png')
	})

	it('appends multiple files under one field name into an array', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const request = buildMultipartRequest([
				{
					kind: 'file',
					name: 'photos',
					filename: 'a.png',
					contentType: 'image/png',
					bytes: Buffer.from(PNG_MAGIC),
				},
				{
					kind: 'file',
					name: 'photos',
					filename: 'b.jpg',
					contentType: 'image/jpeg',
					bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
				},
			])
			const body = await parseMultipartRequest(request, { directory: directory.path })
			const files = body?.files.photos
			expect(files).toHaveLength(2)
			expect(files?.[0]?.name).toBe('a.png')
			expect(files?.[1]?.name).toBe('b.jpg')
			expect(directory.names()).toHaveLength(2)
		} finally {
			directory.destroy()
		}
	})

	it('rejects a preamble exceeding MULTIPART_MAX_PREAMBLE as malformed without buffering', async () => {
		const boundary = 'preamble-bnd'
		const chunkSize = 4096
		// Deliberately far larger than the cap ever lets through, so
		// a passing "rejected before the source was exhausted" assertion holds
		// for any chunk size rather than coupling to the exact chunk arithmetic.
		const totalChunks = 100_000
		const sent = new MiddlewareValue(0)
		const stream = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (sent.value >= totalChunks) {
					controller.close()
					return
				}
				sent.value += 1
				controller.enqueue(new TextEncoder().encode('x'.repeat(chunkSize)))
			},
		})
		const init: RequestInit & { readonly duplex: 'half' } = {
			method: 'POST',
			headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body: stream,
			duplex: 'half',
		}
		const request = new Request('http://test.local/x', init)
		const promise = parseMultipartRequest(request)
		await expect(promise).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'malformed',
		)
		const rejectedDuringFeed = sent.value < totalChunks
		// The cap is checked incrementally, per chunk — rejection happens well
		// before the source would have produced its full chunk count, proving
		// the scan is bounded rather than buffering the whole (never-arriving)
		// preamble.
		expect(rejectedDuringFeed).toBe(true)
	})

	it('rejects an oversized same-chunk preamble while accepting the exact limit', async () => {
		const boundary = 'same-chunk-preamble'
		const acceptedBody = `${'x'.repeat(MULTIPART_MAX_PREAMBLE)}--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\nvalue\r\n--${boundary}--\r\n`
		const accepted = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body: acceptedBody,
		})
		await expect(parseMultipartRequest(accepted)).resolves.toMatchObject({
			fields: { a: 'value' },
		})

		const rejectedBody = `${'x'.repeat(MULTIPART_MAX_PREAMBLE + 1)}--${boundary}--\r\n`
		const rejected = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body: rejectedBody,
		})
		await expect(parseMultipartRequest(rejected)).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'malformed',
		)
	})

	it('cancels the underlying reader on a mid-stream limit breach', async () => {
		const { request, cancelled } = buildCancelTrackingMultipartRequest([
			{ kind: 'file', name: 'avatar', filename: 'big.bin', bytes: new Uint8Array(1000) },
		])
		await expect(
			parseMultipartRequest(request, { limits: { file: { size: 10 } } }),
		).rejects.toSatisfy((error: unknown) => isMultipartError(error) && error.code === 'limit')
		expect(cancelled.value).toBe(true)
	})

	it('throws MultipartError on mid-upload request abort and clears the staging directory', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const bigFile = new Uint8Array(4000).fill(0x41)
			const { body, contentType } = buildMultipartBody([
				{ kind: 'file', name: 'avatar', filename: 'big.bin', bytes: bigFile },
			])
			const controller = new AbortController()
			const chunkSize = 64
			const offset = new MiddlewareValue(0)
			const abortedOnce = new MiddlewareValue(false)
			const stream = new ReadableStream<Uint8Array>({
				async pull(streamController) {
					if (offset.value >= body.length) {
						streamController.close()
						return
					}
					await waitForDelay(5)
					// Fire the abort only after at least one file chunk has already
					// been staged (offset.value > chunkSize guarantees a prior enqueue was
					// consumed and written to disk by the multipart parser).
					if (offset.value > chunkSize && !abortedOnce.value) {
						abortedOnce.value = true
						controller.abort()
					}
					const chunk = body.subarray(offset.value, offset.value + chunkSize)
					offset.value += chunkSize
					streamController.enqueue(chunk)
				},
			})
			// `duplex: 'half'` is required by the runtime for a streamed request
			// body but is absent from this project's DOM-sourced `RequestInit`
			// type (the DOM lib wins the global merge over `undici`'s richer
			// type) — an intersection annotation states the real runtime shape
			// without an `as` cast.
			const init: RequestInit & { readonly duplex: 'half' } = {
				method: 'POST',
				headers: { 'content-type': contentType },
				body: stream,
				signal: controller.signal,
				duplex: 'half',
			}
			const request = new Request('http://test.local/upload', init)
			await expect(parseMultipartRequest(request, { directory: directory.path })).rejects.toSatisfy(
				(error: unknown) => isMultipartError(error),
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('wakes a pending reader on abort, rejects malformed, and cleans staged bytes', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const boundary = 'pending-abort'
			const initial = new TextEncoder().encode(
				`--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n${'x'.repeat(256)}`,
			)
			const waiting = new AbortController()
			const pulls = new MiddlewareValue(0)
			const stream = new ReadableStream<Uint8Array>(
				{
					pull(streamController) {
						pulls.value += 1
						if (pulls.value === 1) {
							streamController.enqueue(initial)
							return
						}
						waiting.abort()
						return new Promise(() => {})
					},
				},
				{ highWaterMark: 0 },
			)
			const controller = new AbortController()
			const init: RequestInit & { readonly duplex: 'half' } = {
				method: 'POST',
				headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
				body: stream,
				signal: controller.signal,
				duplex: 'half',
			}
			const request = new Request('http://test.local/upload', init)
			const parsing = parseMultipartRequest(request, { directory: directory.path })
			await (waiting.signal.aborted
				? Promise.resolve()
				: new Promise<void>((resolve) =>
						waiting.signal.addEventListener('abort', () => resolve(), { once: true }),
					))
			expect(directory.names()).toHaveLength(1)
			controller.abort()
			await expect(parsing).rejects.toSatisfy(
				(error: unknown) => isMultipartError(error) && error.code === 'malformed',
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('trips the file-size limit mid-stream and cleans staged files', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const request = buildMultipartRequest([
				{ kind: 'file', name: 'avatar', filename: 'big.bin', bytes: new Uint8Array(1000) },
			])
			await expect(
				parseMultipartRequest(request, {
					limits: { file: { size: 10 } },
					directory: directory.path,
				}),
			).rejects.toSatisfy((error: unknown) => isMultipartError(error) && error.code === 'limit')
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('accepts a file exactly AT the file-size limit', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const request = buildMultipartRequest([
				{ kind: 'file', name: 'avatar', filename: 'big.bin', bytes: new Uint8Array(10) },
			])
			const body = await parseMultipartRequest(request, {
				limits: { file: { size: 10 } },
				directory: directory.path,
			})
			expect(body?.files.avatar?.[0]?.size).toBe(10)
		} finally {
			directory.destroy()
		}
	})

	it('trips the field-count limit', async () => {
		const request = buildMultipartRequest([
			{ kind: 'field', name: 'a', value: '1' },
			{ kind: 'field', name: 'b', value: '2' },
		])
		await expect(
			parseMultipartRequest(request, { limits: { field: { count: 1 } } }),
		).rejects.toSatisfy((error: unknown) => isMultipartError(error) && error.code === 'limit')
	})

	it('accepts exactly the field-count limit worth of fields', async () => {
		const request = buildMultipartRequest([
			{ kind: 'field', name: 'a', value: '1' },
			{ kind: 'field', name: 'b', value: '2' },
		])
		const body = await parseMultipartRequest(request, { limits: { field: { count: 2 } } })
		expect(body?.fields.a).toBe('1')
		expect(body?.fields.b).toBe('2')
	})

	it('trips the file-count limit', async () => {
		const request = buildMultipartRequest([
			{ kind: 'file', name: 'a', filename: 'a.txt', bytes: new TextEncoder().encode('x') },
			{ kind: 'file', name: 'b', filename: 'b.txt', bytes: new TextEncoder().encode('y') },
		])
		await expect(
			parseMultipartRequest(request, { limits: { file: { count: 1 } } }),
		).rejects.toSatisfy((error: unknown) => isMultipartError(error) && error.code === 'limit')
	})

	it('accepts exactly the file-count limit worth of files', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const request = buildMultipartRequest([
				{ kind: 'file', name: 'a', filename: 'a.txt', bytes: new TextEncoder().encode('x') },
			])
			const body = await parseMultipartRequest(request, {
				limits: { file: { count: 1 } },
				directory: directory.path,
			})
			expect(body?.files.a?.[0]?.name).toBe('a.txt')
		} finally {
			directory.destroy()
		}
	})

	it('allows an empty-filename part arriving after reaching the files limit without tripping it', async () => {
		const directory = createScratch({ prefix: 'middleware-multipart-' })
		try {
			const request = buildMultipartRequest([
				{ kind: 'file', name: 'a', filename: 'a.txt', bytes: new TextEncoder().encode('x') },
				{ kind: 'file', name: 'unused', filename: '', bytes: new Uint8Array(0) },
			])
			const body = await parseMultipartRequest(request, {
				limits: { file: { count: 1 } },
				directory: directory.path,
			})
			expect(body?.files.a?.[0]?.name).toBe('a.txt')
			expect(body?.files.unused).toBeUndefined()
			expect(directory.names()).toHaveLength(1)
		} finally {
			directory.destroy()
		}
	})

	it('trips the field-size limit', async () => {
		const request = buildMultipartRequest([{ kind: 'field', name: 'a', value: 'x'.repeat(100) }])
		await expect(
			parseMultipartRequest(request, { limits: { field: { size: 10 } } }),
		).rejects.toSatisfy((error: unknown) => isMultipartError(error) && error.code === 'limit')
	})

	it('accepts a field exactly AT the field-size limit', async () => {
		const request = buildMultipartRequest([{ kind: 'field', name: 'a', value: 'x'.repeat(10) }])
		const body = await parseMultipartRequest(request, { limits: { field: { size: 10 } } })
		expect(body?.fields.a).toBe('x'.repeat(10))
	})

	it('trips the total-size limit', async () => {
		const request = buildMultipartRequest([{ kind: 'field', name: 'a', value: 'x'.repeat(1000) }])
		await expect(parseMultipartRequest(request, { limits: { total: 50 } })).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'limit',
		)
	})

	it('accepts a body exactly AT the total-size limit (the full wire byte count, including boundary framing)', async () => {
		const parts: readonly MultipartPartInput[] = [
			{ kind: 'field', name: 'a', value: 'x'.repeat(10) },
		]
		const boundary = 'total-limit-bnd'
		const { body, contentType } = buildMultipartBody(parts, boundary)
		const request = new Request('http://test.local/upload', {
			method: 'POST',
			headers: { 'content-type': contentType },
			body: new Blob([Buffer.from(body)]),
		})
		const parsed = await parseMultipartRequest(request, { limits: { total: body.byteLength } })
		expect(parsed?.fields.a).toBe('x'.repeat(10))
	})

	it('rejects a malformed multipart stream missing its boundary marker', async () => {
		const boundary = `bnd-${Math.random()}`
		const request = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body: 'not a real multipart body at all',
		})
		await expect(parseMultipartRequest(request)).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'malformed',
		)
	})

	it('rejects a malformed multipart stream containing a nameless part', async () => {
		const boundary = 'bnd1'
		const body = `--${boundary}\r\nContent-Type: text/plain\r\n\r\nvalue\r\n--${boundary}--\r\n`
		const request = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body,
		})
		await expect(parseMultipartRequest(request)).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'malformed',
		)
	})

	it('rejects a malformed multipart stream with an unterminated boundary mid-part', async () => {
		const boundary = 'bnd2'
		const body = `--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\nvalue-no-terminator`
		const request = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body,
		})
		await expect(parseMultipartRequest(request)).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'malformed',
		)
	})

	it('rejects a malformed multipart stream with an oversized header block without a blank line', async () => {
		const boundary = 'bnd3'
		const oversizedHeaderLine = `X-Custom: ${'a'.repeat(20_000)}`
		const body = `--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n${oversizedHeaderLine}`
		const request = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body,
		})
		await expect(parseMultipartRequest(request)).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'malformed',
		)
	})

	it('refuses a boundary longer than RFC 2046 admits as malformed, and admits one at the limit', async () => {
		const parts: readonly MultipartPartInput[] = [{ kind: 'field', name: 'a', value: 'lamp' }]
		const admitted = buildMultipartRequest(parts, 'b'.repeat(MULTIPART_MAX_BOUNDARY))
		await expect(parseMultipartRequest(admitted)).resolves.toMatchObject({ fields: { a: 'lamp' } })
		const refused = buildMultipartRequest(parts, 'b'.repeat(MULTIPART_MAX_BOUNDARY + 1))
		await expect(parseMultipartRequest(refused)).rejects.toSatisfy(
			(error: unknown) =>
				isMultipartError(error) &&
				error.code === 'malformed' &&
				error.message === 'multipart boundary longer than 70 characters',
		)
		expect(MULTIPART_MAX_BOUNDARY).toBe(70)
	})

	it('rejects an oversized same-chunk header while accepting the exact limit', async () => {
		const boundary = 'same-chunk-header'
		const prefix = 'Content-Disposition: form-data; name="a"\r\nX-Custom: '
		const exactHeader = `${prefix}${'x'.repeat(MULTIPART_MAX_HEADER_BLOCK - prefix.length)}`
		const acceptedBody = `--${boundary}\r\n${exactHeader}\r\n\r\nvalue\r\n--${boundary}--\r\n`
		const accepted = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body: acceptedBody,
		})
		await expect(parseMultipartRequest(accepted)).resolves.toMatchObject({
			fields: { a: 'value' },
		})

		const oversizedHeader = `${exactHeader}x`
		const rejectedBody = `--${boundary}\r\n${oversizedHeader}\r\n\r\nvalue\r\n--${boundary}--\r\n`
		const rejected = new Request('http://test.local/x', {
			method: 'POST',
			headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body: rejectedBody,
		})
		await expect(parseMultipartRequest(rejected)).rejects.toSatisfy(
			(error: unknown) => isMultipartError(error) && error.code === 'malformed',
		)
	})
})

// ── Staging security — default directory + staged file permission bits ─────

describe('staging security', () => {
	it.runIf(process.platform !== 'win32')(
		'creates the default staging directory with mode 0o700',
		async () => {
			const request = buildMultipartRequest([
				{
					kind: 'file',
					name: 'avatar',
					filename: 'a.png',
					contentType: 'image/png',
					bytes: Buffer.from(PNG_MAGIC),
				},
			])
			const body = await parseMultipartRequest(request)
			const path = body?.files.avatar?.[0]?.path
			expect(path).toBeDefined()
			if (path === undefined) throw new Error('Expected staged path')
			const info = await stat(dirname(path))
			expect(info.mode & 0o777).toBe(0o700)
			await unlink(path)
		},
	)

	it.runIf(process.platform !== 'win32')(
		'writes a staged upload file with mode 0o600',
		async () => {
			const directory = createScratch({ prefix: 'middleware-multipart-' })
			try {
				const request = buildMultipartRequest([
					{
						kind: 'file',
						name: 'avatar',
						filename: 'a.png',
						contentType: 'image/png',
						bytes: Buffer.from(PNG_MAGIC),
					},
				])
				const body = await parseMultipartRequest(request, { directory: directory.path })
				const path = body?.files.avatar?.[0]?.path
				expect(path).toBeDefined()
				if (path === undefined) throw new Error('Expected staged path')
				const info = await stat(path)
				expect(info.mode & 0o777).toBe(0o600)
			} finally {
				directory.destroy()
			}
		},
	)
})
