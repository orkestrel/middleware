import { MiddlewareValue } from '../../setup.js'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ContractError } from '@orkestrel/contract'
import { createScratch } from '@orkestrel/test/server'
import {
	isMultipartError,
	MULTIPART_MAX_HEADER_BLOCK,
	MULTIPART_MAX_PREAMBLE,
	MultipartParser,
	resolveMultipartLimits,
	unlinkStagedFiles,
} from '@src/server'
import {
	COST_GROWTH_BOUND,
	FIELD_RUN_SIZE,
	buildChunkedStream,
	buildFieldDrip,
	buildMultipartBody,
	measureCostGrowth,
} from '../../setupServer.js'

// ============================================================================
//  @orkestrel/middleware — MultipartParser unit tests. Every case constructs
//  the state machine over a real chunked stream and reads both the refusal it
//  raises and the staging directory it leaves.
// ============================================================================

describe('MultipartParser preamble cap', () => {
	it('refuses a preamble larger than MULTIPART_MAX_PREAMBLE as malformed', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const boundary = 'parser-preamble'
			const payload = new TextEncoder().encode(
				`${'x'.repeat(MULTIPART_MAX_PREAMBLE + 1)}--${boundary}--\r\n`,
			)
			const parser = new MultipartParser(buildChunkedStream(payload, 4096), {
				signal: new AbortController().signal,
				boundary,
				limits: resolveMultipartLimits(undefined),
				directory: directory.path,
			})
			await expect(parser.parse()).rejects.toSatisfy(
				(error: unknown) => isMultipartError(error) && error.code === 'malformed',
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('accepts a preamble exactly at the cap', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const boundary = 'parser-preamble-exact'
			const payload = new TextEncoder().encode(
				`${'x'.repeat(MULTIPART_MAX_PREAMBLE)}--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n\r\nvalue\r\n--${boundary}--\r\n`,
			)
			const parser = new MultipartParser(buildChunkedStream(payload, 4096), {
				signal: new AbortController().signal,
				boundary,
				limits: resolveMultipartLimits(undefined),
				directory: directory.path,
			})
			await expect(parser.parse()).resolves.toMatchObject({ fields: { a: 'value' } })
		} finally {
			directory.destroy()
		}
	})
})

