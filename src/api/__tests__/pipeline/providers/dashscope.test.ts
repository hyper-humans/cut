// Tests DashScope filetrans client (ticket 03 — pipeline-step-spec §4.3 phases
// submit/poll/download + normalize): contract qua mock server Bun.serve —
// X-DashScope-Async: enable + Authorization Bearer, body {model, input.file_urls,
// parameters.language}, GET /api/v1/tasks/{id} state machine fields,
// transcription_url fetch ngay. Normalize là pure conversion — fixtures literal
// (ms→s, camelCase, padding ids, drop rỗng, confidence nullable) nguồn truth
// độc lập theo shape chốt §4.3. Không đụng DashScope thật.
import { beforeAll, afterAll, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG } from '@api/config/global-config'
import type { Transcript } from '@api/pipeline/types'
import { DASHSCOPE_GATEWAY, fetchTranscriptionResult, getTask, normalizeTranscriptionResult, submitFileTranscription } from '@api/pipeline/providers/dashscope'

const KEY = 'sk-test-key'
const MODEL = DEFAULT_GLOBAL_CONFIG.asrProviders.entries[0]?.model ?? 'qwen-audio-3.1-asr-flash-filetrans'

// ── submitFileTranscription — contract phase submit ─────────────────────────

describe('submitFileTranscription — mock server', () => {
	let server: Bun.Server<undefined>
	let last: { path: string; method: string; headers: Headers; body: unknown; calls: number } | null = null
	let respond: () => { status: number; body: unknown } = () => ({
		status: 200,
		body: { request_id: 'req-1', output: { task_id: 'task-abc', task_status: 'PENDING' } }
	})

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				const text = await req.text()
				last = {
					path: new URL(req.url).pathname,
					method: req.method,
					headers: req.headers,
					body: text ? JSON.parse(text) : null,
					calls: (last?.calls ?? 0) + 1
				}
				const out = respond()
				return new Response(JSON.stringify(out.body), { status: out.status, headers: { 'content-type': 'application/json' } })
			}
		})
	})
	afterAll(() => server.stop(true))

	test('POST /api/v1/services/audio/asr/transcription + headers async/bearer + body đúng form', async () => {
		respond = () => ({ status: 200, body: { request_id: 'r', output: { task_id: 't1', task_status: 'PENDING' } } })
		const result = await submitFileTranscription({
			gateway: `http://127.0.0.1:${server.port}`,
			apiKey: KEY,
			model: MODEL,
			fileUrl: 'https://litter.catbox.moe/x.mp3',
			language: 'zh'
		})
		expect(result).toEqual({ taskId: 't1', taskStatus: 'PENDING' })
		expect(last?.method).toBe('POST')
		expect(last?.path).toBe('/api/v1/services/audio/asr/transcription')
		expect(last?.headers.get('x-dashscope-async')).toBe('enable')
		expect(last?.headers.get('authorization')).toBe(`Bearer ${KEY}`)
		// body chốt: model + input.file_urls (1 URL) + parameters.language (MỘT giá
		// trị — không language_hints; diarization off v1 — không gửi param đó)
		expect(last?.body).toEqual({
			model: MODEL,
			input: { file_urls: ['https://litter.catbox.moe/x.mp3'] },
			parameters: { language: 'zh' }
		})
	})

	test('gateway default export là host intl — LIVE VERIFY ticket 03: key account (sk-ws-) chỉ hợp lệ trên dashscope-intl (CN 401 InvalidApiKey)', () => {
		expect(DASHSCOPE_GATEWAY).toBe('https://dashscope-intl.aliyuncs.com')
	})

	test('lỗi cấu hình HTTP 400 {code, message} → throw kèm status + code + message', async () => {
		respond = () => ({ status: 400, body: { code: 'InvalidParameter', message: 'bad file_urls', request_id: 'r' } })
		const error = await submitFileTranscription({
			gateway: `http://127.0.0.1:${server.port}`,
			apiKey: KEY,
			model: MODEL,
			fileUrl: 'https://litter.catbox.moe/x.mp3',
			language: 'zh'
		}).catch((e: unknown) => e)
		expect((error as Error).message).toContain('400')
		expect((error as Error).message).toContain('InvalidParameter')
		expect((error as Error).message).toContain('bad file_urls')
	})

	test('response thiếu output.task_id → throw (contract hỏng không nuốt)', async () => {
		respond = () => ({ status: 200, body: { request_id: 'r', output: {} } })
		const error = await submitFileTranscription({
			gateway: `http://127.0.0.1:${server.port}`,
			apiKey: KEY,
			model: MODEL,
			fileUrl: 'u',
			language: 'zh'
		}).catch((e: unknown) => e)
		expect((error as Error).message).toContain('task_id')
	})
})

