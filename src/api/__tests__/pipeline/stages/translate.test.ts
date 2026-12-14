// Tests stage translate (ticket 05 — spec pipeline-step-spec §4.5; split-first
// literal-fidelity 03): 1 segment = 1 call song song theo concurrency, prompt
// kèm DANH SÁCH PIECES không dấu + origin-echo, nguyên văn câu trước/sau
// (không kèm bản dịch), term retrieval exact substring inject chỉ hits với
// lệnh BẮT BUỘC, response {pieces: [{origin, literal}]} qua gate (đúng số
// pieces, echo chính xác, literal sạch dấu — punctuation thuộc code, code
// insert dấu đã map 1:1 lúc ghép), artifact {segments: [{segmentId, literal}]}
// không timing, hết 3 attempt → throw phase 'translate' (engine HALT +
// errors/translate.json). Mock LLM Bun.serve — không cần key thật; phần
// stage-level không đụng DB (ctx dựng tay), phần engine-level dùng DB dev với
// cleanup đúng rows mình tạo.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../../db'
import { appConfig, projects, stageStates } from '../../../../db/schema'
import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProvider, type ResolvedProjectConfig } from '@api/config/global-config'
import type { StageContext } from '@api/pipeline/engine'
import { activeRunExists, evaluate, resetEngineForTests, runStage, waitForIdle } from '@api/pipeline/engine'
import { clearProjectBusForTests } from '@api/pipeline/events'
import { stageOutputs, type StageId } from '@api/pipeline/graph'
import type { TermEntry, Transcript } from '@api/pipeline/types'
import { buildUserPrompt, findTermHits, makePiecesParser, translateStage } from '@api/pipeline/stages/translate'

// ── Mock LLM server ─────────────────────────────────────────────────────────

interface MockCall {
	system: string
	user: string
}

let reply: (call: number) => { status: number; body: unknown }
let delays: number[] = [] // delays[i] ms cho call i+1 — giả lập hoàn thành sai thứ tự
let callCount = 0
const calls: MockCall[] = []

let server: Bun.Server<undefined>
let baseUrl = ''

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			const index = ++callCount // chốt chỉ số call TRƯỚC sleep — call chạy đồng thời không đọc giá trị cuối
			const body = (await req.json()) as { messages?: Array<{ role: string; content: string }> }
			const messages = body.messages ?? []
			calls.push({
				system: messages.find((m) => m.role === 'system')?.content ?? '',
				user: messages.find((m) => m.role === 'user')?.content ?? ''
			})
			const delay = delays[index - 1] ?? 0
			if (delay > 0) await Bun.sleep(delay)
			const out = reply(index)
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
	calls.length = 0
	delays = []
	reply = () => ({ status: 500, body: 'no script' })
})

const chat = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] })

// Body pieces chuẩn — origin echo ĐÚNG origins[], literal theo literals[]
// (thiếu literal → 'd'). Đây là format test giả LLM "biết vâng lời".
const piecesBody = (origins: string[], literals: string[]) =>
	chat(JSON.stringify({ pieces: origins.map((origin, i) => ({ origin, literal: literals[i] ?? 'd' })) }))
const single = (origin: string, literal: string) => piecesBody([origin], [literal])

const SEG_DEFAULT = '小美去了江湖'

// ── Fixture transcript + terms + fake StageContext (không DB) ───────────────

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

const entry = (concurrency = 2): ResolvedProvider => ({ name: 'mock', baseUrl, apiKey: 'k', model: 'm', concurrency })

let tempDir = ''
const phases: string[] = []
const logs: string[] = []
const PID = '22222222-2222-4222-8222-222222222222'

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-translate-'))
	process.env.PROJECTS_DIR = tempDir
	phases.length = 0
	logs.length = 0
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

