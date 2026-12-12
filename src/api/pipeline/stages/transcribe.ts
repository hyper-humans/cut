// Stage transcribe (pipeline-step-spec §4.3): vocal.wav → mp3 mono 128k (encode)
// → upload công khai (Litterbox 72h; chặn → fallback Tmpfiles 60 phút) →
// DashScope filetrans submit → poll (interval
// pollIntervalMs, backoff+jitter khi 429/throttle, timeout timeoutMs → failed)
// → download result NGAY khi SUCCEEDED (URL hạn 24h) → normalize pure
// conversion → transcript.json. KHÔNG progress % (spec cấm v1) — poll chỉ log
// khi state đổi. Re-run = encode + upload lại + submit task mới (không
// chunking, không retry per chunk). Diarization off v1 (speakerId null).
//
// Seam test (spec effort §11): HTTP qua deps.fetchImpl trỏ mock Bun.serve;
// time-based qua deps.sleep/deps.now/deps.jitterMs (Bun useFakeTimers không
// intercept setTimeout async — injectable clock là seam deterministic,
// precedented llm.ts). Engine-level tests dùng setTranscribeTestHooks.
import { mkdir, rm, stat } from 'node:fs/promises'
import * as path from 'node:path'

import { ensureUploadSize, uploadToLitterbox } from '../providers/litterbox'
import { TMPFILES_URL, uploadToTmpfiles } from '../providers/tmpfiles'
import {
	DASHSCOPE_GATEWAY,
	fetchTranscriptionResult,
	getTask,
	normalizeTranscriptionResult,
	submitFileTranscription,
	type TaskStatus
} from '../providers/dashscope'
import { ensureExit, runFfmpeg, stageError } from '../spawn'
import type { StageContext, StageExecutor } from '../engine'
import { probeMediaJson } from './demux'
import { LITTERBOX_URL } from '../providers/litterbox'
import { transcriptPath, vocalWavPath } from '../artifacts'
import type { Transcript } from '../types'

// ── Deps — seam test (mock server + fake clock) ─────────────────────────────