// ── getTask — contract phase poll ───────────────────────────────────────────

describe('getTask — mock server', () => {
	let server: Bun.Server<undefined>
	let last: { path: string; headers: Headers } | null = null
	let respond: () => { status: number; body: unknown } = () => ({ status: 200, body: {} })

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			fetch: async (req) => {
				last = { path: new URL(req.url).pathname, headers: req.headers }
				const out = respond()
				return new Response(JSON.stringify(out.body), { status: out.status, headers: { 'content-type': 'application/json' } })
			}
		})
	})
	afterAll(() => server.stop(true))

	const call = () =>
		getTask({ gateway: `http://127.0.0.1:${server.port}`, apiKey: KEY, taskId: 'task-42' })

	test('PENDING → {taskStatus: PENDING}', async () => {
		respond = () => ({ status: 200, body: { request_id: 'r', output: { task_id: 'task-42', task_status: 'PENDING' } } })
		expect(await call()).toEqual({ taskStatus: 'PENDING' })
		expect(last?.path).toBe('/api/v1/tasks/task-42')
		expect(last?.headers.get('authorization')).toBe(`Bearer ${KEY}`)
	})

	test('RUNNING → {taskStatus: RUNNING}', async () => {
		respond = () => ({ status: 200, body: { output: { task_id: 't', task_status: 'RUNNING' } } })
		expect(await call()).toEqual({ taskStatus: 'RUNNING' })
	})

	test('SUCCEEDED + transcription_url → kèm URL (fetch ngay ở phase download)', async () => {
		respond = () => ({
			status: 200,
			body: { output: { task_id: 't', task_status: 'SUCCEEDED', transcription_url: 'https://dashscope-result.oss.aliyuncs.com/r.json' } }
		})
		expect(await call()).toEqual({
			taskStatus: 'SUCCEEDED',
			transcriptionUrl: 'https://dashscope-result.oss.aliyuncs.com/r.json'
		})
	})

	test('SUCCEEDED thiếu transcription_url → trả SUCCEEDED không URL (stage tự fail download)', async () => {
		respond = () => ({ status: 200, body: { output: { task_id: 't', task_status: 'SUCCEEDED' } } })
		const out = await call()
		expect(out.taskStatus).toBe('SUCCEEDED')
		expect(out.transcriptionUrl).toBeUndefined()
	})

	test('FAILED kèm code/message → trả đủ cho error file detail', async () => {
		respond = () => ({
			status: 200,
			body: { output: { task_id: 't', task_status: 'FAILED', code: 'ASR.Failed', message: 'audio decode error' } }
		})
		expect(await call()).toEqual({ taskStatus: 'FAILED', code: 'ASR.Failed', message: 'audio decode error' })
	})

	test('HTTP 429 → throw đánh dấu throttle (status 429 giữ nguyên cho backoff)', async () => {
		respond = () => ({ status: 429, body: { code: 'Throttling', message: 'requests too fast' } })
		const error = await call().catch((e: unknown) => e)
		expect((error as Error & { status?: number }).status).toBe(429)
	})

	test('HTTP 500 → throw status 500', async () => {
		respond = () => ({ status: 500, body: { message: 'boom' } })
		const error = await call().catch((e: unknown) => e)
		expect((error as Error & { status?: number }).status).toBe(500)
	})
})