async function makeCtx(
	opts: {
		transcript?: Transcript | 'missing'
		terms?: TermEntry[] | 'missing' | 'corrupt'
		theme?: string | 'missing' | 'corrupt'
		provider?: ResolvedProvider | null
	} = {}
): Promise<StageContext> {
	const dir = path.join(tempDir, PID)
	await mkdir(dir, { recursive: true })
	if (opts.transcript !== 'missing') {
		await writeFile(
			path.join(dir, 'transcript.json'),
			JSON.stringify(opts.transcript ?? transcript([{ text: SEG_DEFAULT }]))
		)
	}
	if (opts.terms !== 'missing') {
		const entries = opts.terms === undefined || opts.terms === 'corrupt' ? [] : opts.terms
		await writeFile(
			path.join(dir, 'terms.json'),
			opts.terms === 'corrupt' ? '{}' : JSON.stringify({ entries })
		)
	}
	// Theme mặc định có mặt (executor đọc theme.json ở phase load — thiếu → HALT);
	// test thiếu/hỏng Theme truyền 'missing'/'corrupt' explicitly
	if (opts.theme !== 'missing') {
		const text = opts.theme === undefined || opts.theme === 'corrupt' ? 'Thế giới võ hiệp giang hồ' : opts.theme
		await writeFile(path.join(dir, 'theme.json'), opts.theme === 'corrupt' ? '{}' : JSON.stringify({ text }))
	}
	return {
		projectId: PID,
		stageId: 'translate',
		projectDir: dir,
		global: structuredClone(DEFAULT_GLOBAL_CONFIG),
		config: configOf(opts.provider === undefined ? entry() : opts.provider),
		publishLog: (line) => logs.push(line),
		publishProgress: () => {},
		setPhase: async (phase) => {
			phases.push(phase)
		},
		setPid: async () => {}
	}
}

const artifactPath = () => path.join(tempDir, PID, 'translation.json')

const readArtifact = async (): Promise<{ segments: Array<{ segmentId: string; literal: string }> }> =>
	JSON.parse(await readFile(artifactPath(), 'utf8'))

const phaseOf = (error: unknown): string => (error as Error & { phase?: string }).phase ?? ''

// ── findTermHits — exact substring match, chỉ hit mới inject ────────────────

describe('findTermHits', () => {
	test('exact substring: trả entries theo thứ tự termbase, loại từ không xuất hiện', () => {
		const entries: TermEntry[] = [
			{ word: '小美', vi: 'Tiểu Mỹ' },
			{ word: '江湖', vi: 'giang hồ' },
			{ word: '段誉', vi: 'Đoạn Dự' }
		]
		expect(findTermHits('小美去了江湖', entries)).toEqual([
			{ word: '小美', vi: 'Tiểu Mỹ' },
			{ word: '江湖', vi: 'giang hồ' }
		])
		expect(findTermHits('今天天气好', entries)).toEqual([])
	})

	test('word rỗng không bao giờ hit (tránh match vô điều kiện)', () => {
		expect(findTermHits('bất kỳ', [{ word: '', vi: 'x' }])).toEqual([])
	})
})

// ── makePiecesParser — structured output contract + gate ────────────────────

describe('makePiecesParser', () => {
	const parse = makePiecesParser(['a', 'b'])

	test('object {pieces: [{origin, literal}]} đúng số + echo đúng → literals đã normalize', () => {
		expect(parse({ pieces: [{ origin: 'a', literal: ' X y ' }, { origin: 'b', literal: 'z' }] })).toEqual(['X y', 'z'])
	})

	test('sai số pieces → throw (tính 1 attempt)', () => {
		expect(() => parse({ pieces: [{ origin: 'a', literal: 'x' }] })).toThrow('sai số phần tử')
		expect(() => parse({ pieces: [] })).toThrow('sai số phần tử')
	})

	test('origin echo sai → throw (gate literal-fidelity)', () => {
		expect(() => parse({ pieces: [{ origin: 'a khac', literal: 'x' }, { origin: 'b', literal: 'y' }] })).toThrow(
			'origin không khớp nguyên văn'
		)
	})

	test('literal chứa mark → throw — LLM không được emit dấu câu', () => {
		expect(() => parse({ pieces: [{ origin: 'a', literal: 'x,' }, { origin: 'b', literal: 'y' }] })).toThrow(
			'không được emit dấu câu'
		)
		expect(() => parse({ pieces: [{ origin: 'a', literal: 'x' }, { origin: 'b', literal: 'y. "z" — w' }] })).toThrow(
			"mark '.'"
		)
	})

	test('literal rỗng / sai shape từng phần tử → throw', () => {
		expect(() => parse({ pieces: [{ origin: 'a', literal: '   ' }, { origin: 'b', literal: 'y' }] })).toThrow('rỗng')
		expect(() => parse({ pieces: [{ origin: 'a' }, { origin: 'b', literal: 'y' }] })).toThrow('thiếu literal')
		expect(() => parse({ pieces: [{ origin: 'a', literal: 'x' }, 'b'] })).toThrow('không phải object')
	})

	test('không phải object {pieces} → throw', () => {
		expect(() => parse({ wrong: 'x' })).toThrow()
		expect(() => parse({ pieces: 'x' })).toThrow()
		expect(() => parse(['x'])).toThrow()
		expect(() => parse(null)).toThrow()
	})
})

