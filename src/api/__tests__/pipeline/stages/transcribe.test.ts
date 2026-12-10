// Tests stage transcribe (ticket 03 — pipeline-step-spec §4.3): 6 phases
// encode → upload → submit → poll → download → normalize. Mock server
// Bun.serve cho Litterbox/DashScope submit/poll/download (spec effort §11 —
// external HTTP qua mock server); time-based (poll/backoff/timeout) qua seam
// injectable sleep/now/jitter (Bun 1.4.5 useFakeTimers KHÔNG intercept
// setTimeout async — đã verify; seam tương đương precedented từ llm.ts).
// Encode/normalize duration dùng ffmpeg/ffprobe thật trên fixture lavfi nhỏ.
// Không đụng DashScope/Litterbox thật (live verify là việc riêng).
import { mkdir, mkdtemp, exists, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../../db'
import { appConfig, projects, stageStates } from '../../../../db/schema'
import { DEFAULT_GLOBAL_CONFIG, getGlobalConfig, resolveProjectConfig, type GlobalConfig, type ResolvedProjectConfig } from '@api/config/global-config'
import type { StageContext } from '@api/pipeline/engine'
import { activeRunExists, evaluate, resetEngineForTests, runStage, waitForIdle } from '@api/pipeline/engine'
import { clearProjectBusForTests } from '@api/pipeline/events'
import { computeCacheKey } from '@api/pipeline/graph'
import type { Transcript } from '@api/pipeline/types'
import { clearTranscribeTestHooks, runTranscribe, setTranscribeTestHooks, transcribeStage, type TranscribeDeps } from '@api/pipeline/stages/transcribe'

// ── Mock server chung (Litterbox + DashScope submit/poll + result host) ─────

interface MockPollReply {
	status: number
	body: unknown
}

let server: Bun.Server<undefined>
let base = ''
let calls: string[] = [] // pathname mỗi request — assert không đốt HTTP khi fail sớm
let litterboxReply: () => Response
let tmpfilesReply: () => Response
let submitReply: () => Response
let pollQueue: MockPollReply[] // shift từng poll; hết queue → PENDING vô hạn (chờ timeout test)
let resultReply: () => Response

beforeEach(() => {
	calls = []
	litterboxReply = () => new Response('https://litter.catbox.moe/mock.mp3', { status: 200 })
	// Default 500 — test nào muốn fallback thành công tự override; nhờ vậy các
	// test "upload hỏng" cũ vẫn fail ở phase upload (cả 2 host cùng hỏng)
	tmpfilesReply = () => new Response('tmpfiles down', { status: 500 })
	submitReply = () =>
		new Response(JSON.stringify({ request_id: 'r', output: { task_id: 'mock-task-1', task_status: 'PENDING' } }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		})
	pollQueue = []
	resultReply = () => new Response('result fixture chưa set', { status: 500 })
	// Khởi lại trước khi serve — handler đọc biến module lúc request
	server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			const { pathname } = new URL(req.url)
			calls.push(pathname)
			if (pathname === '/resources/internals/api.php') return litterboxReply()
			if (pathname === '/tmpfiles/api/v1/upload') return tmpfilesReply()
			if (pathname === '/tmpfiles/page/x') {
				// Trang xem tmpfiles — chứa link /dl/ có token ký (direct URL thật)
				return new Response('<a href="https://tmpfiles.org/dl/mock-token/x/vocal.mp3">download</a>')
			}
			if (pathname === '/api/v1/services/audio/asr/transcription') return submitReply()
			if (pathname.startsWith('/api/v1/tasks/')) {
				const reply = pollQueue.shift()
				const body = reply ? reply.body : { output: { task_id: 'mock-task-1', task_status: 'PENDING' } }
				return new Response(JSON.stringify(body), { status: reply?.status ?? 200, headers: { 'content-type': 'application/json' } })
			}
			if (pathname === '/result.json') return resultReply()
			return new Response('mock không có route', { status: 404 })
		}
	})
	base = `http://127.0.0.1:${server.port}`
})

afterEach(() => server.stop(true))

// ── Fixture + fake StageContext (không DB — engine-level ở describe dưới) ───

