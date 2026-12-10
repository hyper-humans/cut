// Litterbox upload (ticket 03 — pipeline-step-spec §4.3 phase upload + Phụ lục
// A): temp file host catbox.moe — POST https://litterbox.catbox.moe/resources/
// internals/api.php multipart (reqtype=fileupload, time=72h, fileToUpload) →
// URL công khai plain text. TTL 72h đủ cửa sổ poll + download (spec: file tạm
// tự hết hạn — KHÔNG cleanup phase); max 1 GB check TRƯỚC upload; không
// account/key. Pure fetch — không dependency.
//
// Multipart builder hand-rolled (không FormData) để bytes deterministic — test
// assert được exact form; binary file đi nguyên vẹn (latin1 decode 1:1).

// ── Hằng số (Phụ lục A pipeline-step-spec — hardcode, không config) ─────────

export const LITTERBOX_URL = 'https://litterbox.catbox.moe/resources/internals/api.php'
export const LITTERBOX_TTL = '72h'
export const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024 // 1 GB — encode 4h ≈ 240 MB « limit

// ── Multipart builder ───────────────────────────────────────────────────────

const LATIN1 = 'latin1'

export interface MultipartBody {
	contentType: string // 'multipart/form-data; boundary=…' — header Content-Type của POST
	body: Uint8Array
}

// Form đúng Litterbox: text parts (reqtype, time) rồi file part (fileToUpload,
// content-type audio/mpeg vì caller chỉ upload mp3 encode từ phase encode).
export function buildLitterboxMultipart(fileName: string, content: Uint8Array): MultipartBody {
	const boundary = `hypercut-${crypto.randomUUID().replaceAll('-', '')}`
	const head = new TextEncoder().encode(
		`--${boundary}\r\n` +
			`Content-Disposition: form-data; name="reqtype"\r\n\r\nfileupload\r\n` +
			`--${boundary}\r\n` +
			`Content-Disposition: form-data; name="time"\r\n\r\n${LITTERBOX_TTL}\r\n` +
			`--${boundary}\r\n` +
			`Content-Disposition: form-data; name="fileToUpload"; filename="${fileName}"\r\n` +
			`Content-Type: audio/mpeg\r\n\r\n`
	)
	const tail = new TextEncoder().encode(`\r\n--${boundary}--\r\n`)
	const body = new Uint8Array(head.length + content.length + tail.length)
	body.set(head, 0)
	body.set(content, head.length)
	body.set(tail, head.length + content.length)
	return { contentType: `multipart/form-data; boundary=${boundary}`, body }
}

// ── Size gate — check TRƯỚC upload (fail phase upload, không đốt request) ───

export function ensureUploadSize(sizeBytes: number): void {
	if (sizeBytes > MAX_UPLOAD_BYTES) {
		throw new Error(
			`file vượt giới hạn Litterbox 1 GB — size ${sizeBytes} bytes (encode mp3 4h ≈ 240 MB, vượt là input bất thường)`
		)
	}
}

// ── Upload ──────────────────────────────────────────────────────────────────

export interface UploadToLitterboxOptions {
	fileName: string
	content: Uint8Array
	// Override cho test (mock server Bun.serve) — default endpoint thật
	url?: string
	fetchImpl?: typeof fetch
}

// Response contract Litterbox: thành công = plain text URL công khai
// (https://litter.catbox.moe/…); lỗi = plain text message (status có thể vẫn
// 200). Bất kỳ response nào không parse ra URL http(s) → throw kèm body.
export async function uploadToLitterbox(opts: UploadToLitterboxOptions): Promise<string> {
	ensureUploadSize(opts.content.length)
	const { contentType, body } = buildLitterboxMultipart(opts.fileName, opts.content)
	const fetchImpl = opts.fetchImpl ?? fetch
	let response: Response
	try {
		response = await fetchImpl(opts.url ?? LITTERBOX_URL, {
			method: 'POST',
			headers: { 'content-type': contentType },
			body: body as unknown as BodyInit
		})
	} catch (error) {
		throw new Error(`Litterbox network lỗi: ${error instanceof Error ? error.message : String(error)}`)
	}
	const text = (await response.text().catch(() => '')).trim()
	if (!response.ok) {
		throw new Error(`Litterbox HTTP ${response.status}${text ? ` — ${text.slice(0, 200)}` : ''}`)
	}
	if (!/^https?:\/\//.test(text)) {
		throw new Error(`Litterbox không trả URL công khai${text ? ` — ${text.slice(0, 200)}` : ' — response rỗng'}`)
	}
	return text
}