// ── buildUserPrompt — pure helper của prompt per segment (pieces) ────────────

describe('buildUserPrompt', () => {
	test('có hits → section BẮT BUỘC liệt kê đúng word = vi; không hits → không section', () => {
		const withHits = buildUserPrompt({
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			pieces: ['小美去了江湖'],
			hits: [
				{ word: '小美', vi: 'Tiểu Mỹ' },
				{ word: '江湖', vi: 'giang hồ' }
			]
		})
		expect(withHits).toContain('BẮT BUỘC')
		expect(withHits).toContain('- 小美 = Tiểu Mỹ')
		expect(withHits).toContain('- 江湖 = giang hồ')
		expect(withHits).toContain('[1] 小美去了江湖')
		expect(withHits).toContain('{"pieces"')

		const noHits = buildUserPrompt({ sourceLanguage: 'zh', targetLanguage: 'vi', pieces: ['今天天气好'], hits: [] })
		expect(noHits).not.toContain('BẮT BUỘC')
		expect(noHits).toContain('[1] 今天天气好')
	})

	test('prev/next nguyên văn có mặt; không có context (biên) → không dòng tương ứng', () => {
		const middle = buildUserPrompt({
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			prev: '小美去了江湖',
			pieces: ['他见到美姐'],
			next: '江湖从此不平',
			hits: []
		})
		expect(middle).toContain('Câu trước: 小美去了江湖')
		expect(middle).toContain('Câu sau: 江湖从此不平')

		const first = buildUserPrompt({
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			pieces: ['他见到美姐'],
			next: '江湖从此不平',
			hits: []
		})
		expect(first).not.toContain('Câu trước:')
		expect(first).toContain('Câu sau: 江湖从此不平')

		const last = buildUserPrompt({
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			prev: '小美去了江湖',
			pieces: ['他见到美姐'],
			hits: []
		})
		expect(last).toContain('Câu trước: 小美去了江湖')
		expect(last).not.toContain('Câu sau:')
	})

	// mandate faithfulness (spec §4.5 revise + literal-fidelity 04): persona +
	// nguyên tắc sát nghĩa + output_rules verbatim (không thêm đại từ/hình ảnh,
	// không emit dấu — punctuation thuộc code)
	test('mandate faithfulness + output_rules: persona, principles, no-punctuation, echo; display name theo cặp', () => {
		const prompt = buildUserPrompt({
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			pieces: ['小美去了江湖', '遇见了段誉'],
			hits: []
		})
		expect(prompt).toContain('## Role')
		expect(prompt).toContain('professional Netflix subtitle translator')
		expect(prompt).toContain('fluent in both Chinese and Vietnamese')
		expect(prompt).toContain('## Task')
		expect(prompt).toContain('<translation_principles>')
		expect(prompt).toContain('1. Faithful to the original')
		expect(prompt).toContain('2. Accurate terminology')
		expect(prompt).toContain('3. Understand the context')
		expect(prompt).toContain('<output_rules>')
		expect(prompt).toContain('Return EXACTLY 2 clause translations')
		expect(prompt).toContain('NO punctuation at all')
		expect(prompt).toContain('Do not add pronouns, gender markers, connectives, or imagery')
		expect(prompt).toContain('"origin" field')
		expect(prompt).toContain('[1] 小美去了江湖')
		expect(prompt).toContain('[2] 遇见了段誉')
		expect(prompt).toContain('đúng 2 phần tử đúng thứ tự')

		// generalize theo target language — display name đổi theo cặp
		const enToVi = buildUserPrompt({ sourceLanguage: 'en', targetLanguage: 'vi', pieces: ['hello world'], hits: [] })
		expect(enToVi).toContain('fluent in both English and Vietnamese')
		const zhToJa = buildUserPrompt({ sourceLanguage: 'zh', targetLanguage: 'ja', pieces: ['小美'], hits: [] })
		expect(zhToJa).toContain('fluent in both Chinese and Japanese')
	})

	test('Hán Việt Policy inject đúng khi zh→vi; vắng với cặp ngôn ngữ khác', () => {
		const zhVi = buildUserPrompt({ sourceLanguage: 'zh', targetLanguage: 'vi', pieces: ['小美去了江湖'], hits: [] })
		expect(zhVi).toContain('Hán Việt (Sino-Vietnamese) Rendering Policy')
		expect(zhVi).toContain('Never semantically translate a proper noun')

		const enVi = buildUserPrompt({ sourceLanguage: 'en', targetLanguage: 'vi', pieces: ['hello world'], hits: [] })
		expect(enVi).not.toContain('Sino-Vietnamese')
	})

	test('Theme section inject khi có (theme optional); vắng lặng lẽ khi không', () => {
		const withTheme = buildUserPrompt({
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			theme: 'Thế giới võ hiệp giang hồ',
			pieces: ['小美去了江湖'],
			hits: []
		})
		expect(withTheme).toContain('Theme của video')
		expect(withTheme).toContain('Thế giới võ hiệp giang hồ')

		const noTheme = buildUserPrompt({ sourceLanguage: 'zh', targetLanguage: 'vi', pieces: ['小美去了江湖'], hits: [] })
		expect(noTheme).not.toContain('Theme của video')
	})

	test('mandate mới + plumbing hiện có cùng trong 1 prompt: hits BẮT BUỘC + prev/next + pieces JSON', () => {
		const prompt = buildUserPrompt({
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			prev: '小美去了江湖',
			theme: 'Thế giới võ hiệp',
			pieces: ['他见到美姐'],
			next: '江湖从此不平',
			hits: [{ word: '小美', vi: 'Tiểu Mỹ' }]
		})
		expect(prompt).toContain('professional Netflix subtitle translator')
		expect(prompt).toContain('Hán Việt (Sino-Vietnamese) Rendering Policy')
		expect(prompt).toContain('Theme của video')
		expect(prompt).toContain('BẮT BUỘC')
		expect(prompt).toContain('- 小美 = Tiểu Mỹ')
		expect(prompt).toContain('Câu trước: 小美去了江湖')
		expect(prompt).toContain('Câu sau: 江湖从此不平')
		expect(prompt).toContain('Câu gốc (Chinese) đã tách clause')
		expect(prompt).toContain('[1] 他见到美姐')
		expect(prompt).toContain('{"pieces"')
	})
})