describe('MultipartParser header-block cap', () => {
	it('refuses a part header block larger than MULTIPART_MAX_HEADER_BLOCK as malformed', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const boundary = 'parser-header'
			const oversized = `X-Custom: ${'a'.repeat(MULTIPART_MAX_HEADER_BLOCK)}`
			const payload = new TextEncoder().encode(
				`--${boundary}\r\nContent-Disposition: form-data; name="a"\r\n${oversized}\r\n\r\nvalue\r\n--${boundary}--\r\n`,
			)
			const parser = new MultipartParser(buildChunkedStream(payload, 1024), {
				signal: new AbortController().signal,
				boundary,
				limits: resolveMultipartLimits(undefined),
				directory: directory.path,
			})
			await expect(parser.parse()).rejects.toSatisfy(
				(error: unknown) => isMultipartError(error) && error.code === 'malformed',
			)
			// The refusal lands while the headers are still being read, so no
			// temp file was ever opened for the part.
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('admits a header block exactly at the cap delivered one byte per chunk', async () => {
		const boundary = 'parser-header-drip'
		const prefix = 'Content-Disposition: form-data; name="a"\r\nX-Custom: '
		const block = `${prefix}${'x'.repeat(MULTIPART_MAX_HEADER_BLOCK - prefix.length)}`
		const [admitted, refused] = await Promise.allSettled(
			[block, `${block}x`].map((header) =>
				new MultipartParser(
					buildChunkedStream(
						new TextEncoder().encode(
							`--${boundary}\r\n${header}\r\n\r\nvalue\r\n--${boundary}--\r\n`,
						),
						1,
					),
					{
						signal: new AbortController().signal,
						boundary,
						limits: resolveMultipartLimits(undefined),
						directory: tmpdir(),
					},
				).parse(),
			),
		)
		expect(admitted).toMatchObject({ status: 'fulfilled', value: { fields: { a: 'value' } } })
		expect(
			refused?.status === 'rejected' &&
				isMultipartError(refused.reason) &&
				refused.reason.code === 'malformed',
		).toBe(true)
	})
})

describe('MultipartParser total-bytes cap', () => {
	it('refuses a body past the total cap and unlinks the file already staged', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const { body } = buildMultipartBody(
				[
					{
						kind: 'file',
						name: 'avatar',
						filename: 'big.bin',
						bytes: new Uint8Array(2000).fill(0x41),
					},
				],
				'parser-total',
			)
			// The cap sits below the body's own length, so it trips only after
			// the header block was parsed and the part's temp file opened.
			const limits = resolveMultipartLimits({ total: body.byteLength - 256 })
			const parser = new MultipartParser(buildChunkedStream(body, 64), {
				signal: new AbortController().signal,
				boundary: 'parser-total',
				limits,
				directory: directory.path,
			})
			await expect(parser.parse()).rejects.toSatisfy(
				(error: unknown) => isMultipartError(error) && error.code === 'limit',
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})
})

describe('MultipartParser abort mid-upload', () => {
	it('refuses as malformed and unlinks every staged file when the request aborts mid-part', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const boundary = 'parser-abort'
			const head = new TextEncoder().encode(
				`--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n${'x'.repeat(256)}`,
			)
			const controller = new AbortController()
			const pulls = new MiddlewareValue(0)
			const stream = new ReadableStream<Uint8Array>(
				{
					pull(streamController) {
						pulls.value += 1
						if (pulls.value === 1) {
							streamController.enqueue(head)
							return
						}
						// The part is staged and the parser is waiting for more
						// bytes: abort here and never resolve, so the abort — not
						// the source ending — is what the parser answers.
						controller.abort()
						return new Promise(() => {})
					},
				},
				{ highWaterMark: 0 },
			)
			const parser = new MultipartParser(stream, {
				signal: controller.signal,
				boundary,
				limits: resolveMultipartLimits(undefined),
				directory: directory.path,
			})
			await expect(parser.parse()).rejects.toSatisfy(
				(error: unknown) => isMultipartError(error) && error.code === 'malformed',
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('rejects and unlinks staged files when abort arrives while remaining parts are buffered', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const boundary = 'parser-buffered-abort'
			const png = Buffer.concat([
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				Buffer.alloc(64, 1),
			])
			const payload = Buffer.concat([
				Buffer.from(
					`--${boundary}\r\nContent-Disposition: form-data; name="a"; filename="1.png"\r\nContent-Type: image/png\r\n\r\n`,
				),
				png,
				Buffer.from(
					`\r\n--${boundary}\r\nContent-Disposition: form-data; name="b"; filename="2.png"\r\nContent-Type: image/png\r\n\r\n`,
				),
				png,
				Buffer.from(`\r\n--${boundary}--\r\n`),
			])
			const controller = new AbortController()
			const pulled = new MiddlewareValue(false)
			const stream = new ReadableStream<Uint8Array>({
				pull(streamController) {
					if (pulled.value) return
					pulled.value = true
					streamController.enqueue(payload)
					streamController.close()
				},
			})
			const parser = new MultipartParser(stream, {
				signal: controller.signal,
				boundary,
				limits: resolveMultipartLimits(undefined),
				directory: directory.path,
			})
			const parsing = parser.parse()
			await Promise.resolve()
			await Promise.resolve()
			await Promise.resolve()
			await Promise.resolve()
			controller.abort()
			await expect(parsing).rejects.toSatisfy(
				(error: unknown) => isMultipartError(error) && error.code === 'malformed',
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})
})

describe('MultipartParser staged-file cleanup', () => {
	it('unlinks the staged file when a rejected type ends the parse', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const { body } = buildMultipartBody(
				[
					{
						kind: 'file',
						name: 'avatar',
						filename: 'a.txt',
						contentType: 'text/plain',
						bytes: new TextEncoder().encode('plain text, no signature'),
					},
				],
				'parser-rejected',
			)
			const parser = new MultipartParser(buildChunkedStream(body, 64), {
				signal: new AbortController().signal,
				boundary: 'parser-rejected',
				limits: resolveMultipartLimits(undefined),
				allowed: ['image/png'],
				directory: directory.path,
			})
			await expect(parser.parse()).rejects.toSatisfy(
				(error: unknown) => isMultipartError(error) && error.code === 'rejected',
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})

	it('unlinks the staged file when the per-file size cap ends the parse', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const { body } = buildMultipartBody(
				[
					{
						kind: 'file',
						name: 'avatar',
						filename: 'big.bin',
						bytes: new Uint8Array(1000).fill(0x41),
					},
				],
				'parser-file-size',
			)
			const parser = new MultipartParser(buildChunkedStream(body, 64), {
				signal: new AbortController().signal,
				boundary: 'parser-file-size',
				limits: resolveMultipartLimits({ file: { size: 10 } }),
				directory: directory.path,
			})
			await expect(parser.parse()).rejects.toSatisfy(
				(error: unknown) => isMultipartError(error) && error.code === 'limit',
			)
			expect(directory.names()).toHaveLength(0)
		} finally {
			directory.destroy()
		}
	})
})

describe('MultipartParser field accounting', () => {
	it('parses a field delivered one byte per chunk exactly at its limit', async () => {
		await expect(buildFieldDrip(64)()).resolves.toEqual({
			files: {},
			fields: { note: 'a'.repeat(64) },
		})
	})

	it('grows linearly in a field delivered one byte per chunk, at the field limit', async () => {
		const growth = await measureCostGrowth(buildFieldDrip, FIELD_RUN_SIZE)
		expect(growth).toBeLessThan(COST_GROWTH_BOUND)
	})
})

describe('MultipartParser default directory', () => {
	it('stages under one process-owned directory across parsers when directory is omitted', async () => {
		const staged = await Promise.all(
			['parser-default-a', 'parser-default-b'].map(async (boundary) => {
				const { body } = buildMultipartBody(
					[
						{
							kind: 'file',
							name: 'avatar',
							filename: 'a.bin',
							bytes: new Uint8Array(32).fill(0x41),
						},
					],
					boundary,
				)
				return new MultipartParser(buildChunkedStream(body, 64), {
					signal: new AbortController().signal,
					boundary,
					limits: resolveMultipartLimits(undefined),
				}).parse()
			}),
		)
		try {
			const paths = staged.flatMap((body) => (body.files.avatar ?? []).map((file) => file.path))
			expect(paths).toHaveLength(2)
			const parents = paths.map((path) => dirname(path))
			expect(parents[1]).toBe(parents[0])
			expect(basename(parents[0] ?? '').startsWith('orkestrel-multipart-')).toBe(true)
			expect(dirname(parents[0] ?? '')).toBe(tmpdir())
			for (const path of paths) await expect(stat(path)).resolves.toMatchObject({ size: 32 })
		} finally {
			await Promise.all(staged.map((body) => unlinkStagedFiles(body)))
		}
	})
})

describe('MultipartParser option bag', () => {
	const valid = {
		signal: new AbortController().signal,
		boundary: 'parser-bag',
		limits: resolveMultipartLimits(undefined),
	}

	it.for([
		['a non-plain object', new Map([['boundary', 'parser-bag']])],
		['an undeclared key', { ...valid, extra: true }],
		['a missing signal', { boundary: valid.boundary, limits: valid.limits }],
		['a non-AbortSignal signal', { ...valid, signal: { aborted: false } }],
		['an empty boundary', { ...valid, boundary: '' }],
		['a boundary over 70 characters', { ...valid, boundary: 'b'.repeat(71) }],
		['a non-string boundary', { ...valid, boundary: 7 }],
		['a missing limits', { signal: valid.signal, boundary: valid.boundary }],
		[
			'a negative file size',
			{ ...valid, limits: { ...valid.limits, file: { size: -1, count: 1 } } },
		],
		[
			'a fractional file count',
			{ ...valid, limits: { ...valid.limits, file: { size: 1, count: 1.5 } } },
		],
		[
			'an unsafe field count',
			{
				...valid,
				limits: { ...valid.limits, field: { size: 1, count: Number.MAX_SAFE_INTEGER + 2 } },
			},
		],
		['a NaN total', { ...valid, limits: { ...valid.limits, total: Number.NaN } }],
		['an undeclared limits key', { ...valid, limits: { ...valid.limits, extra: 1 } }],
		['a non-array allowed', { ...valid, allowed: 'image/png' }],
		['a non-string allowed member', { ...valid, allowed: ['image/png', 7] }],
		['a non-string directory', { ...valid, directory: 7 }],
	])('refuses %s with a ContractError and leaves the stream unlocked', ([, bag]) => {
		const stream = new ReadableStream<Uint8Array>()
		expect(() => Reflect.construct(MultipartParser, [stream, bag])).toThrow(ContractError)
		expect(stream.locked).toBe(false)
	})

	it('admits a boundary of exactly 70 characters', () => {
		const stream = new ReadableStream<Uint8Array>()
		expect(() => new MultipartParser(stream, { ...valid, boundary: 'b'.repeat(70) })).not.toThrow()
	})
})

describe('MultipartParser single parse', () => {
	const boundary = 'parser-once'
	const { body } = buildMultipartBody(
		[{ kind: 'file', name: 'avatar', filename: 'a.bin', bytes: new Uint8Array(64).fill(0x41) }],
		boundary,
	)

	it('refuses a sequential second parse as structure and leaves the returned staged files', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const parser = new MultipartParser(buildChunkedStream(body, 64), {
				signal: new AbortController().signal,
				boundary,
				limits: resolveMultipartLimits(undefined),
				directory: directory.path,
			})
			const parsed = await parser.parse()
			const files = parsed.files.avatar ?? []
			expect(files).toHaveLength(1)
			await expect(parser.parse()).rejects.toSatisfy(
				(error: unknown) => error instanceof ContractError && error.code === 'structure',
			)
			expect(directory.names()).toHaveLength(1)
			for (const file of files) await expect(stat(file.path)).resolves.toMatchObject({ size: 64 })
		} finally {
			directory.destroy()
		}
	})

	it('refuses a concurrent second parse as structure and leaves the first parse intact', async () => {
		const directory = createScratch({ prefix: 'middleware-parser-' })
		try {
			const parser = new MultipartParser(buildChunkedStream(body, 64), {
				signal: new AbortController().signal,
				boundary,
				limits: resolveMultipartLimits(undefined),
				directory: directory.path,
			})
			const first = parser.parse()
			const second = parser.parse()
			await expect(second).rejects.toSatisfy(
				(error: unknown) => error instanceof ContractError && error.code === 'structure',
			)
			const parsed = await first
			const files = parsed.files.avatar ?? []
			expect(files).toHaveLength(1)
			expect(directory.names()).toHaveLength(1)
			for (const file of files) await expect(stat(file.path)).resolves.toMatchObject({ size: 64 })
		} finally {
			directory.destroy()
		}
	})
})