const PID = '33333333-3333-4333-8333-333333333333'
let tempDir = ''
let projectDir = ''
const phases: string[] = []
const logs: string[] = []
const pids: Array<number | null> = []

// Fake clock — sleep ghi lại + kéo đồng hồ; now đọc đồng hồ (seam time-based)
let clock = 0
let sleeps: number[] = []
let jitterValue = 0

function makeDeps(): TranscribeDeps {
	return {
		fetchImpl: fetch,
		sleep: async (ms) => {
			sleeps.push(ms)
			clock += ms
		},
		now: () => clock,
		jitterMs: () => jitterValue,
		litterboxUrl: `${base}/resources/internals/api.php`,
		tmpfilesUrl: `${base}/tmpfiles/api/v1/upload`,
		dashscopeGateway: base
	}
}

function globalOf(overrides: Partial<GlobalConfig['transcribe']> = {}): GlobalConfig {
	const global = structuredClone(DEFAULT_GLOBAL_CONFIG)
	global.transcribe = { ...global.transcribe, apiKey: 'sk-test', ...overrides }
	return global
}

const configOf = (): ResolvedProjectConfig => ({
	sourceLanguage: 'zh',
	targetLanguage: 'vi',
	providerName: null,
	provider: null,
	voice: 'v',
	stylePrompt: null,
	outputs: { subtitles: true, dub: true },
	volumeVocal: 1,
	backgroundVolume: 0.25
})

async function makeCtx(opts: { vocal?: 'ok' | 'missing' | 'corrupt'; global?: GlobalConfig } = {}): Promise<StageContext> {
	await mkdir(projectDir, { recursive: true })
	if (opts.vocal === 'ok' || opts.vocal === undefined) await genFixtureWav(path.join(projectDir, 'vocal.wav'))
	else if (opts.vocal === 'corrupt') await writeFile(path.join(projectDir, 'vocal.wav'), 'đây không phải wav')
	return {
		projectId: PID,
		stageId: 'transcribe',
		projectDir,
		global: opts.global ?? globalOf(),
		config: configOf(),
		publishLog: (line) => logs.push(line),
		publishProgress: () => {},
		setPhase: async (phase) => {
			phases.push(phase)
		},
		setPid: async (pid) => {
			pids.push(pid)
		}
	}
}

// Fixture thật qua lavfi — vocal.wav chuẩn separate output (44.1 kHz stereo s16le, 1 s)
async function genFixtureWav(dst: string): Promise<void> {
	const proc = Bun.spawn(
		[
			'ffmpeg',
			'-hide_banner',
			'-nostdin',
			'-y',
			'-f',
			'lavfi',
			'-i',
			'sine=frequency=440:duration=1',
			'-ar',
			'44100',
			'-ac',
			'2',
			'-c:a',
			'pcm_s16le',
			dst
		],
		{ stdout: 'ignore', stderr: 'pipe', stdin: 'ignore' }
	)
	const exit = await proc.exited
	if (exit !== 0) throw new Error(`fixture vocal.wav gen fail: ${await new Response(proc.stderr).text()}`)
}

const phaseOf = (error: unknown): string => (error as Error & { phase?: string }).phase ?? ''

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-transcribe-'))
	process.env.PROJECTS_DIR = tempDir
	projectDir = path.join(tempDir, PID)
	phases.length = 0
	logs.length = 0
	pids.length = 0
	clock = 0
	sleeps = []
	jitterValue = 0
})

