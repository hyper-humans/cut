// LLM adapter dùng chung cho cả effort (extract_terms, translate, polish —
// ticket 04): gọi OpenAI-compatible /chat/completions qua fetch (Bun) — KHÔNG
// SDK per-provider. ResolvedProvider nhận từ ctx.config.provider — entry LLM
// resolve từ global config `llmProviders` theo providerName + modelName của
// project (src/api/config/global-config.ts). JSON output qua
// response_format json_object + parser robust (strip code fence khi provider
// bỏ qua response_format). Retry trong run: tối đa 3 attempt (transient network
// + JSON hỏng) với backoff ngắn — khác auto-retry stage (spec pipeline-step-spec
// nguyên tắc 8 + §4.4/§4.5). Concurrency limiter hand-rolled (semaphore theo
// provider.concurrency — không thêm dependency).
import type { ResolvedProvider } from '../../config/global-config'

// ── Hằng số retry (Phụ lục A pipeline-step-spec — hardcode, không config) ───

// Retry trong run: translate 3, extract_terms 3 (§4.4); polish 2 là của
// build_subtitles (ticket 05 truyền maxAttempts riêng khi cần).
export const LLM_MAX_ATTEMPTS = 3

// Backoff ngắn giữa các attempt (ms) — exponential, chốt tại giá trị cuối.
const LLM_BACKOFF_MS = [250, 500]

// Sleep mặc định qua setTimeout — fake timers điều khiển được; test có thể
// inject sleep riêng (seam deterministic).
const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// ── Types ───────────────────────────────────────────────────────────────────

export interface LlmUsage {
	promptTokens: number
	completionTokens: number
	totalTokens: number
}

export interface LlmCallResult<T> {
	value: T
	attempts: number
	latencyMs: number
	usage?: LlmUsage
}

export interface CallLlmJsonOptions<T> {
	system?: string
	user: string
	// Parse JSON thô thành giá trị có kiểu — throw → attempt hỏng (JSON hỏng /
	// shape sai cùng tính 1 attempt, spec §4.4)
	parse: (raw: unknown) => T
	// Định danh call trong log: chunk id (extract_terms) / segment id (translate)
	label: string
	// 1 dòng log per call (attempt, latency, usage nếu có) — stage nối vào
	// ctx.publishLog để bus phát event `log` {stageId, line}
	onLog?: (line: string) => void
	maxAttempts?: number
	sleep?: (ms: number) => Promise<void>
}

// Hết attempt vẫn hỏng — stage bắt và throw kèm .phase để engine ghi error file
export class LlmCallError extends Error {
	constructor(
		message: string,
		readonly attempts: number,
		readonly label: string
	) {
		super(message)
		this.name = 'LlmCallError'
	}
}

// Lỗi transport 1 attempt — retryable: network chết, HTTP 408/429/5xx, response
// thiếu content, body không parse được JSON. 4xx còn lại (401/400…) là lỗi
// cấu hình — không đốt attempt.
class LlmTransportError extends Error {
	constructor(
		message: string,
		readonly retryable: boolean
	) {
		super(message)
		this.name = 'LlmTransportError'
	}
}

// ── Parser robust — strip code fence + tách JSON khỏi prose bao quanh ──────

export function parseJsonLoose(content: string): unknown {
	const trimmed = content.trim()
	if (trimmed.length === 0) throw new SyntaxError('response rỗng')
	const candidates = [trimmed]
	// ```json … ``` / ``` … ``` (provider bỏ qua response_format)
	const unfenced = trimmed.replace(/^```[a-zA-Z0-9]*\s*/, '').replace(/\s*```\s*$/, '')
	if (unfenced !== trimmed) candidates.push(unfenced)
	// prose bao quanh — cắt từ ký tự JSON mở đầu/cuối cùng
	const first = Math.min(
		...['{', '['].map((c) => {
			const i = trimmed.indexOf(c)
			return i === -1 ? Number.POSITIVE_INFINITY : i
		})
	)
	const last = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'))
	if (first < last) candidates.push(trimmed.slice(first, last + 1))
	for (const candidate of candidates) {
		try {
			return JSON.parse(candidate)
		} catch {
			// thử ứng viên kế
		}
	}
	throw new SyntaxError(`không parse được JSON từ response: ${trimmed.slice(0, 120)}`)
}

// ── Transport — 1 POST /chat/completions ────────────────────────────────────

interface ChatResponse {
	choices?: Array<{ message?: { content?: unknown } }>
	usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown }
}

// Ghép baseUrl + path (slash thừa ở đuôi baseUrl cắt) — dùng chung cho LLM
// gateway (đây) lẫn DashScope gateway (dashscope.ts)
export function joinUrl(baseUrl: string, path: string): string {
	return `${baseUrl.replace(/\/+$/, '')}${path}`
}

