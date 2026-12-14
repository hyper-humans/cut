// DashScope filetrans client (ticket 03 — pipeline-step-spec §4.3): submit
// async task + poll task status + download result + normalize provider JSON →
// Transcript canonical. Pure REST qua Bun fetch (SDK chính thức chỉ
// Python/Java — spec). Adapter duy nhất biết shape provider — phòng đổi
// provider, backend type (types.ts Transcript*) không dính provider.
//
// Gateway: LIVE VERIFY ticket 03 — key của account (prefix sk-ws-) chỉ hợp lệ
// trên gateway INTERNATIONAL dashscope-intl.aliyuncs.com (submit → HTTP 200
// PENDING); gateway CN dashscope.aliyuncs.com từ chối 401 InvalidApiKey với
// cùng key (request_id làm bằng chứng trong ticket comment). Spec §4.3 flag
// "gateway host theo account console" — đây là host đã xác nhận. Key CN thì
// set gateway trên entry asrProviders (override config, hết flip hằng tay).
import type { AsrProviderEntry } from '../../config/global-config'
import type { AsrAdapter, AsrHttpDeps, AsrUploadInput } from './asr'
import { ensureUploadSize, uploadToLitterbox } from './litterbox'
import { uploadToTmpfiles } from './tmpfiles'
import { joinUrl } from './llm'
import type { Transcript, TranscriptSegment, TranscriptWord } from '../types'

// ── Hằng số ─────────────────────────────────────────────────────────────────

export const DASHSCOPE_GATEWAY = 'https://dashscope-intl.aliyuncs.com'

const SUBMIT_PATH = '/api/v1/services/audio/asr/transcription'
const TASK_PATH = '/api/v1/tasks'

// ── Lỗi transport có status — stage poll cần phân loại 429 (throttle) ───────

export class DashScopeHttpError extends Error {
	status: number

	constructor(message: string, status: number) {
		super(message)
		this.name = 'DashScopeHttpError'
		this.status = status
	}
}

function detailSnippet(text: string): string {
	return text ? ` — ${text.slice(0, 200)}` : ''
}

// ── Submit (phase submit) ───────────────────────────────────────────────────

export interface SubmitResult {
	taskId: string
	taskStatus: string
}

// POST {gateway}/api/v1/services/audio/asr/transcription — header
// X-DashScope-Async: enable + Authorization Bearer. Body chốt spec §4.3:
// {model, input.file_urls: [1 URL Litterbox], parameters.language: 1 giá trị}
// — KHÔNG language_hints, diarization off v1 (không gửi param đó).
export async function submitFileTranscription(opts: {
	gateway: string
	apiKey: string
	model: string
	fileUrl: string
	language: string
	fetchImpl?: typeof fetch
}): Promise<SubmitResult> {
	const fetchImpl = opts.fetchImpl ?? fetch
	let response: Response
	try {
		response = await fetchImpl(joinUrl(opts.gateway, SUBMIT_PATH), {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-dashscope-async': 'enable',
				authorization: `Bearer ${opts.apiKey}`
			},
			body: JSON.stringify({
				model: opts.model,
				input: { file_urls: [opts.fileUrl] },
				parameters: { language: opts.language }
			})
		})
	} catch (error) {
		throw new Error(`DashScope submit network lỗi: ${error instanceof Error ? error.message : String(error)}`)
	}
	const text = await response.text().catch(() => '')
	let data: { output?: { task_id?: unknown; task_status?: unknown }; code?: unknown; message?: unknown } = {}
	try {
		data = JSON.parse(text) as typeof data
	} catch {
		// body không phải JSON — lỗi theo status bên dưới
	}
	if (!response.ok) {
		const code = typeof data.code === 'string' ? data.code : ''
		const message = typeof data.message === 'string' ? data.message : ''
		throw new DashScopeHttpError(
			`DashScope submit HTTP ${response.status}${code ? ` [${code}]` : ''}${message ? ` ${message}` : ''}${detailSnippet(text)}`,
			response.status
		)
	}
	const taskId = data.output?.task_id
	if (typeof taskId !== 'string' || taskId.length === 0) {
		throw new Error(`DashScope submit response thiếu output.task_id${detailSnippet(text)}`)
	}
	const taskStatus = typeof data.output?.task_status === 'string' ? data.output.task_status : ''
	return { taskId, taskStatus }
}

// ── Poll (phase poll) ───────────────────────────────────────────────────────

export interface TaskStatus {
	taskStatus: string
	// Chỉ khi SUCCEEDED — URL result (hạn 24h — stage download NGAY, không lưu xa)
	transcriptionUrl?: string
	// Chỉ khi FAILED — vào detail error file
	code?: string
	message?: string
}

