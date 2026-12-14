// Tests stage extract_terms (ticket 04 — spec pipeline-step-spec §4.4): chunk
// theo segment-group tại biên câu đúng budget, dedup keep-first, artifact
// {entries: [{word, vi}]} (entries: [] hợp lệ), fail đúng phase. Mock LLM
// server — không cần key thật; không đụng DB (ctx dựng tay).
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProvider, type ResolvedProjectConfig } from '@api/config/global-config'
import type { StageContext } from '@api/pipeline/engine'
import type { Transcript } from '@api/pipeline/types'
import { buildUserPrompt, chunkTranscriptByBudget, extractTermsStage, parseTermEntries } from '@api/pipeline/stages/extract-terms'

// ── Mock LLM server ─────────────────────────────────────────────────────────

// reply nhận cả user prompt của call — phân loại call extract (prompt đòi
// {"entries") vs Theme call (prompt đòi {"text") vì 2 loại dispatch song song
let reply: (call: number, user: string) => { status: number; body: unknown }
let callCount = 0
const prompts: string[] = []

let server: Bun.Server<undefined>
let baseUrl = ''

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			callCount++
			const body = (await req.json()) as { messages?: Array<{ role: string; content: string }> }
			prompts.push(body.messages?.find((m) => m.role === 'user')?.content ?? '')
			const out = reply(callCount, prompts[prompts.length - 1])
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
	callCount = 0
	prompts.length = 0
	reply = () => ({ status: 500, body: 'no script' })
})

const entry = (): ResolvedProvider => ({ name: 'mock', baseUrl, apiKey: 'k', model: 'm', concurrency: 2 })

const chat = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] })

// Theme call nhận diện qua output-shape line trong prompt; reply chuẩn {text}
const THEME_TEXT = 'Video cổ trang tu tiên tông môn, giọng kể hào hùng.'
const isThemeCall = (user: string): boolean => user.includes('{"text"')
const themeOk = (): { status: number; body: unknown } => ({ status: 200, body: chat(JSON.stringify({ text: THEME_TEXT })) })
const themePromptOf = (): string => prompts.find((p) => isThemeCall(p)) ?? ''
const extractPromptOf = (): string => prompts.find((p) => !isThemeCall(p)) ?? ''

// ── Fixture transcript + fake StageContext (không DB) ───────────────────────

const transcript = (segments: Array<{ text: string; id?: string }>): Transcript => ({
	language: 'zh',
	duration: 60,
	segments: segments.map((s, i) => ({
		id: s.id ?? `seg-${String(i + 1).padStart(3, '0')}`,
		start: i * 2,
		end: i * 2 + 2,
		text: s.text,
		speakerId: null,
		words: []
	}))
})

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const configOf = (provider: ResolvedProvider | null): ResolvedProjectConfig => ({
	...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
	providerName: provider?.name ?? null,
	provider,
	voice: 'v'
})

let tempDir = ''
const phases: string[] = []
const logs: string[] = []

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-extract-'))
	process.env.PROJECTS_DIR = tempDir
	phases.length = 0
	logs.length = 0
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

async function makeCtx(opts: { transcript?: Transcript | 'missing'; extractTerms?: { tokenBudget: number; charsPerToken: number }; provider?: ResolvedProvider | null } = {}): Promise<StageContext> {
	const pid = '11111111-1111-4111-8111-111111111111'
	const dir = path.join(tempDir, pid)
	await mkdir(dir, { recursive: true })
	if (opts.transcript !== 'missing') {
		await writeFile(path.join(dir, 'transcript.json'), JSON.stringify(opts.transcript ?? transcript([{ text: '小美去了江湖' }])))
	}
	const global = structuredClone(DEFAULT_GLOBAL_CONFIG)
	// ticket 05: extractTerms đọc từ ctx.config (project row materialized)
	const config = configOf(opts.provider === undefined ? entry() : opts.provider)
	if (opts.extractTerms) config.extractTerms = opts.extractTerms
	return {
		projectId: pid,
		stageId: 'extract_terms',
		projectDir: dir,
		global,
		config,
		publishLog: (line) => logs.push(line),
		publishProgress: () => {},
		setPhase: async (phase) => {
			phases.push(phase)
		},
		setPid: async () => {}
	}
}

const artifactPath = () => path.join(tempDir, '11111111-1111-4111-8111-111111111111', 'terms.json')
const themeArtifactPath = () => path.join(tempDir, '11111111-1111-4111-8111-111111111111', 'theme.json')