afterEach(async () => {
	clearTranscribeTestHooks()
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

// Provider result fixture (giống shape filetrans thật — literal độc lập)
function providerResult(): Response {
	return new Response(
		JSON.stringify({
			file_url: 'https://litter.catbox.moe/x.mp3',
			properties: {},
			sentences: [
				{
					sentence_id: 1,
					begin_time: 120,
					end_time: 3760,
					text: '小美去了江湖。',
					words: [
						{ text: '小美', begin_time: 120, end_time: 500, punctuation: '' },
						{ text: '去了', begin_time: 500, end_time: 1200, punctuation: '', confidence: 0.94 },
						{ text: '江湖', begin_time: 1200, end_time: 2200, punctuation: '。', confidence: 0.88 }
					]
				},
				{
					sentence_id: 2,
					begin_time: 4800,
					end_time: 7200,
					text: ' hello world ',
					words: [{ text: ' hello', begin_time: 4800, end_time: 5400, punctuation: '' }]
				}
			]
		}),
		{ status: 200, headers: { 'content-type': 'application/json' } }
	)
}

// ── encode ──────────────────────────────────────────────────────────────────

describe('phase encode', () => {
	test('vocal.wav thiếu → throw phase encode, không HTTP call', async () => {
		const ctx = await makeCtx({ vocal: 'missing' })
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('encode')
		expect((error as Error).message).toContain('vocal.wav')
		expect(calls).toHaveLength(0)
		expect(phases).toEqual([]) // fail trước cả phase event đầu
	})

	test('vocal.wav hỏng (text file) → ffmpeg fail → throw phase encode kèm stderrTail detail', async () => {
		const ctx = await makeCtx({ vocal: 'corrupt' })
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('encode')
		const detail = (error as Error & { detail?: { stderrTail?: string[] } }).detail
		expect(Array.isArray(detail?.stderrTail)).toBe(true)
		expect(detail?.stderrTail?.length).toBeGreaterThan(0)
		expect(phases).toEqual(['encode'])
	})
})

// ── upload ──────────────────────────────────────────────────────────────────

describe('phase upload', () => {
	test('Litterbox trả lỗi HTTP 500 → throw phase upload (encode đã chạy)', async () => {
		litterboxReply = () => new Response('litterbox down', { status: 500 })
		const ctx = await makeCtx()
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('upload')
		expect((error as Error).message).toContain('500')
		expect(phases).toEqual(['encode', 'upload'])
		expect(calls.filter((p) => p === '/resources/internals/api.php')).toHaveLength(1)
	})

	test('Litterbox trả plain text không phải URL (lỗi mềm status 200) → throw phase upload', async () => {
		litterboxReply = () => new Response('Cannot upload this file type', { status: 200 })
		const ctx = await makeCtx()
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('upload')
		expect((error as Error).message).toContain('Cannot upload this file type')
	})

	test('Litterbox chặn (412) + Tmpfiles fallback OK → stage chạy trọn 6 phase với direct URL tmpfiles', async () => {
		litterboxReply = () => new Response('Invalid uploader', { status: 412 })
		tmpfilesReply = () =>
			new Response(JSON.stringify({ status: 'success', data: { url: `${base}/tmpfiles/page/x` } }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		pollQueue = [{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: `${base}/result.json` } } }]
		resultReply = providerResult
		const ctx = await makeCtx()
		await runTranscribe(ctx, makeDeps())
		// Fallback 2 bước: upload + fetch trang xem cắt /dl/ link; URL đó đi vào
		// log upload (submit nhận qua param fileUrl)
		expect(calls).toContain('/tmpfiles/api/v1/upload')
		expect(calls).toContain('/tmpfiles/page/x')
		const uploadLog = logs.find((l) => l.startsWith('upload:'))
		expect(uploadLog).toContain('https://tmpfiles.org/dl/mock-token/x/vocal.mp3')
		expect(logs.some((l) => l.includes('litterbox hỏng') && l.includes('Invalid uploader'))).toBe(true)
		// Fallback thành công → flow đi trọn như happy path
		expect(phases).toEqual(['encode', 'upload', 'submit', 'poll', 'download', 'normalize'])
	})

	test('Cả Litterbox lẫn Tmpfiles hỏng → throw phase upload kèm CẢ HAI message', async () => {
		litterboxReply = () => new Response('Invalid uploader', { status: 412 })
		tmpfilesReply = () => new Response('tmpfiles over capacity', { status: 503 })
		const ctx = await makeCtx()
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('upload')
		expect((error as Error).message).toContain('Invalid uploader') // litterbox hỏng trước
		expect((error as Error).message).toContain('Tmpfiles')
		expect((error as Error).message).toContain('503')
	})
})

// ── submit ──────────────────────────────────────────────────────────────────

describe('phase submit', () => {
	test('apiKey rỗng → throw phase submit, KHÔNG HTTP call nào (không đốt upload)', async () => {
		const ctx = await makeCtx({ global: globalOf({ apiKey: '' }) })
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('submit')
		expect((error as Error).message).toContain('apiKey')
		expect(calls).toHaveLength(0)
	})

	test('DashScope submit HTTP 400 → throw phase submit kèm code/message', async () => {
		submitReply = () =>
			new Response(JSON.stringify({ code: 'InvalidParameter', message: 'bad url', request_id: 'r' }), { status: 400 })
		const ctx = await makeCtx()
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('submit')
		expect((error as Error).message).toContain('InvalidParameter')
		expect(phases).toEqual(['encode', 'upload', 'submit'])
	})
})

// ── poll — state machine + throttle backoff + timeout ───────────────────────

describe('phase poll', () => {
	test('PENDING→RUNNING→SUCCEEDED: log CHỈ khi state đổi (PENDING lặp không spam), interval đều pollIntervalMs', async () => {
		pollQueue = [
			{ status: 200, body: { output: { task_id: 't', task_status: 'PENDING' } } },
			{ status: 200, body: { output: { task_id: 't', task_status: 'PENDING' } } },
			{ status: 200, body: { output: { task_id: 't', task_status: 'RUNNING' } } },
			{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: `${base}/result.json` } } }
		]
		resultReply = providerResult
		const ctx = await makeCtx()
		await runTranscribe(ctx, makeDeps())

		const pollLogs = logs.filter((l) => l.startsWith('poll:'))
		expect(pollLogs).toEqual(['poll: PENDING', 'poll: RUNNING', 'poll: SUCCEEDED']) // PENDING lặp → 1 log duy nhất
		expect(phases).toEqual(['encode', 'upload', 'submit', 'poll', 'download', 'normalize'])
		// 3 poll chưa terminal → 3 sleep đều = pollIntervalMs default 3000 (không throttle)
		expect(sleeps).toEqual([3000, 3000, 3000])
	})

	test('task FAILED → throw phase poll, message kèm code/message provider, detail có taskId', async () => {
		pollQueue = [{ status: 200, body: { output: { task_id: 't', task_status: 'FAILED', code: 'ASR.Failed', message: 'audio decode error' } } }]
		const ctx = await makeCtx()
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('poll')
		expect((error as Error).message).toContain('ASR.Failed')
		expect((error as Error).message).toContain('audio decode error')
		expect((error as Error & { detail?: { taskId?: string } }).detail?.taskId).toBeTruthy()
	})

	test('status lạ (UNKNOWN) coi là terminal → throw phase poll (defensive)', async () => {
		pollQueue = [{ status: 200, body: { output: { task_id: 't', task_status: 'UNKNOWN' } } }]
		const ctx = await makeCtx()
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('poll')
		expect((error as Error).message).toContain('UNKNOWN')
	})

	test('429 throttle → backoff 2× + jitter, lần poll sau về interval thường (reset)', async () => {
		jitterValue = 123
		pollQueue = [
			{ status: 429, body: { code: 'Throttling', message: 'too fast' } },
			{ status: 200, body: { output: { task_id: 't', task_status: 'PENDING' } } },
			{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: `${base}/result.json` } } }
		]
		resultReply = providerResult
		const ctx = await makeCtx()
		await runTranscribe(ctx, makeDeps())
		// pollIntervalMs 3000 → throttle sleep = 3000*2 + 123 jitter; sau đó reset 3000
		expect(sleeps).toEqual([6000 + 123, 3000])
		expect(logs.some((l) => l.includes('429') && l.includes('backoff'))).toBe(true)
	})

	test('poll lỗi transport (5xx) cũng backoff rồi recovery', async () => {
		jitterValue = 0
		pollQueue = [
			{ status: 500, body: { message: 'boom' } },
			{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: `${base}/result.json` } } }
		]
		resultReply = providerResult
		const ctx = await makeCtx()
		await runTranscribe(ctx, makeDeps())
		expect(sleeps).toEqual([6000])
	})

	test('quá transcribe.timeoutMs → throw phase poll (không poll vô hạn)', async () => {
		const ctx = await makeCtx({ global: globalOf({ pollIntervalMs: 3000, timeoutMs: 10_000 }) })
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('poll')
		expect((error as Error).message).toContain('timeout')
		expect((error as Error).message).toContain('10000')
		// fake clock: sleep 3 s mỗi vòng, dừng ở mốc đầu tiên ≥ 10 s (tối đa trễ 1 interval)
		const totalSlept = sleeps.reduce((a, b) => a + b, 0)
		expect(totalSlept).toBeGreaterThanOrEqual(10_000)
		expect(totalSlept).toBeLessThanOrEqual(12_000)
	})
})