export async function getTask(opts: { gateway: string; apiKey: string; taskId: string; fetchImpl?: typeof fetch }): Promise<TaskStatus> {
	const fetchImpl = opts.fetchImpl ?? fetch
	let response: Response
	try {
		response = await fetchImpl(joinUrl(opts.gateway, `${TASK_PATH}/${encodeURIComponent(opts.taskId)}`), {
			method: 'GET',
			headers: { authorization: `Bearer ${opts.apiKey}` }
		})
	} catch (error) {
		throw new Error(`DashScope poll network lỗi: ${error instanceof Error ? error.message : String(error)}`)
	}
	const text = await response.text().catch(() => '')
	if (!response.ok) {
		throw new DashScopeHttpError(`DashScope poll HTTP ${response.status}${detailSnippet(text)}`, response.status)
	}
	let data: { output?: { task_status?: unknown; transcription_url?: unknown; code?: unknown; message?: unknown } } = {}
	try {
		data = JSON.parse(text) as typeof data
	} catch {
		throw new Error(`DashScope poll body không phải JSON${detailSnippet(text)}`)
	}
	const status = data.output?.task_status
	if (typeof status !== 'string' || status.length === 0) {
		throw new Error(`DashScope poll response thiếu output.task_status${detailSnippet(text)}`)
	}
	const out: TaskStatus = { taskStatus: status }
	if (typeof data.output?.transcription_url === 'string') out.transcriptionUrl = data.output.transcription_url
	if (typeof data.output?.code === 'string') out.code = data.output.code
	if (typeof data.output?.message === 'string') out.message = data.output.message
	return out
}

// ── Download (phase download — fetch NGAY khi SUCCEEDED, hạn 24h) ───────────

export async function fetchTranscriptionResult(opts: { url: string; fetchImpl?: typeof fetch }): Promise<unknown> {
	const fetchImpl = opts.fetchImpl ?? fetch
	let response: Response
	try {
		response = await fetchImpl(opts.url, { method: 'GET' })
	} catch (error) {
		throw new Error(`download result network lỗi: ${error instanceof Error ? error.message : String(error)}`)
	}
	const text = await response.text().catch(() => '')
	if (!response.ok) {
		throw new Error(`download result HTTP ${response.status}${detailSnippet(text)}`)
	}
	try {
		return JSON.parse(text) as unknown
	} catch {
		throw new Error(`download result body không phải JSON${detailSnippet(text)}`)
	}
}

// ── Normalize (phase normalize — pure conversion, shape chốt §4.3) ──────────
//
// Provider result (shape thật — LIVE VERIFY ticket 03): {file_url, properties:
// {audio_format…}, transcripts: [{channel_id, content_duration_in_milliseconds,
// text, sentences: [{sentence_id, begin_time, end_time, text, words: [{text,
// begin_time, end_time, punctuation, confidence}]}]}], usage}.
// Rules spec: id 'seg-XXX' padded từ sentence_id (thiếu → index); begin_time/
// end_time ms → seconds float; text/punctuation giữ nguyên bản provider (token
// tiếng Anh giữ space); confidence nullable; drop sentence text rỗng/
// whitespace-only; KHÔNG merge/cut pass; speakerId null reserved.

export interface NormalizeInput {
	duration: number // duration của vocal.wav (seconds float)
	language: string // language đã request (project config)
}

interface ProviderSentence {
	sentence_id?: unknown
	begin_time?: unknown
	end_time?: unknown
	text?: unknown
	words?: unknown
}

interface ProviderWord {
	text?: unknown
	begin_time?: unknown
	end_time?: unknown
	punctuation?: unknown
	confidence?: unknown
}

function msToSeconds(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
	return value / 1000
}

function sentenceId(sentence: ProviderSentence, index: number): string {
	const raw = typeof sentence.sentence_id === 'number' ? sentence.sentence_id : index + 1
	return `seg-${String(raw).padStart(3, '0')}`
}