function parseUsage(usage: ChatResponse['usage']): LlmUsage | undefined {
	if (!usage || typeof usage !== 'object') return undefined
	const { prompt_tokens, completion_tokens, total_tokens } = usage
	if (typeof prompt_tokens !== 'number' || typeof completion_tokens !== 'number' || typeof total_tokens !== 'number') {
		return undefined
	}
	return { promptTokens: prompt_tokens, completionTokens: completion_tokens, totalTokens: total_tokens }
}

async function chatCompletion(
	entry: ResolvedProvider,
	system: string | undefined,
	user: string
): Promise<{ content: string; usage?: LlmUsage }> {
	let response: Response
	try {
		response = await fetch(joinUrl(entry.baseUrl, '/chat/completions'), {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				// apiKey rỗng (local Ollama/vLLM) → không gửi header
				...(entry.apiKey ? { authorization: `Bearer ${entry.apiKey}` } : {})
			},
			body: JSON.stringify({
				model: entry.model,
				messages: [
					...(system ? [{ role: 'system', content: system }] : []),
					{ role: 'user', content: user }
				],
				response_format: { type: 'json_object' }
			})
		})
	} catch (error) {
		// network chết / DNS / reset — transient
		throw new LlmTransportError(`network lỗi: ${error instanceof Error ? error.message : String(error)}`, true)
	}
	if (!response.ok) {
		const detail = (await response.text().catch(() => '')).slice(0, 200)
		const retryable = response.status === 408 || response.status === 429 || response.status >= 500
		throw new LlmTransportError(`HTTP ${response.status}${detail ? ` — ${detail}` : ''}`, retryable)
	}
	let data: ChatResponse
	try {
		data = (await response.json()) as ChatResponse
	} catch (error) {
		throw new LlmTransportError(`body không phải JSON: ${error instanceof Error ? error.message : ''}`, true)
	}
	const content = data.choices?.[0]?.message?.content
	if (typeof content !== 'string') {
		throw new LlmTransportError('response thiếu choices[0].message.content (string)', true)
	}
	return { content, usage: parseUsage(data.usage) }
}

// ── callLlmJson — retry loop trong run + log per call ───────────────────────

export async function callLlmJson<T>(entry: ResolvedProvider, opts: CallLlmJsonOptions<T>): Promise<LlmCallResult<T>> {
	const maxAttempts = opts.maxAttempts ?? LLM_MAX_ATTEMPTS
	const sleep = opts.sleep ?? defaultSleep
	let lastError: unknown
	let attemptsMade = 0

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		attemptsMade = attempt
		const startedAt = Date.now()
		try {
			const { content, usage } = await chatCompletion(entry, opts.system, opts.user)
			const latencyMs = Date.now() - startedAt
			const value = opts.parse(parseJsonLoose(content)) // throw → attempt hỏng
			opts.onLog?.(
				`${opts.label} attempt=${attempt} ok latencyMs=${latencyMs}${
					usage ? ` usage {prompt: ${usage.promptTokens}, completion: ${usage.completionTokens}, total: ${usage.totalTokens}}` : ''
				}`
			)
			return { value, attempts: attempt, latencyMs, usage }
		} catch (error) {
			lastError = error
			const latencyMs = Date.now() - startedAt
			const message = error instanceof Error ? error.message : String(error)
			opts.onLog?.(`${opts.label} attempt=${attempt} fail latencyMs=${latencyMs} — ${message}`)
			const retryable = !(error instanceof LlmTransportError) || error.retryable
			if (attempt < maxAttempts && retryable) {
				await sleep(LLM_BACKOFF_MS[Math.min(attempt - 1, LLM_BACKOFF_MS.length - 1)])
				continue
			}
			break
		}
	}

	const message = lastError instanceof Error ? lastError.message : String(lastError)
	throw new LlmCallError(`LLM call '${opts.label}' hỏng sau ${attemptsMade} attempt — ${message}`, attemptsMade, opts.label)
}

// ── Concurrency limiter — semaphore hand-rolled theo entry.concurrency ──────

export interface ConcurrencyLimiter {
	// Chạy fn khi có slot; queue FIFO khi đầy. Ném lỗi của fn, slot luôn giải phóng.
	run<T>(fn: () => Promise<T>): Promise<T>
	readonly active: number
}

export function createConcurrencyLimiter(max: number): ConcurrencyLimiter {
	const limit = Math.max(1, Math.floor(max))
	let active = 0
	const waiters: Array<() => void> = []

	const release = (): void => {
		active--
		const next = waiters.shift()
		if (next) next()
	}

	return {
		get active(): number {
			return active
		},
		run<T>(fn: () => Promise<T>): Promise<T> {
			return new Promise<T>((resolve, reject) => {
				const start = (): void => {
					active++
					fn()
						.then(resolve, reject)
						.finally(release)
				}
				if (active < limit) start()
				else waiters.push(start)
			})
		}
	}
}