// ── download ────────────────────────────────────────────────────────────────

describe('phase download', () => {
	test('SUCCEEDED thiếu transcription_url → throw phase download', async () => {
		pollQueue = [{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED' } } }]
		const ctx = await makeCtx()
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('download')
		expect((error as Error).message).toContain('transcription_url')
	})

	test('download result HTTP 403 (URL hạn 24h chết) → throw phase download', async () => {
		pollQueue = [{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: `${base}/result.json` } } }]
		resultReply = () => new Response('expired', { status: 403 })
		const ctx = await makeCtx()
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('download')
		expect((error as Error).message).toContain('403')
	})
})

// ── normalize + artifact shape + temp cleanup ───────────────────────────────

describe('phase normalize', () => {
	test('happy path: transcript.json đúng shape chốt (duration từ ffprobe vocal.wav, language đã request)', async () => {
		pollQueue = [{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: `${base}/result.json` } } }]
		resultReply = providerResult
		const ctx = await makeCtx()
		await runTranscribe(ctx, makeDeps())

		const artifact = JSON.parse(await readFile(path.join(projectDir, 'transcript.json'), 'utf8')) as Transcript
		// fixture 1 s sine → ffprobe duration 1.0; language passthrough project config
		expect(artifact.duration).toBe(1)
		expect(artifact.language).toBe('zh')
		expect(artifact.segments).toEqual([
			{
				id: 'seg-001',
				start: 0.12,
				end: 3.76,
				text: '小美去了江湖。',
				speakerId: null,
				words: [
					{ text: '小美', start: 0.12, end: 0.5, punctuation: '', confidence: null },
					{ text: '去了', start: 0.5, end: 1.2, punctuation: '', confidence: 0.94 },
					{ text: '江湖', start: 1.2, end: 2.2, punctuation: '。', confidence: 0.88 }
				]
			},
			{
				id: 'seg-002',
				start: 4.8,
				end: 7.2,
				text: ' hello world ',
				speakerId: null,
				words: [{ text: ' hello', start: 4.8, end: 5.4, punctuation: '', confidence: null }]
			}
		])
		// không temp left — file tạm mp3 tự dọn (Litterbox remote tự hết hạn 72h)
		expect(await exists(path.join(projectDir, '.transcribe'))).toBe(false)
	})

	test('mọi sentence text rỗng → segments rỗng → fail non-empty gate (§2.3 — extract_terms là ngoại lệ duy nhất)', async () => {
		pollQueue = [{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: `${base}/result.json` } } }]
		resultReply = () =>
			new Response(JSON.stringify({ sentences: [{ sentence_id: 1, begin_time: 0, end_time: 500, text: '  ', words: [] }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		const ctx = await makeCtx()
		const error = await runTranscribe(ctx, makeDeps()).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('normalize')
		expect(await readFile(path.join(projectDir, 'transcript.json'), 'utf8').then(() => true, () => false)).toBe(false)
	})

	test('fail giữa chừng (upload 500) — temp mp3 vẫn được dọn (finally)', async () => {
		litterboxReply = () => new Response('litterbox down', { status: 500 })
		const ctx = await makeCtx()
		await runTranscribe(ctx, makeDeps()).catch(() => undefined)
		expect(await exists(path.join(projectDir, '.transcribe'))).toBe(false)
	})
})