const readArtifact = async (): Promise<{ entries: Array<{ word: string; vi: string }> }> =>
	JSON.parse(await readFile(artifactPath(), 'utf8'))

const readThemeArtifact = async (): Promise<{ text: string }> => JSON.parse(await readFile(themeArtifactPath(), 'utf8'))

const assertArtifactMissing = async (absPath: string): Promise<void> =>
	readFile(absPath).then(
		() => expect.unreachable(),
		() => undefined
	)

const phaseOf = (error: unknown): string => (error as Error & { phase?: string }).phase ?? ''

// ── chunkTranscriptByBudget — cắt theo segment-group, không cắt giữa câu ────

describe('chunkTranscriptByBudget', () => {
	test('nhóm segment tới sát budget, không cắt giữa segment', () => {
		const chunks = chunkTranscriptByBudget(
			transcript([{ text: 'a'.repeat(4) }, { text: 'b'.repeat(4) }, { text: 'c'.repeat(4) }]).segments,
			6,
			1
		)
		// seg1 (4) + seg2 (4) = 8 > 6 → seg2 mở chunk mới; seg3 tương tự — không
		// chunk nào vượt budget, mỗi segment nguyên vẹn trong đúng 1 chunk
		expect(chunks.map((c) => c.segmentIds)).toEqual([['seg-001'], ['seg-002'], ['seg-003']])
	})

	test('mỗi chunk estTokens không vượt budget (segment đơn lẻ vượt budget → chunk riêng, không cắt)', () => {
		const chunks = chunkTranscriptByBudget(
			transcript([{ text: 'x'.repeat(10) }, { text: 'y'.repeat(3) }]).segments,
			5,
			1
		)
		expect(chunks.map((c) => c.segmentIds)).toEqual([['seg-001'], ['seg-002']])
		for (const chunk of chunks) {
			if (chunk.segmentIds.length > 1) expect(chunk.estTokens).toBeLessThanOrEqual(5)
		}
	})

	test('transcript rỗng → 0 chunk', () => {
		expect(chunkTranscriptByBudget([], 100, 3.5)).toEqual([])
	})

	test('charsPerToken 3.5 ước lượng: 28000 chars ≈ 8000 tokens', () => {
		const chunks = chunkTranscriptByBudget(transcript([{ text: 'z'.repeat(35_000) }]).segments, 8000, 3.5)
		expect(chunks).toHaveLength(1) // 1 segment = 1 chunk kể khi vượt budget
		expect(chunks[0].estTokens).toBe(Math.ceil(35_000 / 3.5))
	})
})

// ── buildUserPrompt — pure seam: rule extraction + cap + Hán Việt Policy ────

describe('buildUserPrompt', () => {
	test('cap 30 entries/chunk phản ánh trong prompt như lệnh giới hạn (Phụ lục A — không cắt code-side)', () => {
		const prompt = buildUserPrompt('zh', 'vi', 'văn bản')
		expect(prompt).toContain('Tối đa 30 mục')
		expect(prompt).toContain('văn bản')
	})

	test('rule extraction siết nguồn có mặt: cấm descriptive phrase/từ thường/nguyên câu thoại + ưu tiên lặp lại', () => {
		const prompt = buildUserPrompt('zh', 'vi', 'văn bản')
		expect(prompt).toContain('Không lấy từ thường, cụm mô tả chung, hay nguyên câu thoại')
		expect(prompt).toContain('ưu tiên thuật ngữ xuất hiện lặp lại')
	})

	test('zh→vi → Hán Việt Policy có mặt (inject cho nhất quán render)', () => {
		const prompt = buildUserPrompt('zh', 'vi', 'văn bản')
		expect(prompt).toContain('### Hán Việt (Sino-Vietnamese) Rendering Policy')
		expect(prompt).toContain('kept as one compound')
	})

	test('cặp khác zh→vi → Policy vắng', () => {
		expect(buildUserPrompt('zh', 'en', 'văn bản')).not.toContain('Sino-Vietnamese')
		expect(buildUserPrompt('en', 'vi', 'văn bản')).not.toContain('Sino-Vietnamese')
	})

	test('giữ JSON object {"entries": [...]} (constraint provider json_object — không đổi lại array)', () => {
		const prompt = buildUserPrompt('zh', 'vi', 'văn bản')
		expect(prompt).toContain('{"entries":')
		expect(prompt).toContain('{"word":')
	})
})

// ── parseTermEntries — structured output contract [{word, vi}] ──────────────