// ── translateStage.run(ctx) — prompt per segment qua mock server ────────────

describe('translateStage — prompt per segment (1 segment = 1 call)', () => {
	test('3 segment → 3 call; prompt chứa pieces + context prev/next đúng kể cả biên', async () => {
		const origins = ['小美去了江湖', '他见到了美姐', '江湖从此不平']
		reply = (call) => ({ status: 200, body: single(origins[call - 1], `Bản dịch ${call}`) })
		const ctx = await makeCtx({
			transcript: transcript([{ text: origins[0] }, { text: origins[1] }, { text: origins[2] }]),
			terms: [{ word: '小美', vi: 'Tiểu Mỹ' }]
		})
		await translateStage.run(ctx)
		expect(phases).toEqual(['load', 'translate'])
		expect(calls).toHaveLength(3) // 1 segment = 1 call — không batch
		// mỗi call chỉ chứa danh sách pieces của mình ('Câu gốc' đúng 1 lần)
		for (const call of calls) expect(call.user.split('Câu gốc (Chinese) đã tách clause')).toHaveLength(2)
		expect(calls[0].user).toContain('[1] 小美去了江湖')
		expect(calls[1].user).toContain('[1] 他见到了美姐')
		expect(calls[2].user).toContain('[1] 江湖从此不平')
		// context nguyên văn: giữa có cả 2 phía
		expect(calls[1].user).toContain('Câu trước: 小美去了江湖')
		expect(calls[1].user).toContain('Câu sau: 江湖从此不平')
		// biên đầu: chỉ có câu sau; biên cuối: chỉ có câu trước
		expect(calls[0].user).not.toContain('Câu trước:')
		expect(calls[0].user).toContain('Câu sau: 他见到了美姐')
		expect(calls[2].user).toContain('Câu trước: 他见到了美姐')
		expect(calls[2].user).not.toContain('Câu sau:')
		// không kèm bản dịch câu trước (chạy song song, chưa chắc xong)
		expect(calls[1].user).not.toContain('Bản dịch 1')
		expect(calls[2].user).not.toContain('Bản dịch 2')
	})

	test('segment nhiều mệnh đề → 1 call nhiều pieces (EXACTLY n + origin echo từng piece)', async () => {
		reply = () => ({
			status: 200,
			body: piecesBody(['小美去了江湖', '她遇见了段誉'], ['Tiểu Mỹ đến giang hồ', 'cô ấy gặp Đoạn Dự'])
		})
		const ctx = await makeCtx({ transcript: transcript([{ text: '小美去了江湖，她遇见了段誉。' }]) })
		await translateStage.run(ctx)
		expect(calls).toHaveLength(1)
		expect(calls[0].user).toContain('[1] 小美去了江湖')
		expect(calls[0].user).toContain('[2] 她遇见了段誉')
		expect(calls[0].user).toContain('Return EXACTLY 2 clause translations')
	})

	test('term hits inject đủ + đúng lệnh BẮT BUỘC; segment không hit → không inject', async () => {
		reply = (call) => ({ status: 200, body: single(call === 1 ? SEG_DEFAULT : '今天天气好', 'd') })
		const ctx = await makeCtx({
			transcript: transcript([{ text: SEG_DEFAULT }, { text: '今天天气好' }]),
			terms: [
				{ word: '小美', vi: 'Tiểu Mỹ' },
				{ word: '江湖', vi: 'giang hồ' },
				{ word: '段誉', vi: 'Đoạn Dự' }
			]
		})
		await translateStage.run(ctx)
		expect(calls[0].user).toContain('BẮT BUỘC')
		expect(calls[0].user).toContain('- 小美 = Tiểu Mỹ')
		expect(calls[0].user).toContain('- 江湖 = giang hồ')
		expect(calls[0].user).not.toContain('段誉') // không hit → không inject
		expect(calls[1].user).not.toContain('BẮT BUỘC') // không hit nào → dịch tự do
		expect(calls[1].user).not.toContain('Tiểu Mỹ') // không inject (chữ 小美 trong prompt chỉ nằm ở ngữ cảnh câu trước)
	})

	test('termbase rỗng → mọi prompt không có section thuật ngữ (dịch tự do)', async () => {
		reply = () => ({ status: 200, body: single(SEG_DEFAULT, 'd') })
		const ctx = await makeCtx({ terms: [] })
		await translateStage.run(ctx)
		expect(calls).toHaveLength(1)
		expect(calls[0].user).not.toContain('BẮT BUỘC')
	})
})