// ── Executor qua hooks (seam cho engine-level tests) ────────────────────────

describe('transcribeStage — test hooks', () => {
	test('hooks set → executor thật chạy trên mock (seam engine-level dùng)', async () => {
		pollQueue = [{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: `${base}/result.json` } } }]
		resultReply = providerResult
		setTranscribeTestHooks({
			litterboxUrl: `${base}/resources/internals/api.php`,
		tmpfilesUrl: `${base}/tmpfiles/api/v1/upload`,
			dashscopeGateway: base,
			sleep: async () => {},
			now: () => clock,
			jitterMs: () => 0
		})
		const ctx = await makeCtx()
		await transcribeStage.run(ctx)
		expect(phases).toEqual(['encode', 'upload', 'submit', 'poll', 'download', 'normalize'])
		expect(calls.filter((p) => p === '/resources/internals/api.php')).toHaveLength(1)
		expect(await readFile(path.join(projectDir, 'transcript.json'), 'utf8')).toContain('seg-001')
	})
})

// ── Qua engine thật (DB dev) — done + HALT + error file đúng phase ──────────

describe('transcribe qua engine — done + HALT', () => {
	let runPrefix: string
	const projectRowIds: string[] = []
	let savedAppConfig: { data: Record<string, unknown> } | null | undefined
	let seededAppConfigData: Record<string, unknown> | null = null

	beforeEach(async () => {
		runPrefix = `hypercut-transcribe-${crypto.randomUUID().slice(0, 8)}-`
		resetEngineForTests()
		clearProjectBusForTests()
		// save & restore app_config — worktree khác đang chạy test song song cùng DB
		const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
		savedAppConfig = row ? { data: row.data } : null
		seededAppConfigData = null
	})

	afterEach(async () => {
		for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
		await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
		projectRowIds.length = 0
		if (savedAppConfig === null) {
			const [current] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
			if (current && seededAppConfigData && JSON.stringify(current.data) === JSON.stringify(seededAppConfigData)) {
				await db.delete(appConfig).where(eq(appConfig.id, 1))
			}
		} else if (savedAppConfig) {
			await db
				.insert(appConfig)
				.values({ id: 1, data: savedAppConfig.data, updatedAt: new Date() })
				.onConflictDoUpdate({ target: appConfig.id, set: { data: savedAppConfig.data, updatedAt: new Date() } })
		}
		savedAppConfig = undefined
		resetEngineForTests()
		clearProjectBusForTests()
	})

	// Project sẵn sàng chạy transcribe: upstream separate fulfilled (done +
	// cacheKey khớp) + original/vocal/background.wav thật trên disk + hooks mock
	async function projectReadyForTranscribe(opts: { apiKey: string } = { apiKey: 'sk-test' }): Promise<string> {
		const [row] = await db
			.insert(projects)
			.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
			.returning()
		projectRowIds.push(row.id)
		const pid = row.id
		const dir = path.join(tempDir, pid)
		await mkdir(dir, { recursive: true })
		for (const name of ['original.wav', 'vocal.wav', 'background.wav']) await genFixtureWav(path.join(dir, name))
		const data = { transcribe: { apiKey: opts.apiKey } }
		seededAppConfigData = data
		await db
			.insert(appConfig)
			.values({ id: 1, data, updatedAt: new Date() })
			.onConflictDoUpdate({ target: appConfig.id, set: { data, updatedAt: new Date() } })

		// upstream separate done: đủ outputs + status/cacheKey khớp key hiện tại
		await evaluate(pid)
		const [project] = await db.select().from(projects).where(eq(projects.id, pid))
		const global = await getGlobalConfig()
		const key = await computeCacheKey(pid, 'separate', {
			global,
			config: resolveProjectConfig(global, project)
		})
		expect(key).not.toBeNull()
		await db
			.update(stageStates)
			.set({ status: 'done', cacheKey: key, phase: null })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'separate')))
		return pid
	}

	async function readStates(pid: string): Promise<Record<string, { status: string; phase: string | null }>> {
		const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
		const map: Record<string, { status: string; phase: string | null }> = {}
		for (const r of rows) map[r.stageId] = { status: r.status, phase: r.phase }
		return map
	}

	// Hooks executor thật chạy trên mock server của file (fresh mỗi test)
	function hookMock(): void {
		setTranscribeTestHooks({
			litterboxUrl: `${base}/resources/internals/api.php`,
		tmpfilesUrl: `${base}/tmpfiles/api/v1/upload`,
			dashscopeGateway: base,
			sleep: async () => {},
			now: () => clock,
			jitterMs: () => 0
		})
	}

	test('happy path: transcribe done + transcript.json đúng shape + cacheKey ghi stage_states', async () => {
		const pid = await projectReadyForTranscribe()
		pollQueue = [{ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: `${base}/result.json` } } }]
		resultReply = providerResult
		hookMock()

		expect((await runStage(pid, 'transcribe')).ok).toBe(true)
		await waitForIdle(pid)

		const states = await readStates(pid)
		expect(states.transcribe?.status).toBe('done')
		const [row] = await db
			.select({ cacheKey: stageStates.cacheKey })
			.from(stageStates)
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'transcribe')))
		expect(row?.cacheKey).not.toBeNull()
		const artifact = JSON.parse(await readFile(path.join(tempDir, pid, 'transcript.json'), 'utf8')) as Transcript
		expect(artifact.language).toBe('zh')
		expect(artifact.segments[0]?.id).toBe('seg-001')
		expect(await readFile(path.join(tempDir, pid, 'errors', 'transcribe.json'), 'utf8').then(() => true, () => false)).toBe(false)
	})

	test('submit 400 → failed + errors/transcribe.json đúng phase submit + HALT downstream blocked', async () => {
		const pid = await projectReadyForTranscribe()
		submitReply = () =>
			new Response(JSON.stringify({ code: 'InvalidApiKey', message: 'bad key', request_id: 'r' }), { status: 401 })
		hookMock()

		expect((await runStage(pid, 'transcribe')).ok).toBe(true)
		await waitForIdle(pid)

		const states = await readStates(pid)
		expect(states.transcribe?.status).toBe('failed')
		expect(states.transcribe?.phase).toBe('submit')
		const error = JSON.parse(await readFile(path.join(tempDir, pid, 'errors', 'transcribe.json'), 'utf8')) as {
			stage: string
			phase: string
			message: string
		}
		expect(error.stage).toBe('transcribe')
		expect(error.phase).toBe('submit')
		expect(error.message).toContain('InvalidApiKey')
		// HALT dataflow: downstream không bao giờ ready
		expect(states.extract_terms?.status).toBe('blocked')
		expect(activeRunExists(pid)).toBe(false)
	})

	test('poll không bao giờ terminal + timeout nhỏ → failed đúng phase poll', async () => {
		const pid = await projectReadyForTranscribe()
		// pollQueue rỗng → PENDING vô hạn; timeoutMs nhỏ qua app_config
		const data = { transcribe: { apiKey: 'sk-test', timeoutMs: 3000, pollIntervalMs: 1000 } }
		seededAppConfigData = data
		await db
			.insert(appConfig)
			.values({ id: 1, data, updatedAt: new Date() })
			.onConflictDoUpdate({ target: appConfig.id, set: { data, updatedAt: new Date() } })
		// clock phải chạy khi sleep hook — giữ clock advances qua deps file-level
		setTranscribeTestHooks({
			litterboxUrl: `${base}/resources/internals/api.php`,
		tmpfilesUrl: `${base}/tmpfiles/api/v1/upload`,
			dashscopeGateway: base,
			sleep: async (ms) => {
				clock += ms
			},
			now: () => clock,
			jitterMs: () => 0
		})

		expect((await runStage(pid, 'transcribe')).ok).toBe(true)
		await waitForIdle(pid)

		const states = await readStates(pid)
		expect(states.transcribe?.status).toBe('failed')
		expect(states.transcribe?.phase).toBe('poll')
		const error = JSON.parse(await readFile(path.join(tempDir, pid, 'errors', 'transcribe.json'), 'utf8')) as {
			phase: string
			message: string
		}
		expect(error.phase).toBe('poll')
		expect(error.message).toContain('timeout')
	})
})