// ── fetchTranscriptionResult — phase download (fetch NGAY, hạn 24h) ─────────

describe('fetchTranscriptionResult — mock server', () => {
	let server: Bun.Server<undefined>
	let calls = 0
	let respond: () => { status: number; body: string } = () => ({ status: 200, body: '{"ok":true}' })

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			fetch: async () => {
				calls++
				const out = respond()
				return new Response(out.body, { status: out.status })
			}
		})
	})
	afterAll(() => server.stop(true))

	test('GET url → JSON nguyên bản (provider shape — normalize ở bước riêng)', async () => {
		respond = () => ({ status: 200, body: '{"file_url":"u","transcripts":[]}' })
		const raw = await fetchTranscriptionResult({ url: `http://127.0.0.1:${server.port}/r.json` })
		expect(raw).toEqual({ file_url: 'u', transcripts: [] })
		expect(calls).toBe(1)
	})

	test('HTTP fail → throw', async () => {
		respond = () => ({ status: 403, body: 'expired' })
		const error = await fetchTranscriptionResult({ url: `http://127.0.0.1:${server.port}/r.json` }).catch((e: unknown) => e)
		expect((error as Error).message).toContain('403')
	})

	test('body không phải JSON → throw', async () => {
		respond = () => ({ status: 200, body: 'not json' })
		const error = await fetchTranscriptionResult({ url: `http://127.0.0.1:${server.port}/r.json` }).catch((e: unknown) => e)
		expect((error as Error).message.toLowerCase()).toContain('json')
	})
})

// ── normalizeTranscriptionResult — pure conversion (shape chốt §4.3) ────────
// Fixtures literal nguồn truth độc lập — KHÔNG recomputed theo cách code tính.