// ── Rejoin punctuation — code insert dấu đã map 1:1 (literal-fidelity 02) ───

describe('translateStage — rejoin: code insert dấu, LLM không emit dấu', () => {
	test('2 mệnh đề + dấu cuối → literal ghép đúng mapping + spacing kiểu Việt', async () => {
		reply = () => ({
			status: 200,
			body: piecesBody(['小美去了江湖', '她遇见了段誉'], ['Tiểu Mỹ đến giang hồ', 'cô ấy gặp Đoạn Dự'])
		})
		const ctx = await makeCtx({ transcript: transcript([{ text: '小美去了江湖，她遇见了段誉。' }]) })
		await translateStage.run(ctx)
		const artifact = await readArtifact()
		// '，'→', ' + '。'→'.' — literal hoàn chỉnh có dấu, schema không đổi
		expect(artifact.segments[0].literal).toBe('Tiểu Mỹ đến giang hồ, cô ấy gặp Đoạn Dự.')
	})

	test('LLM lén gắn dấu trong literal → gate chặn: 3 attempt, không ghi artifact', async () => {
		reply = () => ({ status: 200, body: piecesBody([SEG_DEFAULT], ['Tiểu Mỹ đến giang hồ.']) })
		const ctx = await makeCtx()
		const error = await translateStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('translate')
		expect((error as Error).message).toContain("mark '.'")
		expect(callCount).toBe(3) // hết LLM_MAX_ATTEMPTS
		await readFile(artifactPath()).then(
			() => expect.unreachable(),
			() => undefined
		)
	})

	test('origin echo sai → gate chặn: 3 attempt rồi throw', async () => {
		reply = () => ({ status: 200, body: single('bản khác hẳn', 'd') })
		const ctx = await makeCtx()
		const error = await translateStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('translate')
		expect((error as Error).message).toContain('origin không khớp nguyên văn')
		expect(callCount).toBe(3)
	})

	test('sai số pieces attempt 1 → attempt 2 đúng: chạy qua + log fail/ok', async () => {
		let hits = 0
		reply = () => {
			hits++
			return hits === 1
				? { status: 200, body: chat(JSON.stringify({ pieces: [] })) }
				: { status: 200, body: single(SEG_DEFAULT, 'bản dịch') }
		}
		const ctx = await makeCtx()
		await translateStage.run(ctx)
		expect(hits).toBe(2)
		expect(await readArtifact()).toEqual({ segments: [{ segmentId: 'seg-001', literal: 'bản dịch' }] })
		expect(logs.some((l) => l.includes('seg-001') && l.includes('attempt=1') && l.includes('fail'))).toBe(true)
		expect(logs.some((l) => l.includes('seg-001') && l.includes('attempt=2') && l.includes('ok'))).toBe(true)
	})
})

// ── Theme — đọc artifact ở load, inject mọi call; thiếu → HALT phase load ───