describe('parseTermEntries', () => {
	test('nhận array trực tiếp', () => {
		expect(parseTermEntries([{ word: 'a', vi: 'b' }])).toEqual([{ word: 'a', vi: 'b' }])
	})
	test('nhận wrapper {entries: [...]}', () => {
		expect(parseTermEntries({ entries: [{ word: 'a', vi: 'b' }] })).toEqual([{ word: 'a', vi: 'b' }])
	})
	test('item thiếu vi / word rỗng / không phải array → throw (tính 1 attempt)', () => {
		expect(() => parseTermEntries([{ word: 'a' }])).toThrow()
		expect(() => parseTermEntries([{ word: '', vi: 'b' }])).toThrow()
		expect(() => parseTermEntries({ wrong: true })).toThrow()
		expect(() => parseTermEntries('text')).toThrow()
	})
})

// ── extractTermsStage.run(ctx) — đường vui ──────────────────────────────────

describe('extractTermsStage — đường vui', () => {
	test('1 chunk: đúng 1 Theme call thêm (2 call tổng), 2 artifact đúng shape, log per call', async () => {
		reply = (_call, user) =>
			isThemeCall(user)
				? themeOk()
				: { status: 200, body: chat('[{"word":"小美","vi":"Tiểu Mỹ"},{"word":"江湖","vi":"giang hồ"}]') }
		const ctx = await makeCtx({ transcript: transcript([{ text: '小美去了江湖' }, { text: '他见到美姐' }]) })
		await extractTermsStage.run(ctx)
		expect(phases).toEqual(['load', 'extract'])
		const artifact = await readArtifact()
		expect(artifact.entries).toEqual([
			{ word: '小美', vi: 'Tiểu Mỹ' },
			{ word: '江湖', vi: 'giang hồ' }
		])
		expect(prompts).toHaveLength(2) // 1 call extract + đúng 1 Theme call
		const extractPrompt = extractPromptOf()
		expect(extractPrompt).toContain('小美去了江湖')
		expect(extractPrompt).toContain('他见到美姐')
		// theme.json = {text: "<tóm tắt 2 câu>"} — shape pin spec §4.4 revise
		expect(await readThemeArtifact()).toEqual({ text: THEME_TEXT })
		expect(logs.some((l) => l.includes('chunk-001'))).toBe(true)
		expect(logs.some((l) => l.includes('theme'))).toBe(true)
	})

	test('Theme call input = phần ĐẦU transcript đo theo tokenBudget/charsPerToken (đầy budget là cắt)', async () => {
		reply = (_call, user) => (isThemeCall(user) ? themeOk() : { status: 200, body: chat('[]') })
		const ctx = await makeCtx({
			transcript: transcript([{ text: '甲'.repeat(6) }, { text: '乙'.repeat(6) }, { text: '丙'.repeat(6) }]),
			extractTerms: { tokenBudget: 6, charsPerToken: 1 }
		})
		await extractTermsStage.run(ctx)
		const themePrompt = themePromptOf()
		expect(themePrompt).toContain('甲甲甲甲甲甲')
		expect(themePrompt).not.toContain('乙')
		expect(themePrompt).not.toContain('丙')
	})

	test('LLM trả [] → artifact {entries: []} — done hợp lệ (ngoại lệ rule non-empty); theme.json vẫn cần', async () => {
		reply = (_call, user) => (isThemeCall(user) ? themeOk() : { status: 200, body: chat('[]') })
		const ctx = await makeCtx()
		await extractTermsStage.run(ctx)
		expect(await readArtifact()).toEqual({ entries: [] })
		expect((await readThemeArtifact()).text.length).toBeGreaterThan(0)
	})

	// transcript rỗng → 0 LLM call (bỏ cả Theme — không xin LLM tóm tắt văn bản
	// rỗng), vẫn ghi đủ 2 artifact → done (§4.4 revise)
	test('transcript rỗng (0 segment) → 0 LLM call, theme.json {text: ""} + entries [] — done', async () => {
		reply = () => ({ status: 500, body: 'không được gọi' }) // call nào nổ → stage fail
		const ctx = await makeCtx({ transcript: transcript([]) })
		await extractTermsStage.run(ctx)
		expect(phases).toEqual(['load', 'extract'])
		expect(prompts).toHaveLength(0)
		expect(await readArtifact()).toEqual({ entries: [] })
		expect(await readThemeArtifact()).toEqual({ text: '' })
	})

	test('dedup keep-first: trùng y hệt giữ lần đầu, biến thể khác chuỗi giữ 2 dòng riêng', async () => {
		reply = (_call, user) => {
			if (isThemeCall(user)) return themeOk()
			if (user.includes('小美见江湖')) {
				return { status: 200, body: chat('[{"word":"小美","vi":"Tiểu Mỹ"},{"word":"江湖","vi":"giang hồ"}]') }
			}
			return { status: 200, body: chat('[{"word":"小美","vi":"Tiểu Mỹ khác"},{"word":"美姐","vi":"chị Mỹ"}]') }
		}
		// budget nhỏ (tokenBudget 6, charsPerToken 1) để 2 segment ngắn thành 2 chunk
		const ctx = await makeCtx({
			transcript: transcript([{ text: '小美见江湖' }, { text: '美姐笑他' }]),
			extractTerms: { tokenBudget: 6, charsPerToken: 1 }
		})
		await extractTermsStage.run(ctx)
		expect(prompts).toHaveLength(3) // 2 chunk extract + 1 theme
		expect(prompts.some((p) => p.includes('小美见江湖'))).toBe(true)
		expect(prompts.some((p) => p.includes('美姐笑他'))).toBe(true)
		expect(await readArtifact()).toEqual({
			entries: [
				{ word: '小美', vi: 'Tiểu Mỹ' }, // trùng y hệt — giữ lần đầu
				{ word: '江湖', vi: 'giang hồ' },
				{ word: '美姐', vi: 'chị Mỹ' } // biến thể khác chuỗi — dòng riêng
			]
		})
	})
})