export interface TranscribeDeps {
	fetchImpl: typeof fetch
	sleep: (ms: number) => Promise<void>
	now: () => number
	// jitter cho backoff throttle (0..maxMs) — test inject hằng để deterministic
	jitterMs: (maxMs: number) => number
	litterboxUrl: string
	// Fallback host khi Litterbox chặn upload (412 "Invalid uploader" — block IP
	// datacenter/VPN, 2026-12). Retention 60 phút + max 100 MB (nhỏ hơn
	// Litterbox) — chỉ đủ cửa sổ submit + poll ASR thực tế.
	tmpfilesUrl: string
	dashscopeGateway: string
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function defaultDeps(): TranscribeDeps {
	return {
		fetchImpl: fetch,
		sleep: defaultSleep,
		now: () => Date.now(),
		jitterMs: (maxMs) => Math.floor(Math.random() * (maxMs + 1)),
		litterboxUrl: LITTERBOX_URL,
		tmpfilesUrl: TMPFILES_URL,
		dashscopeGateway: DASHSCOPE_GATEWAY
	}
}

// Hooks cho engine-level tests (executor thật chạy trên mock) — production
// không bao giờ set. Merge over defaults tại lúc executor run.
let testHooks: Partial<TranscribeDeps> | null = null

export function setTranscribeTestHooks(hooks: Partial<TranscribeDeps>): void {
	testHooks = hooks
}

export function clearTranscribeTestHooks(): void {
	testHooks = null
}

function resolveDeps(): TranscribeDeps {
	return { ...defaultDeps(), ...testHooks }
}

// ── Hằng số backoff poll (hardcode — nguyên tắc 12, không config) ───────────
// Spec: backoff + jitter khi throttle (429). Exponential 2^n chốt tại cap 8×
// base; jitter uniform 0..500 ms; áp cho cả transport error (5xx/network) —
// reset về interval thường khi 1 poll thành công.

const BACKOFF_CAP_MULTIPLIER = 8
const BACKOFF_JITTER_MAX_MS = 500

// Thư mục tạm cho mp3 encode trong project dir — KHÔNG thuộc layout artifact
// §1, rm trước & sau run (fail lẫn thành công). Litterbox remote tự hết hạn
// 72h — KHÔNG cleanup phase (spec).
const TRANSCRIBE_TEMP_DIR = '.transcribe'

// ── Poll state machine (phase poll) ─────────────────────────────────────────

interface PollOutcome {
	transcriptionUrl?: string
}

async function pollTask(
	deps: TranscribeDeps,
	opts: {
		gateway: string
		apiKey: string
		taskId: string
		pollIntervalMs: number
		timeoutMs: number
		publishLog: (line: string) => void
	}
): Promise<PollOutcome> {
	const startedAt = deps.now()
	const deadline = startedAt + opts.timeoutMs
	let lastLoggedStatus = ''
	let consecutiveErrors = 0

	const timeoutError = (): Error =>
		stageError('poll', `poll vượt transcribe.timeoutMs (${opts.timeoutMs}ms) — task chưa terminal`, {
			taskId: opts.taskId,
			timeoutMs: opts.timeoutMs,
			pollIntervalMs: opts.pollIntervalMs
		})

	for (;;) {
		if (deps.now() >= deadline) throw timeoutError()

		let res: TaskStatus
		try {
			res = await getTask({ gateway: opts.gateway, apiKey: opts.apiKey, taskId: opts.taskId, fetchImpl: deps.fetchImpl })
			consecutiveErrors = 0 // poll thành công — reset backoff
		} catch (error) {
			// Transport error (429 throttle / 5xx / network) — KHÔNG terminal:
			// backoff exponential + jitter rồi poll tiếp tới deadline.
			consecutiveErrors++
			const multiplier = Math.min(BACKOFF_CAP_MULTIPLIER, 2 ** consecutiveErrors)
			const delay = opts.pollIntervalMs * multiplier + deps.jitterMs(BACKOFF_JITTER_MAX_MS)
			const message = error instanceof Error ? error.message : String(error)
			if (deps.now() + delay >= deadline) throw timeoutError()
			opts.publishLog(`poll lỗi (${message.slice(0, 160)}) — backoff ${delay}ms`)
			await deps.sleep(delay)
			continue
		}

		// Log CHỈ khi state đổi (spec — không spam mỗi pollIntervalMs)
		if (res.taskStatus !== lastLoggedStatus) {
			opts.publishLog(`poll: ${res.taskStatus}`)
			lastLoggedStatus = res.taskStatus
		}

		if (res.taskStatus === 'SUCCEEDED') return { transcriptionUrl: res.transcriptionUrl }
		// PENDING/RUNNING → chờ tiếp. Mọi status khác là terminal-fail
		// (FAILED/CANCELED/UNKNOWN — defensive với status lạ của gateway).
		if (res.taskStatus !== 'PENDING' && res.taskStatus !== 'RUNNING') {
			throw stageError(
				'poll',
				`task DashScope ${res.taskStatus}${res.code ? ` [${res.code}]` : ''}${res.message ? ` ${res.message}` : ''}`,
				{ taskId: opts.taskId, code: res.code ?? null, message: res.message ?? null, taskStatus: res.taskStatus }
			)
		}
		await deps.sleep(opts.pollIntervalMs)
	}
}

// ── Helpers ─────────────────────────────────────────────────────────────────

// Map lỗi của client (litterbox/dashscope) → stage error đúng phase. Dùng trong
// .catch với hàm SYNC — ném lại ngay, không nuốt rejection.
function rethrow(phase: string, prefix: string, error: unknown): never {
	const message = error instanceof Error ? error.message : String(error)
	const source = error as { detail?: unknown; status?: number }
	throw stageError(phase, `${prefix}: ${message}`, { status: source?.status ?? null, detail: source?.detail ?? null })
}

// duration của vocal.wav (seconds float) — ffprobe format.duration. Input là
// artifact chuẩn separate (44.1 kHz stereo s16le) nên probe rẻ, chạy lúc
// normalize (normalize cần duration để ghi artifact).
async function probeWavDurationSeconds(wavPath: string, ctx: StageContext): Promise<number> {
	const probe = await probeMediaJson(wavPath, { publishLog: ctx.publishLog, setPid: ctx.setPid })
	const raw = probe.json?.format?.duration
	const seconds = typeof raw === 'string' ? Number(raw) : NaN
	if (probe.json === null || !Number.isFinite(seconds) || seconds <= 0) {
		throw stageError('normalize', 'không probe được duration vocal.wav (ffprobe fail / thiếu format.duration)', {
			exitCode: probe.exitCode
		})
	}
	return seconds
}

// ── Core 6 phases — executor thật gọi với deps thật; test inject deps ───────

export async function runTranscribe(ctx: StageContext, deps: TranscribeDeps): Promise<void> {
	// Ticket 05: model/pollIntervalMs/timeoutMs từ ctx.config (project row
	// materialized lúc tạo); CHỈ apiKey là credential — vẫn đọc global snapshot
	const cfg = ctx.config.transcribe
	const apiKey = ctx.global.transcribe.apiKey
	const language = ctx.config.sourceLanguage
	const vocalPath = vocalWavPath(ctx.projectId)
	const tempDir = path.join(ctx.projectDir, TRANSCRIBE_TEMP_DIR)

	// Checks sớm — fail TRƯỚC khi đốt network nào (error file đúng phase loại
	// fail: thiếu input → encode; thiếu key → submit):
	try {
		const s = await stat(vocalPath)
		if (!s.isFile() || s.size === 0) throw new Error('vocal.wav rỗng')
	} catch {
		throw stageError('encode', 'vocal.wav không đọc được — separate phải done trước', { stageId: 'transcribe' })
	}
	if (!apiKey) {
		throw stageError('submit', 'transcribe.apiKey chưa set — PUT /api/config {"transcribe":{"apiKey":"…"}}', {
			stageId: 'transcribe',
			model: cfg.model
		})
	}

	try {
		// ── Phase encode — vocal.wav → mp3 mono 128 kbps (4h ≈ 240 MB « 1 GB) ──
		await ctx.setPhase('encode')
		await rm(tempDir, { recursive: true, force: true })
		await mkdir(tempDir, { recursive: true })
		const mp3Path = path.join(tempDir, 'vocal.mp3')
		const encodeRes = await runFfmpeg(
			['-y', '-i', vocalPath, '-vn', '-ac', '1', '-b:a', '128k', mp3Path],
			'encode',
			'ffmpeg (encode mp3)',
			{
				onStderrLine: (line) => ctx.publishLog(line),
				onSpawn: (pid) => void ctx.setPid(pid)
			}
		)
		await ctx.setPid(null)
		ensureExit('encode', 'ffmpeg (encode mp3)', encodeRes, { source: vocalPath })
		const mp3Size = (await stat(mp3Path)).size
		ctx.publishLog(`encode: mp3 mono 128k ${mp3Size} bytes`)

		// ── Phase upload — Litterbox (TTL 72h, max 1 GB check trước upload);
		// chặn (412 "Invalid uploader" — block IP datacenter/VPN) → fallback
		// Tmpfiles (retention 60 phút, max 100 MB). Cả hai hỏng → throw phase
		// upload kèm cả 2 message. ──
		await ctx.setPhase('upload')
		ensureUploadSize(mp3Size)
		const content = new Uint8Array(await Bun.file(mp3Path).arrayBuffer())
		let publicUrl: string
		try {
			publicUrl = await uploadToLitterbox({
				fileName: 'vocal.mp3',
				content,
				url: deps.litterboxUrl,
				fetchImpl: deps.fetchImpl
			})
		} catch (litterboxError) {
			const litterboxMessage = litterboxError instanceof Error ? litterboxError.message : String(litterboxError)
			ctx.publishLog(`litterbox hỏng (${litterboxMessage.slice(0, 160)}) — fallback tmpfiles.org`)
			publicUrl = await uploadToTmpfiles({
				fileName: 'vocal.mp3',
				content,
				url: deps.tmpfilesUrl,
				fetchImpl: deps.fetchImpl
			}).catch((error) =>
				rethrow('upload', `Tmpfiles upload (fallback) — Litterbox đã hỏng trước: ${litterboxMessage.slice(0, 120)}`, error)
			)
		}
		ctx.publishLog(`upload: ${publicUrl}`)

		// ── Phase submit — DashScope filetrans async (1 file = 1 task) ──────
		await ctx.setPhase('submit')
		const submit = await submitFileTranscription({
			gateway: deps.dashscopeGateway,
			apiKey,
			model: cfg.model,
			fileUrl: publicUrl,
			language
		}).catch((error) => rethrow('submit', 'DashScope submit', error))
		ctx.publishLog(`submit: task_id=${submit.taskId} model=${cfg.model} language=${language}`)

		// ── Phase poll — PENDING/RUNNING tới terminal; log chỉ khi state đổi ─
		await ctx.setPhase('poll')
		const outcome = await pollTask(deps, {
			gateway: deps.dashscopeGateway,
			apiKey,
			taskId: submit.taskId,
			pollIntervalMs: cfg.pollIntervalMs,
			timeoutMs: cfg.timeoutMs,
			publishLog: (line) => ctx.publishLog(line)
		})

		// ── Phase download — fetch result NGAY (URL hạn 24h, không lưu xa) ──
		if (!outcome.transcriptionUrl) {
			throw stageError('download', 'task SUCCEEDED nhưng thiếu transcription_url — shape gateway đổi?', {
				taskId: submit.taskId
			})
		}
		await ctx.setPhase('download')
		const provider = await fetchTranscriptionResult({
			url: outcome.transcriptionUrl,
			fetchImpl: deps.fetchImpl
		}).catch((error) => rethrow('download', 'download result', error))

		// ── Phase normalize — pure conversion → transcript.json ────────────
		await ctx.setPhase('normalize')
		const duration = await probeWavDurationSeconds(vocalPath, ctx)
		let transcript: Transcript
		try {
			transcript = normalizeTranscriptionResult(provider, { duration, language })
		} catch (error) {
			// Shape provider đổi — fail đúng phase normalize (không rơi 'execute')
			rethrow('normalize', 'normalize result', error)
		}
		if (transcript.segments.length === 0) {
			// Non-empty gate (§2.3 — extract_terms là ngoại lệ duy nhất): ASR về 0
			// câu là bất thường, không nuốt.
			throw stageError('normalize', 'result DashScope không có sentence nào sau normalize — audio không có speech?', {
				taskId: submit.taskId,
				downloadUrl: outcome.transcriptionUrl
			})
		}
		await Bun.write(transcriptPath(ctx.projectId), JSON.stringify(transcript, null, 2))
		ctx.publishLog(`normalize: ${transcript.segments.length} segments → transcript.json`)
	} finally {
		// Temp mp3 không thuộc layout artifact — dọn cả khi fail (không cleanup
		// phase của file remote Litterbox — tự hết hạn 72h theo spec)
		await rm(tempDir, { recursive: true, force: true }).catch(() => {})
	}
}

// ── Executor (registry entry) ───────────────────────────────────────────────

export const transcribeStage: StageExecutor = {
	run: async (ctx: StageContext) => {
		await runTranscribe(ctx, resolveDeps())
	}
}