describe('translateStage — Theme (translate-quality 04)', () => {
	test('đọc theme.json → inject vào MỌI per-segment call (1 segment = 1 call, mỗi call mang Theme)', async () => {
		reply = (call) => ({ status: 200, body: single(call === 1 ? SEG_DEFAULT : '他见到美姐', 'd') })
		const ctx = await makeCtx({
			transcript: transcript([{ text: SEG_DEFAULT }, { text: '他见到美姐' }]),
			theme: 'Thế giới võ hiệp giang hồ'
		})
		await translateStage.run(ctx)
		expect(phases).toEqual(['load', 'translate'])
		expect(calls).toHaveLength(2)
		for (const call of calls) {
			expect(call.user).toContain('Theme của video')
			expect(call.user).toContain('Thế giới võ hiệp giang hồ')
		}
	})

	test('theme.json thiếu → throw phase load với message rõ ràng, không call LLM, không ghi artifact', async () => {
		reply = () => ({ status: 200, body: single(SEG_DEFAULT, 'd') })
		const ctx = await makeCtx({ theme: 'missing' })
		const error = await translateStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('load')
		expect((error as Error).message).toContain('theme.json')
		expect((error as Error).message).toContain('extract_terms') // chỉ rõ chỗ re-run
		expect(callCount).toBe(0) // không lặng lẽ chạy thiếu bối cảnh — HALT trước call đầu
		await readFile(artifactPath()).then(
			() => expect.unreachable(),
			() => undefined
		)
	})

	test('theme.json hỏng shape (thiếu text / text rỗng) → throw phase load', async () => {
		reply = () => ({ status: 200, body: single(SEG_DEFAULT, 'd') })
		const corrupt = await makeCtx({ theme: 'corrupt' })
		const error1 = await translateStage.run(corrupt).catch((e: unknown) => e)
		expect(phaseOf(error1)).toBe('load')

		const empty = await makeCtx({ theme: '   ' })
		const error2 = await translateStage.run(empty).catch((e: unknown) => e)
		expect(phaseOf(error2)).toBe('load')
	})
})

// ── Song song — hoàn thành bất kỳ thứ tự vẫn ghép đúng segmentId ────────────

describe('translateStage — ghép kết quả theo thứ tự request', () => {
	test('call sau xong trước vẫn map đúng segmentId; shape chốt không timing', async () => {
		// concurrency 3 — cả 3 call chạy cùng lúc; call 1 chậm nhất (xong cuối)
		delays = [40, 25, 10]
		const origins = ['一', '二', '三']
		reply = (call) => ({ status: 200, body: single(origins[call - 1], `D${call}`) })
		const ctx = await makeCtx({
			transcript: transcript([{ text: '一' }, { text: '二' }, { text: '三' }]),
			terms: [],
			provider: entry(3)
		})
		await translateStage.run(ctx)
		expect(callCount).toBe(3)
		const artifact = await readArtifact()
		expect(artifact).toEqual({
			segments: [
				{ segmentId: 'seg-001', literal: 'D1' },
				{ segmentId: 'seg-002', literal: 'D2' },
				{ segmentId: 'seg-003', literal: 'D3' }
			]
		})
		// shape chốt — không timing: mỗi phần tử đúng 2 trường literal + segmentId
		for (const seg of artifact.segments) expect(Object.keys(seg).sort()).toEqual(['literal', 'segmentId'])
	})
})

// ── Retry trong run (JSON hỏng) + log per attempt ───────────────────────────

describe('translateStage — retry JSON hỏng + log per attempt', () => {
	test('attempt 1 JSON hỏng → attempt 2 ok: chạy qua, log đủ fail + ok', async () => {
		let hits = 0
		reply = () => {
			hits++
			return hits === 1 ? { status: 200, body: chat('tôi không trả json đâu') } : { status: 200, body: single(SEG_DEFAULT, 'bản dịch') }
		}
		const ctx = await makeCtx()
		await translateStage.run(ctx)
		expect(hits).toBe(2)
		expect(await readArtifact()).toEqual({ segments: [{ segmentId: 'seg-001', literal: 'bản dịch' }] })
		expect(logs.some((l) => l.includes('seg-001') && l.includes('attempt=1') && l.includes('fail'))).toBe(true)
		expect(logs.some((l) => l.includes('seg-001') && l.includes('attempt=2') && l.includes('ok'))).toBe(true)
	})
})

// ── Fail — đúng phase, không ghi artifact nửa vời ───────────────────────────