describe('normalizeTranscriptionResult', () => {
	const base = { duration: 12.5, language: 'zh' }

	test('sentences[] → segments: id padded từ sentence_id, begin_time/end_time ms→s float', () => {
		const transcript = normalizeTranscriptionResult(
			{
				sentences: [
					{ sentence_id: 1, begin_time: 120, end_time: 3760, text: '小美去了江湖', words: [] },
					{ sentence_id: 12, begin_time: 4000, end_time: 9000, text: '他见到了美姐', words: [] }
				]
			},
			base
		)
		expect(transcript.language).toBe('zh')
		expect(transcript.duration).toBe(12.5)
		expect(transcript.segments).toEqual([
			{
				id: 'seg-001', // sentence_id 1 → padded 3 chữ số
				start: 0.12,
				end: 3.76,
				text: '小美去了江湖',
				speakerId: null, // diarization off v1 — reserved
				words: []
			},
			{
				id: 'seg-012',
				start: 4,
				end: 9,
				text: '他见到了美姐',
				speakerId: null,
				words: []
			}
		])
	})

	test('words[] giữ text/punctuation nguyên bản provider (token tiếng Anh giữ space) + ms→s', () => {
		const transcript = normalizeTranscriptionResult(
			{
				sentences: [
					{
						sentence_id: 3,
						begin_time: 0,
						end_time: 2000,
						text: ' hello world. 你好 ',
						words: [
							{ text: ' hello', begin_time: 0, end_time: 320, punctuation: '' },
							{ text: 'world', begin_time: 320, end_time: 700, punctuation: '.' },
							{ text: ' 你好', begin_time: 1500, end_time: 2000, punctuation: '' }
						]
					}
				]
			},
			base
		)
		// text nguyên bản — không trim, không merge/cut pass (Alibaba tự segmentation)
		expect(transcript.segments[0]?.text).toBe(' hello world. 你好 ')
		expect(transcript.segments[0]?.words).toEqual([
			{ text: ' hello', start: 0, end: 0.32, punctuation: '', confidence: null },
			{ text: 'world', start: 0.32, end: 0.7, punctuation: '.', confidence: null },
			{ text: ' 你好', start: 1.5, end: 2, punctuation: '', confidence: null }
		])
	})

	test('confidence: number giữ nguyên; thiếu/không phải số → null (nullable, flag spec)', () => {
		const transcript = normalizeTranscriptionResult(
			{
				sentences: [
					{
						sentence_id: 1,
						begin_time: 0,
						end_time: 1000,
						text: 'a b',
						words: [
							{ text: 'a', begin_time: 0, end_time: 500, punctuation: '', confidence: 0.987 },
							{ text: 'b', begin_time: 500, end_time: 1000, punctuation: '' }
						]
					}
				]
			},
			base
		)
		expect(transcript.segments[0]?.words[0]?.confidence).toBe(0.987)
		expect(transcript.segments[0]?.words[1]?.confidence).toBeNull()
	})

	test('drop sentence text rỗng / whitespace-only (defensive) — words không cứu text rỗng', () => {
		const transcript = normalizeTranscriptionResult(
			{
				sentences: [
					{ sentence_id: 1, begin_time: 0, end_time: 1000, text: '', words: [{ text: 'x', begin_time: 0, end_time: 1, punctuation: '' }] },
					{ sentence_id: 2, begin_time: 1000, end_time: 2000, text: '   ', words: [] },
					{ sentence_id: 3, begin_time: 2000, end_time: 3000, text: 'giữ lại', words: [] }
				]
			},
			base
		)
		expect(transcript.segments).toHaveLength(1)
		expect(transcript.segments[0]?.id).toBe('seg-003') // padding theo sentence_id gốc, không re-index
	})

	test('sentence_id thiếu → fallback theo index (padded)', () => {
		const transcript = normalizeTranscriptionResult(
			{
				sentences: [
					{ begin_time: 0, end_time: 1000, text: 'a', words: [] },
					{ begin_time: 1000, end_time: 2000, text: 'b', words: [] }
				]
			},
			base
		)
		expect(transcript.segments.map((s) => s.id)).toEqual(['seg-001', 'seg-002'])
	})

	test('begin_time/end_time thiếu hoặc rác → 0 (không NaN vào artifact)', () => {
		const transcript = normalizeTranscriptionResult(
			{ sentences: [{ sentence_id: 1, text: 'x', words: [] }] },
			base
		)
		expect(transcript.segments[0]?.start).toBe(0)
		expect(transcript.segments[0]?.end).toBe(0)
	})

	test('words thiếu field begin_time → 0; punctuation thiếu → ""', () => {
		const transcript = normalizeTranscriptionResult(
			{ sentences: [{ sentence_id: 1, begin_time: 0, end_time: 100, text: 'x', words: [{ text: 'x' }] }] },
			base
		)
		expect(transcript.segments[0]?.words[0]).toEqual({ text: 'x', start: 0, end: 0, punctuation: '', confidence: null })
	})

	test('sentences[] rỗng → segments [] (stage tự fail non-empty gate — không nuốt)', () => {
		const transcript = normalizeTranscriptionResult({ sentences: [] }, base)
		expect(transcript.segments).toEqual([])
	})

	test('provider shape sai hoàn toàn (không phải object) → throw', () => {
		expect(() => normalizeTranscriptionResult(null, base)).toThrow()
		expect(() => normalizeTranscriptionResult('nope', base)).toThrow()
		expect(() => normalizeTranscriptionResult({ noSentences: true }, base)).toThrow()
	})

	test('shape transcript đúng canonical TS (backend type — không phải type provider)', () => {
		const transcript: Transcript = normalizeTranscriptionResult(
			{
				sentences: [
					{
						sentence_id: 1,
						begin_time: 0,
						end_time: 1000,
						text: 't',
						words: [{ text: 't', begin_time: 0, end_time: 1000, punctuation: '。', confidence: 1 }]
					}
				]
			},
			{ duration: 1, language: 'zh' }
		)
		// đúng bộ keys chốt — không thêm field lạ từ provider (VD begin_time leak)
		expect(Object.keys(transcript).sort()).toEqual(['duration', 'language', 'segments'])
		expect(Object.keys(transcript.segments[0]!).sort()).toEqual(['end', 'id', 'speakerId', 'start', 'text', 'words'])
		expect(Object.keys(transcript.segments[0]!.words[0]!).sort()).toEqual(['confidence', 'end', 'punctuation', 'start', 'text'])
	})
})