// ── extractTermsStage.run(ctx) — fail đúng phase ────────────────────────────

describe('extractTermsStage — fail', () => {
	test('provider null → throw phase load', async () => {
		const ctx = await makeCtx({ provider: null })
		const error = await extractTermsStage.run(ctx).catch((e: unknown) => e)
		expect(error).toBeInstanceOf(Error)
		expect(phaseOf(error)).toBe('load')
	})

	test('transcript.json thiếu → throw phase load', async () => {
		const ctx = await makeCtx({ transcript: 'missing' })
		const error = await extractTermsStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('load')
	})

	test('chunk hỏng 3 attempt (JSON rác; Theme call OK) → throw phase extract, không ghi artifact nào', async () => {
		reply = (_call, user) =>
			isThemeCall(user) ? themeOk() : { status: 200, body: chat('tôi không trả json đâu') }
		const ctx = await makeCtx()
		const error = await extractTermsStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('extract')
		expect((error as Error).message).toContain('chunk-001')
		// không ghi nửa vời — cả 2 artifact vắng mặt khi 1 call hỏng
		await assertArtifactMissing(artifactPath())
		await assertArtifactMissing(themeArtifactPath())
	})

	test('Theme call hỏng hết 3 attempt (extract OK) → throw phase extract, message label theme, không ghi artifact nào', async () => {
		reply = (_call, user) =>
			isThemeCall(user) ? { status: 200, body: chat('không phải json') } : { status: 200, body: chat('[{"word":"小美","vi":"Tiểu Mỹ"}]') }
		const ctx = await makeCtx()
		const error = await extractTermsStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('extract')
		expect((error as Error).message).toContain('theme')
		// cùng retry counts với call extract: đúng 3 attempt cho Theme
		const themeHits = prompts.filter((p) => isThemeCall(p)).length
		expect(themeHits).toBe(3)
		await assertArtifactMissing(artifactPath())
		await assertArtifactMissing(themeArtifactPath())
	})

	test('Theme trả text rỗng → vi phạm non-empty output → fail hết retry', async () => {
		reply = (_call, user) =>
			isThemeCall(user)
				? { status: 200, body: chat(JSON.stringify({ text: '   ' })) }
				: { status: 200, body: chat('[{"word":"小美","vi":"Tiểu Mỹ"}]') }
		const ctx = await makeCtx()
		const error = await extractTermsStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('extract')
		expect(prompts.filter((p) => isThemeCall(p)).length).toBe(3)
		await assertArtifactMissing(themeArtifactPath())
	})

	test('HTTP 401 (lỗi key) → cả extract lẫn Theme fail không đốt attempt lại', async () => {
		let hits = 0
		reply = () => {
			hits++
			return { status: 401, body: { error: 'bad key' } }
		}
		const ctx = await makeCtx()
		const error = await extractTermsStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('extract')
		// 2 call (extract + theme) × 1 attempt mỗi call — 401 không retry
		expect(hits).toBe(2)
	})
})