describe('translateStage — fail', () => {
	test('provider null → throw phase load', async () => {
		const ctx = await makeCtx({ provider: null })
		const error = await translateStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('load')
	})

	test('transcript.json thiếu → throw phase load', async () => {
		const ctx = await makeCtx({ transcript: 'missing' })
		const error = await translateStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('load')
	})

	test('terms.json thiếu → throw phase load (input artifact của gate)', async () => {
		const ctx = await makeCtx({ terms: 'missing' })
		const error = await translateStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('load')
	})

	test('terms.json hỏng shape (thiếu entries) → throw phase load', async () => {
		const ctx = await makeCtx({ terms: 'corrupt' })
		const error = await translateStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('load')
	})

	test('hết 3 attempt JSON hỏng → throw phase translate, message chứa segment id, không ghi artifact', async () => {
		reply = () => ({ status: 200, body: chat('vẫn không phải json') })
		const ctx = await makeCtx()
		const error = await translateStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('translate')
		expect((error as Error).message).toContain('seg-001')
		await readFile(artifactPath()).then(
			() => expect.unreachable(),
			() => undefined
		)
	})

	test('HTTP 401 (lỗi cấu hình) → fail ngay không đốt attempt', async () => {
		let hits = 0
		reply = () => {
			hits++
			return { status: 401, body: { error: 'bad key' } }
		}
		const ctx = await makeCtx()
		const error = await translateStage.run(ctx).catch((e: unknown) => e)
		expect(phaseOf(error)).toBe('translate')
		expect(hits).toBe(1)
	})
})

// ── Qua engine thật (DB dev) — done + HALT + error file ─────────────────────

