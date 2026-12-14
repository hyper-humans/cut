// Tests adapter LLM (ticket 04): mock LLM server qua Bun.serve — không cần key
// thật. Retry/backoff dùng sleep inject (seam) để deterministic.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import type { ResolvedProvider } from '@api/config/global-config'
import { callLlmJson, createConcurrencyLimiter, LLM_MAX_ATTEMPTS, LlmCallError, parseJsonLoose } from '@api/pipeline/providers/llm'

// ── Mock LLM server (OpenAI-compatible /chat/completions) ───────────────────

interface CapturedRequest {
	headers: Record<string, string>
	body: { model?: string; messages?: Array<{ role: string; content: string }>; response_format?: { type: string } }
}

interface MockReply {
	status: number
	body: unknown
	delayMs?: number
}

const requests: CapturedRequest[] = []
let reply: (req: CapturedRequest['body'], call: number) => MockReply
let callCount = 0

let server: Bun.Server<undefined>
let baseUrl = ''

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			callCount++
			const parsed = JSON.parse(await req.text()) as CapturedRequest['body']
			requests.push({ headers: Object.fromEntries(req.headers.entries()), body: parsed })
			const out = reply(parsed, callCount)
			if (out.delayMs) await Bun.sleep(out.delayMs)
			return new Response(typeof out.body === 'string' ? out.body : JSON.stringify(out.body), {
				status: out.status,
				headers: { 'content-type': 'application/json' }
			})
		}
	})
	baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

beforeEach(() => {
	// mỗi test reset kịch bản (bun:test chạy file này tuần tự)
	callCount = 0
	requests.length = 0
	reply = () => ({ status: 500, body: 'no script' })
})

const chat = (content: string, usage?: Record<string, number>) => ({
	choices: [{ message: { role: 'assistant', content } }],
	...(usage ? { usage } : {})
})

const entry = (over: Partial<ResolvedProvider> = {}): ResolvedProvider => ({
	name: 'mock',
	baseUrl,
	apiKey: 'test-key',
	model: 'mock-model',
	concurrency: 2,
	...over
})

const parseEntries = (raw: unknown): Array<{ word: string; vi: string }> => {
	if (!Array.isArray(raw)) throw new Error('không phải array')
	return raw as Array<{ word: string; vi: string }>
}

// sleep inject — ghi lại chuỗi backoff, resolve ngay (deterministic, không chờ thật)
const recordingSleep = (delays: number[]) => async (ms: number) => {
	delays.push(ms)
}

// ── parseJsonLoose — parser robust (strip code fence, tách JSON khỏi prose) ─

describe('parseJsonLoose', () => {
	test('JSON thuần object/array parse được', () => {
		expect(parseJsonLoose('{"a":1}')).toEqual({ a: 1 })
		expect(parseJsonLoose('[1,2]')).toEqual([1, 2])
	})
	test('code fence ```json ... ``` bị strip', () => {
		expect(parseJsonLoose('```json\n[{"word":"x"}]\n```')).toEqual([{ word: 'x' }])
	})
	test('prose bao quanh JSON vẫn tách được', () => {
		expect(parseJsonLoose('Kết quả đây: [{"word":"x"}] hết.')).toEqual([{ word: 'x' }])
	})
	test('JSON hỏng → throw', () => {
		expect(() => parseJsonLoose('không có json đâu')).toThrow()
		expect(() => parseJsonLoose('{"vế trái thiếu')).toThrow()
	})
})

// ── callLlmJson — đường vui + metadata ──────────────────────────────────────

describe('callLlmJson — đường vui', () => {
	test('gọi /chat/completions đúng shape + trả giá trị đã parse', async () => {
		reply = () => ({ status: 200, body: chat('[{"word":"小美","vi":"Tiểu Mỹ"}]') })
		const result = await callLlmJson(entry(), {
			system: 'sys',
			user: 'danh sách câu',
			parse: parseEntries,
			label: 'chunk-001'
		})
		expect(result.value).toEqual([{ word: '小美', vi: 'Tiểu Mỹ' }])
		expect(result.attempts).toBe(1)
		expect(requests).toHaveLength(1)
		expect(requests[0].headers.authorization).toBe('Bearer test-key')
		expect(requests[0].body.model).toBe('mock-model')
		expect(requests[0].body.response_format).toEqual({ type: 'json_object' })
		expect(requests[0].body.messages?.[0]).toEqual({ role: 'system', content: 'sys' })
		expect(requests[0].body.messages?.[1]).toEqual({ role: 'user', content: 'danh sách câu' })
	})

	test('apiKey rỗng (local provider) → không gửi header authorization', async () => {
		reply = () => ({ status: 200, body: chat('[]') })
		await callLlmJson(entry({ apiKey: '' }), { user: 'x', parse: parseEntries, label: 'c' })
		expect(requests[0].headers.authorization).toBeUndefined()
	})

	test('usage từ response được parse; latencyMs đo được; log per call', async () => {
		reply = () => ({
			status: 200,
			delayMs: 20,
			body: chat('[]', { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 })
		})
		const logs: string[] = []
		const result = await callLlmJson(entry(), { user: 'x', parse: parseEntries, label: 'chunk-002', onLog: (l) => logs.push(l) })
		expect(result.usage).toEqual({ promptTokens: 100, completionTokens: 20, totalTokens: 120 })
		expect(result.latencyMs).toBeGreaterThanOrEqual(15)
		expect(logs).toHaveLength(1)
		expect(logs[0]).toContain('chunk-002')
		expect(logs[0]).toContain('attempt=1')
		expect(logs[0]).toContain('usage')
	})
})