describe('normalizeTranscriptionResult — shape thật filetrans (LIVE VERIFY ticket 03)', () => {
	// Fixture theo contract THẬT ghi được từ gateway dashscope-intl (task
	// 218e3f8e… SUCCEEDED — rút gọn, giá trị literal giữ nguyên): result có
	// transcripts[] per channel, sentences[] nằm trong đó.
	const REAL_SHAPE = {
		file_url: 'https://litter.catbox.moe/x.mp3',
		properties: { audio_format: 'mp3', channels: [0], original_sampling_rate: 44100, original_duration_in_milliseconds: 59999 },
		transcripts: [
			{
				channel_id: 0,
				content_duration_in_milliseconds: 51130,
				text: '星源古墟之内。生物战甲表面布满了密密麻麻的裂纹。',
				sentences: [
					{
						begin_time: 320,
						end_time: 17480,
						text: '星源古墟之内。',
						sentence_id: 1,
						words: [
							{ begin_time: 320, end_time: 480, text: '星', punctuation: '', confidence: 1 },
							{ begin_time: 480, end_time: 680, text: '源', punctuation: '', confidence: 1 }
						]
					},
					{
						begin_time: 55130,
						end_time: 59980,
						text: '生物战甲表面布满了密密麻麻的裂纹。',
						sentence_id: 2,
						words: [{ begin_time: 55130, end_time: 59980, text: '生物战甲', punctuation: '', confidence: 1 }]
					}
				]
			}
		],
		usage: { input_tokens: 692, output_tokens: 197, total_Tokens: 889 }
	}

	test('transcripts[].sentences[] (wrapper per channel) → segments phẳng đúng ms→s', () => {
		const transcript = normalizeTranscriptionResult(REAL_SHAPE, { duration: 59.999887, language: 'zh' })
		expect(transcript.segments.map((s) => s.id)).toEqual(['seg-001', 'seg-002'])
		expect(transcript.segments[0]).toMatchObject({ start: 0.32, end: 17.48 })
		expect(transcript.segments[1]).toMatchObject({ start: 55.13, end: 59.98 })
		// confidence thật từ provider (luôn 1 với model này — LIVE VERIFY flag)
		expect(transcript.segments[0]?.words[0]?.confidence).toBe(1)
		// field lạ của wrapper (channel_id/content_duration/usage) KHÔNG leak
		expect(Object.keys(transcript)).toEqual(['language', 'duration', 'segments'])
	})

	test('thuộc tính transcripts rỗng → segments [] (stage tự fail non-empty gate)', () => {
		const transcript = normalizeTranscriptionResult({ transcripts: [] }, { duration: 1, language: 'zh' })
		expect(transcript.segments).toEqual([])
	})

	test('transcripts[] thiếu sentences → segments [] (flatten defensive, không crash)', () => {
		const transcript = normalizeTranscriptionResult({ transcripts: [{ channel_id: 0 }] }, { duration: 1, language: 'zh' })
		expect(transcript.segments).toEqual([])
	})

	test('sentence_id trùng giữa các channel (nếu có) → id sau rơi về index', () => {
		const transcript = normalizeTranscriptionResult(
			{
				transcripts: [
					{ channel_id: 0, sentences: [{ sentence_id: 1, begin_time: 0, end_time: 1000, text: 'a', words: [] }] },
					{ channel_id: 1, sentences: [{ sentence_id: 1, begin_time: 1000, end_time: 2000, text: 'b', words: [] }] }
				]
			},
			{ duration: 2, language: 'zh' }
		)
		expect(transcript.segments.map((s) => s.id)).toEqual(['seg-001', 'seg-002'])
	})
})