describe('translate qua engine — done + HALT', () => {
	let runPrefix: string
	const projectRowIds: string[] = []
	let savedAppConfig: { data: Record<string, unknown> } | null | undefined
	let seededAppConfigData: Record<string, unknown> | null = null

	beforeEach(async () => {
		runPrefix = `hypercut-translate-${crypto.randomUUID().slice(0, 8)}-`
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

	// Project sẵn sàng chạy translate: upstream extract_terms done (integrity v2) +
	// terms.json + gate approved + provider
	async function projectReadyForTranslate(): Promise<string> {
		const [row] = await db
			.insert(projects)
			.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
			.returning()
		projectRowIds.push(row.id)
		const pid = row.id
		const dir = path.join(tempDir, pid)
		await mkdir(dir, { recursive: true })
		await writeFile(
			path.join(dir, 'transcript.json'),
			JSON.stringify(
				transcript([{ text: SEG_DEFAULT, id: 'seg-001' }, { text: '她遇见了段誉', id: 'seg-002' }])
			)
		)
		await writeFile(
			path.join(dir, 'terms.json'),
			JSON.stringify({
				entries: [
					{ word: '小美', vi: 'Tiểu Mỹ' },
					{ word: '段誉', vi: 'Đoạn Dự' }
				]
			})
		)
		await db.update(projects).set({ termbaseGate: 'approved' }).where(eq(projects.id, pid))
		const data = {
			llmProviders: {
				entries: [{ name: 'mock-llm', baseUrl, apiKey: 'k', model: 'mock-model', concurrency: 2 }],
				defaultName: 'mock-llm'
			}
		}
		seededAppConfigData = data
		await db
			.insert(appConfig)
			.values({ id: 1, data, updatedAt: new Date() })
			.onConflictDoUpdate({ target: appConfig.id, set: { data, updatedAt: new Date() } })

		// upstream done: đủ outputs trên disk + status done (integrity v2).
		// theme.json ghi ĐÚNG SHAPE — executor đọc Theme ở phase load (thiếu/hỏng → fail).
		await evaluate(pid)
		for (const rel of stageOutputs('extract_terms')) {
			if (rel === 'terms.json') continue // đã seed đúng shape ở trên — không clobber
			const abs = path.join(tempDir, pid, rel)
			await mkdir(path.dirname(abs), { recursive: true })
			await writeFile(abs, JSON.stringify({ text: 'Thế giới võ hiệp giang hồ' }))
		}
		await db
			.update(stageStates)
			.set({ status: 'done', phase: null })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'extract_terms')))
		return pid
	}

	async function readStates(pid: string): Promise<Record<string, { status: string; phase: string | null }>> {
		const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
		const map: Record<string, { status: string; phase: string | null }> = {}
		for (const r of rows) map[r.stageId] = { status: r.status, phase: r.phase }
		return map
	}

	test('happy path: translate done + translation.json đúng shape', async () => {
		const pid = await projectReadyForTranslate()
		reply = (call) =>
			call === 1 ? { status: 200, body: single(SEG_DEFAULT, 'Tiểu Mỹ đến giang hồ') } : { status: 200, body: single('她遇见了段誉', 'Cô ấy gặp Đoạn Dự') }

		expect((await runStage(pid, 'translate')).ok).toBe(true)
		await waitForIdle(pid)

		const states = await readStates(pid)
		expect(states.translate?.status).toBe('done')
		const artifact = JSON.parse(await readFile(path.join(tempDir, pid, 'translation.json'), 'utf8'))
		expect(artifact).toEqual({
			segments: [
				{ segmentId: 'seg-001', literal: 'Tiểu Mỹ đến giang hồ' },
				{ segmentId: 'seg-002', literal: 'Cô ấy gặp Đoạn Dự' }
			]
		})
	})

	test('hết 3 attempt vẫn hỏng → failed + HALT + errors/translate.json đúng phase', async () => {
		const pid = await projectReadyForTranslate()
		reply = () => ({ status: 200, body: chat('không phải json') })

		expect((await runStage(pid, 'translate')).ok).toBe(true)
		await waitForIdle(pid)

		const states = await readStates(pid)
		expect(states.translate?.status).toBe('failed')
		expect(states.translate?.phase).toBe('translate')
		const error = JSON.parse(await readFile(path.join(tempDir, pid, 'errors', 'translate.json'), 'utf8')) as {
			stage: string
			phase: string
			message: string
		}
		expect(error.stage).toBe('translate')
		expect(error.phase).toBe('translate')
		expect(error.message).toContain('seg-001')
		// HALT dataflow: downstream giữ pending (không dispatchable)
		expect(states.build_subtitles?.status).toBe('pending')
		expect(activeRunExists(pid)).toBe(false)
	})

	test('theme.json hỏng shape (JSON hợp lệ, text rỗng) → failed phase load + errors/translate.json rõ + HALT', async () => {
		const pid = await projectReadyForTranslate()
		// JSON parse được (extract_terms vẫn done — file tồn tại; translate key
		// vẫn tính được qua fingerprintJson) NHƯNG shape Theme sai → executor
		// readTheme null → fail rõ ràng ở load, không lặng lẽ dịch thiếu bối cảnh
		await writeFile(path.join(tempDir, pid, 'theme.json'), '{"text":"   "}')
		reply = () => ({ status: 200, body: single(SEG_DEFAULT, 'd') })

		expect((await runStage(pid, 'translate')).ok).toBe(true)
		await waitForIdle(pid)

		const states = await readStates(pid)
		expect(states.translate?.status).toBe('failed')
		expect(states.translate?.phase).toBe('load')
		const error = JSON.parse(await readFile(path.join(tempDir, pid, 'errors', 'translate.json'), 'utf8')) as {
			stage: string
			phase: string
			message: string
		}
		expect(error.phase).toBe('load')
		expect(error.message).toContain('theme.json')
		expect(error.message).toContain('extract_terms')
		expect(callCount).toBe(0) // không một LLM call nào xảy ra
		// HALT dataflow: downstream giữ pending (không dispatchable)
		expect(states.build_subtitles?.status).toBe('pending')
		expect(activeRunExists(pid)).toBe(false)
	})

	test('theme.json không parse được → dispatch vẫn chạy (integrity chỉ nhìn outputs) → failed phase load', async () => {
		const pid = await projectReadyForTranslate()
		await writeFile(path.join(tempDir, pid, 'theme.json'), 'không phải json')
		reply = () => ({ status: 200, body: single(SEG_DEFAULT, 'd') })

		expect((await runStage(pid, 'translate')).ok).toBe(true)
		await waitForIdle(pid)

		const states = await readStates(pid)
		// v2: evaluate không đọc input artifacts (thiếu/hỏng input là việc executor
		// fail với error file rõ ràng ở phase load) — không còn cache key null
		expect(states.translate?.status).toBe('failed')
		expect(states.translate?.phase).toBe('load')
		const error = JSON.parse(await readFile(path.join(tempDir, pid, 'errors', 'translate.json'), 'utf8')) as {
			stage: string
			phase: string
			message: string
		}
		expect(error.phase).toBe('load')
		expect(error.message).toContain('theme.json')
		expect(callCount).toBe(0) // không một LLM call nào xảy ra
		expect(states.extract_terms?.status).toBe('done') // file tồn tại → done giữ nguyên
		expect(states.build_subtitles?.status).toBe('pending')
		expect(activeRunExists(pid)).toBe(false)
	})
})