// ── Retry — JSON hỏng + transient network, backoff ngắn, tối đa 3 attempt ───

describe('callLlmJson — retry', () => {
	test('JSON hỏng 2 lần rồi OK → attempts=3, backoff [250, 500], log fail/ok', async () => {
		reply = (_req, call) =>
			call <= 2
				? { status: 200, body: chat('câu trả lời không phải json') }
				: { status: 200, body: chat('[{"word":"a","vi":"b"}]') }
		const delays: number[] = []
		const logs: string[] = []
		const result = await callLlmJson(entry(), {
			user: 'x',
			parse: parseEntries,
			label: 'chunk-003',
			sleep: recordingSleep(delays),
			onLog: (l) => logs.push(l)
		})
		expect(result.attempts).toBe(3)
		expect(delays).toEqual([250, 500])
		expect(logs.some((l) => l.includes('attempt=1') && l.includes('fail'))).toBe(true)
		expect(logs.some((l) => l.includes('attempt=3') && l.includes('ok'))).toBe(true)
	})

	test('shape sai (parse throw) tính 1 attempt — JSON đúng nhưng không khớp contract', async () => {
		reply = () => ({ status: 200, body: chat('{"không":"phải array"}') })
		const delays: number[] = []
		const error = await callLlmJson(entry(), {
			user: 'x',
			parse: parseEntries,
			label: 'chunk-004',
			sleep: recordingSleep(delays)
		}).catch((e: unknown) => e)
		expect(error).toBeInstanceOf(LlmCallError)
		expect((error as LlmCallError).attempts).toBe(LLM_MAX_ATTEMPTS)
		expect(delays).toEqual([250, 500])
	})

	test('HTTP 500 retryable → hết 3 attempt → LlmCallError', async () => {
		reply = () => ({ status: 500, body: { error: 'boom' } })
		const delays: number[] = []
		const error = await callLlmJson(entry(), {
			user: 'x',
			parse: parseEntries,
			label: 'chunk-005',
			sleep: recordingSleep(delays)
		}).catch((e: unknown) => e)
		expect(error).toBeInstanceOf(LlmCallError)
		expect((error as LlmCallError).attempts).toBe(3)
		expect(delays).toEqual([250, 500])
		expect(callCount).toBe(3)
	})

	test('HTTP 401 non-retryable → fail ngay 1 attempt, không backoff', async () => {
		reply = () => ({ status: 401, body: { error: 'bad key' } })
		const delays: number[] = []
		const error = await callLlmJson(entry(), {
			user: 'x',
			parse: parseEntries,
			label: 'chunk-006',
			sleep: recordingSleep(delays)
		}).catch((e: unknown) => e)
		expect(error).toBeInstanceOf(LlmCallError)
		expect((error as LlmCallError).attempts).toBe(1)
		expect(delays).toEqual([])
		expect(callCount).toBe(1)
	})

	test('network chết (port không nghe) → retryable → 3 attempt', async () => {
		const delays: number[] = []
		const dead = entry({ baseUrl: 'http://127.0.0.1:1' })
		const error = await callLlmJson(dead, {
			user: 'x',
			parse: parseEntries,
			label: 'chunk-007',
			sleep: recordingSleep(delays)
		}).catch((e: unknown) => e)
		expect(error).toBeInstanceOf(LlmCallError)
		expect((error as LlmCallError).attempts).toBe(3)
		expect(delays).toEqual([250, 500])
	})

	test('message lỗi mang label để stage ghi error file', async () => {
		reply = () => ({ status: 500, body: {} })
		const error = await callLlmJson(entry(), { user: 'x', parse: parseEntries, label: 'chunk-008' }).catch(
			(e: unknown) => e
		)
		expect((error as LlmCallError).message).toContain('chunk-008')
	})
})

// ── Concurrency limiter — semaphore hand-rolled, không vượt max ─────────────

describe('createConcurrencyLimiter', () => {
	test('không vượt max đồng thời; mọi task hoàn thành', async () => {
		const limiter = createConcurrencyLimiter(2)
		let concurrent = 0
		let maxObserved = 0
		const task = async (n: number) => {
			concurrent++
			maxObserved = Math.max(maxObserved, concurrent)
			await Bun.sleep(5)
			concurrent--
			return n
		}
		const results = await Promise.all(Array.from({ length: 6 }, (_, i) => limiter.run(() => task(i))))
		expect(results).toHaveLength(6)
		expect(maxObserved).toBeLessThanOrEqual(2)
		expect(limiter.active).toBe(0)
	})

	test('max=1 → tuần tự hoàn toàn', async () => {
		const limiter = createConcurrencyLimiter(1)
		const order: number[] = []
		await Promise.all(
			[1, 2, 3].map((n) =>
				limiter.run(async () => {
					await Bun.sleep(2)
					order.push(n)
				})
			)
		)
		expect(order).toEqual([1, 2, 3])
	})

	test('task throw → limiter vẫn giải phóng slot (active về 0)', async () => {
		const limiter = createConcurrencyLimiter(1)
		await limiter
			.run(async () => {
				throw new Error('hỏng')
			})
			.catch(() => undefined)
		expect(limiter.active).toBe(0)
		const value = await limiter.run(async () => 'ok')
		expect(value).toBe('ok')
	})
})