export function normalizeTranscriptionResult(provider: unknown, input: NormalizeInput): Transcript {
	if (typeof provider !== 'object' || provider === null) {
		throw new Error('result DashScope không phải object — shape provider đổi?')
	}
	// Shape thật (LIVE VERIFY ticket 03 — filetrans qwen-audio): sentences[] nằm
	// trong transcripts[] per channel ({transcripts: [{channel_id, sentences:
	// [...]}]}). Mono 1 file = 1 task → 1 channel; flatten để phòng đa channel.
	// Fallback: sentences[] top-level (shape cũ/đơn giản) vẫn nhận.
	const root = provider as { sentences?: unknown; transcripts?: unknown }
	let sentences: unknown[]
	if (Array.isArray(root.transcripts)) {
		sentences = root.transcripts.flatMap((t) => {
			const list = (t as { sentences?: unknown })?.sentences
			return Array.isArray(list) ? list : []
		})
	} else if (Array.isArray(root.sentences)) {
		sentences = root.sentences
	} else {
		throw new Error('result DashScope thiếu transcripts[].sentences[] — shape provider đổi?')
	}
	const segments: TranscriptSegment[] = []
	const usedIds = new Set<string>()
	for (let i = 0; i < sentences.length; i++) {
		const sentence = sentences[i] as ProviderSentence
		const text = typeof sentence.text === 'string' ? sentence.text : ''
		// Defensive — drop sentence text rỗng/whitespace-only (spec §4.3)
		if (text.trim().length === 0) continue
		let id = sentenceId(sentence, i)
		// sentence_id tính per channel — đa channel có thể trùng; v1 mono không
		// xảy ra nhưng defensive: trùng → rơi về id theo index
		if (usedIds.has(id)) id = `seg-${String(i + 1).padStart(3, '0')}`
		usedIds.add(id)
		const words: TranscriptWord[] = Array.isArray(sentence.words)
			? (sentence.words as ProviderWord[]).map((word) => ({
					text: typeof word.text === 'string' ? word.text : '',
					start: msToSeconds(word.begin_time),
					end: msToSeconds(word.end_time),
					punctuation: typeof word.punctuation === 'string' ? word.punctuation : '',
					confidence: typeof word.confidence === 'number' && Number.isFinite(word.confidence) ? word.confidence : null
				}))
			: []
		segments.push({
			id,
			start: msToSeconds(sentence.begin_time),
			end: msToSeconds(sentence.end_time),
			text, // nguyên bản — không trim (words giữ space tiếng Anh)
			speakerId: null, // diarization off v1 — reserved (spec §8)
			words
		})
	}
	return { language: input.language, duration: input.duration, segments }
}

// ── Adapter — đăng ký vào ASR_ADAPTERS (providers/asr.ts) ───────────────────
// DashScope chỉ đọc file từ URL công khai → upload qua Litterbox + fallback
// Tmpfiles (cascade thuộc adapter — provider khác nhận upload trực tiếp sẽ
// implement khác, đây là lý do adapter phải là code riêng).

// Gateway cho submit/poll: entry.gateway (config per entry) override mặc định
// deps.dashscopeGateway (DASHSCOPE_GATEWAY).
function gatewayFor(deps: AsrHttpDeps, entry: AsrProviderEntry): string {
	return entry.gateway ?? deps.dashscopeGateway
}

async function uploadForDashscope(deps: AsrHttpDeps, input: AsrUploadInput): Promise<string> {
	ensureUploadSize(input.sizeBytes)
	try {
		return await uploadToLitterbox({
			fileName: input.fileName,
			content: input.content,
			url: deps.litterboxUrl,
			fetchImpl: deps.fetchImpl
		})
	} catch (litterboxError) {
		const litterboxMessage = litterboxError instanceof Error ? litterboxError.message : String(litterboxError)
		input.publishLog(`litterbox hỏng (${litterboxMessage.slice(0, 160)}) — fallback tmpfiles.org`)
		return await uploadToTmpfiles({
			fileName: input.fileName,
			content: input.content,
			url: deps.tmpfilesUrl,
			fetchImpl: deps.fetchImpl
		}).catch((error) => {
			const tmpfilesMessage = error instanceof Error ? error.message : String(error)
			throw new Error(
				`Tmpfiles upload (fallback) — Litterbox đã hỏng trước: ${litterboxMessage.slice(0, 120)} / ${tmpfilesMessage.slice(0, 120)}`
			)
		})
	}
}

export const dashscopeAsrAdapter: AsrAdapter = {
	kind: 'dashscope',
	upload: (deps, _entry, input) => uploadForDashscope(deps, input),
	submit: (deps, entry, input) =>
		submitFileTranscription({
			gateway: gatewayFor(deps, entry),
			apiKey: entry.apiKey,
			model: entry.model,
			fileUrl: input.fileUrl,
			language: input.language,
			fetchImpl: deps.fetchImpl
		}),
	getTask: (deps, entry, taskId) =>
		getTask({ gateway: gatewayFor(deps, entry), apiKey: entry.apiKey, taskId, fetchImpl: deps.fetchImpl }),
	fetchResult: (deps, _entry, url) => fetchTranscriptionResult({ url, fetchImpl: deps.fetchImpl }),
	normalize: normalizeTranscriptionResult
}
