import type { UploadInterface, UploadOptions } from './types.js'
import type { FileHandle } from 'node:fs/promises'
import { open } from 'node:fs/promises'
import { resolveOptionFields } from '@orkestrel/contract'
import { UPLOAD_OPTION_FIELDS } from './contracts.js'
import { MultipartError } from './errors.js'
import { detectMIME } from './helpers.js'

/**
 * Tracks one multipart file part's size and signature, and stages its bytes on disk only after the signature passes.
 *
 * @remarks
 * Bytes written before the head reaches 16 bytes are held in memory; the write that reaches 16 bytes stages the file. `stage` is the
 * explicit door for a part that ends before the head fills. `size` and `head` are read after the part's bytes were written.
 * `MultipartError` reports only faults raised while writing or staging; a refused option bag is a `ContractError`.
 *
 * @throws {ContractError} When the constructor refuses its options bag whole: a bag that is not a plain object, an undeclared key, a `limit` that is not a non-negative finite number, or an `allowed` that is not a string array
 *
 * @example
 * ```ts
 * import { Upload } from '@orkestrel/middleware'
 *
 * const upload = new Upload('/tmp/avatar.bin', { limit: 1_048_576 })
 * try {
 * 	await upload.write(Buffer.from('<chunk bytes>'))
 * 	await upload.stage()
 * } finally {
 * 	await upload.close()
 * }
 * ```
 */
export class Upload implements UploadInterface {
	readonly #path: string
	readonly #limit: number
	readonly #allowed: readonly string[] | undefined
	#handle: FileHandle | undefined
	#held: Buffer = Buffer.alloc(0)
	#head: Buffer = Buffer.alloc(0)
	#size = 0

	constructor(path: string, options: UploadOptions) {
		const resolved = resolveOptionFields(options, UPLOAD_OPTION_FIELDS, { door: 'Upload' })
		this.#path = path
		this.#limit = resolved.limit
		this.#allowed = resolved.allowed
	}

	get size(): number {
		return this.#size
	}

	get head(): Buffer {
		return this.#head
	}

	async write(chunk: Buffer): Promise<void> {
		this.#size += chunk.length
		if (this.#size > this.#limit)
			throw new MultipartError('limit', 'multipart file exceeds size limit')
		if (this.#handle !== undefined) {
			await this.#handle.write(chunk)
			return
		}
		this.#held = this.#held.length === 0 ? chunk : Buffer.concat([this.#held, chunk])
		if (this.#held.length >= 16) await this.stage()
	}

	async stage(): Promise<void> {
		if (this.#handle !== undefined) return
		this.#head = this.#held.subarray(0, 16)
		const detected = detectMIME(this.#head)
		if (
			this.#allowed !== undefined &&
			(detected === undefined || !this.#allowed.includes(detected))
		)
			throw new MultipartError('rejected', 'multipart file failed type validation')
		this.#handle = await open(this.#path, 'w', 0o600)
		await this.#handle.write(this.#held)
		this.#held = Buffer.alloc(0)
	}

	async close(): Promise<void> {
		await this.#handle?.close()
	}
}
