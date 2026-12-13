// Tests termbase (một file terms.json duy nhất — extract_terms ghi, duyệt/sửa
// ghi đè): GET /api/projects/:id/terms, POST /api/projects/:id/gates/termbase/approve,
// PATCH /api/projects/:id/terms. Eden-typed qua `api` thật (api.handle) — không
// cần server đang nghe. DB dev dùng chung — cleanup theo id + app_config save &
// restore (ticket 02 đang chạy song song cùng DB).
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db/index'
import { appConfig, projects, stageStates } from '../../../db/schema'
import { api } from '@api/index'
import { clearProjectBusForTests, subscribe, type BusEvent } from '@api/pipeline/events'
import { stageOutputs, STAGE_IDS, type StageId } from '@api/pipeline/graph'
import {
	evaluate,
	resetEngineForTests,
	runStage,
	startPipeline,
	waitForIdle
} from '@api/pipeline/engine'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { chatWithTheme } from '@api/__tests__/pipeline/theme-fixture.test-helper'

// ── Mock LLM server ─────────────────────────────────────────────────────────

// reply nhận cả user prompt của call — extract_terms dispatch 2 loại call song
// song (extract + Theme — translate-quality 03); phân loại qua output-shape line
let reply: (call: number, user: string) => { status: number; body: unknown }
let callCount = 0

let server: Bun.Server<undefined>
let baseUrl = ''

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			callCount++
			const body = (await req.json()) as { messages?: Array<{ role: string; content: string }> }
			const user = body.messages?.find((m) => m.role === 'user')?.content ?? ''
			const out = reply(callCount, user)
			return new Response(typeof out.body === 'string' ? out.body : JSON.stringify(out.body), {
				status: out.status,
				headers: { 'content-type': 'application/json' }
			})
		}
	})
	baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

// ── Setup ───────────────────────────────────────────────────────────────────

let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []
let savedAppConfig: { data: Record<string, unknown> } | null | undefined
let seededAppConfigData: Record<string, unknown> | null = null

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-terms-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-terms-${crypto.randomUUID().slice(0, 8)}-`
	resetEngineForTests()
	clearProjectBusForTests()
	callCount = 0
	reply = () => ({ status: 500, body: 'no script' })
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	savedAppConfig = row ? { data: row.data } : null
	seededAppConfigData = null
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	if (savedAppConfig === null) {
		// chỉ xoá nếu row hiện tại đúng là row mình seed (guard — test file khác
		// chạy song song cùng DB có thể đã ghi row riêng sau khi mình save null)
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
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
	resetEngineForTests()
	clearProjectBusForTests()
})

async function createProject(): Promise<string> {
	const [row] = await db
		.insert(projects)
		.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
		.returning()
	projectRowIds.push(row.id)
	const dir = path.join(tempDir, row.id)
	await mkdir(dir, { recursive: true })
	// input.mp4 — executor demux cần input trên disk (evaluate đọc env lúc gọi)
	await writeFile(path.join(dir, 'input.mp4'), 'video-input')
	return row.id
}

const dirOf = (pid: string) => path.join(tempDir, pid)

async function put(pid: string, relPath: string, content: string): Promise<void> {
	const abs = path.join(dirOf(pid), relPath)
	await mkdir(path.dirname(abs), { recursive: true })
	await writeFile(abs, content)
}

async function seedProvider(): Promise<void> {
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
}

// Mô phỏng stage done v2: đủ outputs trên disk + status done (integrity là
// chân lý — không còn cache key)
async function fakeDone(pid: string, stageId: StageId): Promise<void> {
	for (const rel of stageOutputs(stageId)) await put(pid, rel, `content-${rel}`)
	await db
		.update(stageStates)
		.set({ status: 'done', phase: null })
		.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, stageId)))
}

async function writeTranscript(pid: string, text: string): Promise<void> {
	await put(
		pid,
		'transcript.json',
		JSON.stringify({
			language: 'zh',
			duration: 4,
			segments: [{ id: 'seg-001', start: 0, end: 2, text, speakerId: null, words: [] }]
		})
	)
}

// Project sẵn sàng + extract_terms đã chạy thật (mock LLM) → gate awaiting-review
async function projectWithTerms(): Promise<string> {
	const pid = await createProject()
	await evaluate(pid)
	for (const s of ['demux', 'separate', 'transcribe'] as StageId[]) await fakeDone(pid, s)
	await writeTranscript(pid, '小美去了江湖')
	await seedProvider()
	reply = chatWithTheme('[{"word":"小美","vi":"Tiểu Mỹ"},{"word":"江湖","vi":"giang hồ"}]')
	expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
	await waitForIdle(pid)
	return pid
}

// ── HTTP helpers ────────────────────────────────────────────────────────────

const getTerms = (pid: string) => api.handle(new Request(`http://localhost/api/projects/${pid}/terms`))
const approve = (pid: string, body: unknown) =>
	api.handle(
		new Request(`http://localhost/api/projects/${pid}/gates/termbase/approve`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		})
	)
const patchTerms = (pid: string, body: unknown) =>
	api.handle(
		new Request(`http://localhost/api/projects/${pid}/terms`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		})
	)

// ── GET /terms ──────────────────────────────────────────────────────────────

describe('GET /api/projects/:id/terms', () => {
	test('project không tồn tại → 404', async () => {
		expect((await getTerms('99999999-9999-4999-8999-999999999999')).status).toBe(404)
	})

	test('extract_terms chưa chạy (chưa có artifact) → 404', async () => {
		const pid = await createProject()
		const res = await getTerms(pid)
		expect(res.status).toBe(404)
	})

	test('đọc terms + state gate', async () => {
		const pid = await projectWithTerms()
		const res = await getTerms(pid)
		expect(res.status).toBe(200)
		const body = (await res.json()) as { gate: string | null; entries: Array<{ word: string; vi: string }> }
		expect(body.gate).toBe('awaiting-review')
		expect(body.entries).toEqual([
			{ word: '小美', vi: 'Tiểu Mỹ' },
			{ word: '江湖', vi: 'giang hồ' }
		])
	})
})

// ── POST /gates/termbase/approve ────────────────────────────────────────────

describe('POST /api/projects/:id/gates/termbase/approve', () => {
	test('project không tồn tại → 404', async () => {
		expect((await approve('99999999-9999-4999-8999-999999999999', { entries: [] })).status).toBe(404)
	})

	test('body sai shape → 400', async () => {
		const pid = await projectWithTerms()
		expect((await approve(pid, {})).status).toBe(400)
		expect((await approve(pid, { entries: 'không phải array' })).status).toBe(400)
		expect((await approve(pid, { entries: [{ word: 'x' }] })).status).toBe(400) // thiếu vi
		expect((await approve(pid, { entries: [{ word: '', vi: 'y' }] })).status).toBe(400) // word rỗng
	})

	test('gate chưa tới lượt (null) → 409', async () => {
		const pid = await createProject()
		const res = await approve(pid, { entries: [] })
		expect(res.status).toBe(409)
	})

	test('approve → 200; ghi đè terms.json {entries đã sửa}; gate approved + event; resume tự chạy translate', async () => {
		const pid = await projectWithTerms()
		const received: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => received.push(e))

		// approve resume → translate TỰ chạy (Approve = resume) — stub ghi đủ outputs → done
		const translateOriginal = STAGE_EXECUTORS.translate
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel, '{"segments":[]}')
			}
		}
		try {
			const res = await approve(pid, {
				entries: [
					{ word: '小美', vi: 'Tiểu Mỹ (đã sửa)' },
					{ word: '小美/美姐', vi: 'Tiểu Mỹ' } // gộp biến thể — user sửa thoải mái
				]
			})
			expect(res.status).toBe(200)
			const body = (await res.json()) as { gate: string; entries: unknown[] }
			expect(body.gate).toBe('approved')
			expect(body.entries).toHaveLength(2)

			const terms = JSON.parse(await readFile(path.join(dirOf(pid), 'terms.json'), 'utf8'))
			expect(terms).toEqual({
				entries: [
					{ word: '小美', vi: 'Tiểu Mỹ (đã sửa)' },
					{ word: '小美/美姐', vi: 'Tiểu Mỹ' }
				]
			})

			const [row] = await db.select().from(projects).where(eq(projects.id, pid))
			expect(row.termbaseGate).toBe('approved')
			const gateEvent = received.find((e) => e.type === 'gate' && e.payload.gateId === 'termbase')
			expect(gateEvent?.payload).toEqual({ gateId: 'termbase', state: 'approved' })
			unsubscribe()

			// Resume mở run ngầm + dispatch translate NGAY — waitForIdle rồi mới
			// assert trạng thái cuối (assert 'pending' giữa chừng flake khi dispatch
			// kịp ghi 'running')
			await waitForIdle(pid)
			const states = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
			expect(states.find((s) => s.stageId === 'translate')?.status).toBe('done')
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})

	test('termbase trống (entries: []) hợp lệ', async () => {
		const pid = await projectWithTerms()
		// resume tự dispatch translate (Approve = resume) — stub ghi outputs, không để executor
		// thật chạy (sẽ chạm provider)
		const translateOriginal = STAGE_EXECUTORS.translate
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel, '{"segments":[]}')
			}
		}
		try {
			const res = await approve(pid, { entries: [] })
			expect(res.status).toBe(200)
			const terms = JSON.parse(await readFile(path.join(dirOf(pid), 'terms.json'), 'utf8'))
			expect(terms).toEqual({ entries: [] })
			await waitForIdle(pid)
			const states = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
			expect(states.find((s) => s.stageId === 'translate')?.status).toBe('done')
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})

	test('gate đã approved → 409 (edit qua PATCH /terms, không re-approve)', async () => {
		const pid = await projectWithTerms()
		// approve đầu mở resume run — stub translate (executor thật sẽ chạm
		// provider) + waitForIdle cho sạch trước approve thứ hai
		const translateOriginal = STAGE_EXECUTORS.translate
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel, '{"segments":[]}')
			}
		}
		try {
			expect((await approve(pid, { entries: [] })).status).toBe(200)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
		const res = await approve(pid, { entries: [] })
		expect(res.status).toBe(409)
	})
})

// ── PATCH /terms — sửa terms sau approval (ghi đè entries, không version) ───

describe('PATCH /api/projects/:id/terms', () => {
	test('project không tồn tại → 404', async () => {
		expect((await patchTerms('99999999-9999-4999-8999-999999999999', { entries: [] })).status).toBe(404)
	})

	test('body sai shape → 400', async () => {
		const pid = await projectWithTerms()
		expect((await patchTerms(pid, { entries: [{ word: 'x' }] })).status).toBe(400)
	})

	test('chưa có terms.json (extract_terms chưa chạy) → 409', async () => {
		const pid = await createProject()
		expect((await patchTerms(pid, { entries: [] })).status).toBe(409)
	})

	test('gate đang awaiting (chưa duyệt) → 409 — sửa trong bảng review rồi bấm Duyệt', async () => {
		const pid = await projectWithTerms()
		expect((await patchTerms(pid, { entries: [] })).status).toBe(409)
	})

	test('gate quay lại awaiting (re-run extract_terms) → 409', async () => {
		const pid = await projectWithTerms()
		// approve resume → translate tự chạy (§5.2) — stub để run kết thúc nhanh
		const translateOriginal = STAGE_EXECUTORS.translate
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel, '{"segments":[]}')
			}
		}
		try {
			expect((await approve(pid, { entries: [] })).status).toBe(200)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
		// transcript mới → extract_terms re-run → gate về awaiting-review
		await writeTranscript(pid, '江湖风波又起')
		reply = chatWithTheme('[]')
		expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
		await waitForIdle(pid)
		expect((await patchTerms(pid, { entries: [] })).status).toBe(409)
	})

	test('sau approval: PATCH → invalidation tường minh — translate chạy lại VỚI terms mới, downstream regenerated', async () => {
		const pid = await projectWithTerms()
		// Stub toàn downstream — đếm attempt per-stage; translate ĐỌC terms.json
		// nhúng vào translation.json để chứng minh "chạy lại với thuật ngữ MỚI".
		const calls: Record<string, number> = {}
		const stub = (stage: StageId): typeof STAGE_EXECUTORS[StageId] => ({
			run: async (ctx) => {
				calls[stage] = (calls[stage] ?? 0) + 1
				for (const rel of stageOutputs(stage)) {
					const abs = path.join(ctx.projectDir, rel)
					await mkdir(path.dirname(abs), { recursive: true })
					if (stage === 'translate' && rel === 'translation.json') {
						const terms = JSON.parse(await readFile(path.join(ctx.projectDir, 'terms.json'), 'utf8')) as {
							entries: Array<{ vi: string }>
						}
						await writeFile(
							abs,
							JSON.stringify({ segments: [], firstTerm: terms.entries[0]?.vi ?? null })
						)
						continue
					}
					if (stage === 'build_subtitles' && rel === 'subtitles.json') {
						// shape hợp lệ — approve subs route đọc cues để regenerate vi.srt
						const subs = {
							segments: [{ id: 'seg-001', textFinal: `lần ${calls[stage]}` }],
							cues: [
								{
									id: 'cue-001',
									segmentId: 'seg-001',
									text: `lần ${calls[stage]}`,
									lines: [`lần ${calls[stage]}`],
									start: 0,
									end: 1,
									cps: 5,
									flags: []
								}
							]
						}
						await writeFile(abs, JSON.stringify(subs))
						continue
					}
					await writeFile(abs, `${stage}#attempt-${calls[stage]}`)
				}
			}
		})
		const swapped: StageId[] = ['translate', 'build_subtitles', 'mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub']
		const originals = new Map<StageId, typeof STAGE_EXECUTORS[StageId]>()
		for (const stage of swapped) {
			originals.set(stage, STAGE_EXECUTORS[stage])
			STAGE_EXECUTORS[stage] = stub(stage)
		}
		try {
			// approve lần đầu — resume tự dispatch translate → done
			expect((await approve(pid, { entries: [{ word: '小美', vi: 'Tiểu Mỹ' }] })).status).toBe(200)
			await waitForIdle(pid)
			expect(calls.translate).toBe(1)
			const first = JSON.parse(await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')) as {
				segments: unknown[]
				firstTerm: string
			}
			expect(first).toEqual({ segments: [], firstTerm: 'Tiểu Mỹ' })

			// PATCH terms sau approval — ghi đè entries, không duyệt lại gate
			const events: BusEvent[] = []
			const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
			const res = await patchTerms(pid, { entries: [{ word: '小美', vi: 'Tiểu Mỹ (v2)' }] })
			expect(res.status).toBe(200)
			const body = (await res.json()) as { gate: string; entries: unknown[] }
			expect(body.gate).toBe('approved') // không duyệt lại gate
			expect(body.entries).toEqual([{ word: '小美', vi: 'Tiểu Mỹ (v2)' }])

			const terms = JSON.parse(await readFile(path.join(dirOf(pid), 'terms.json'), 'utf8'))
			expect(terms).toEqual({ entries: [{ word: '小美', vi: 'Tiểu Mỹ (v2)' }] })

			await waitForIdle(pid)
			unsubscribe()

			// invalidation tường minh (dùng chung routine re-run): ĐÚNG 1
			// event reset đúng subtree translate (KHÔNG extract_terms)
			const resets = events.filter((e) => e.type === 'reset')
			expect(resets).toHaveLength(1)
			expect(resets[0].payload).toEqual({
				stageIds: ['translate', 'build_subtitles', 'mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub']
			})
			// translate + build_subtitles chạy lại thật — với THUẬT NGỮ MỚI
			expect(calls.translate).toBe(2)
			expect(calls.build_subtitles).toBe(2)
			const second = JSON.parse(await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')) as {
				segments: unknown[]
				firstTerm: string
			}
			expect(second).toEqual({ segments: [], firstTerm: 'Tiểu Mỹ (v2)' })
			// upstream không đụng — extract_terms vẫn 1 attempt
			expect(calls.extract_terms).toBeUndefined()
			// fan-out re-run sau approve subs lại (gate re-await khi build_subtitles
			// done lần nữa — subtree chứa stage giữ gate)
			const [row] = await db.select().from(projects).where(eq(projects.id, pid))
			expect(row.termbaseGate).toBe('approved') // GIỮ — subtree không chứa owner
			expect(row.subsGate).toBe('awaiting-review')
			for (const stage of ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
				expect(calls[stage], `${stage} chờ duyệt`).toBeUndefined()
			}

			const approveRes = await api.handle(
				new Request(`http://localhost/api/projects/${pid}/gates/subs/approve`, { method: 'POST' })
			)
			expect(approveRes.status).toBe(200)
			await waitForIdle(pid)
			for (const stage of ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
				expect(calls[stage], `${stage} re-run`).toBe(1)
			}
			const states = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
			for (const s of states) expect(s.status).toBe('done')
			expect(row.termbaseGate).toBe('approved')
		} finally {
			for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
		}
	})

	test('PATCH terms khi translate đang chạy → vẫn 200 NGAY (không 409 — busy guard là của re-run thôi); translate chạy lại với terms mới trong cùng run', async () => {
		const pid = await projectWithTerms()
		// translate executor đọc terms LÚC START → ghi outputs → giữ running
		const translateOriginal = STAGE_EXECUTORS.translate
		let release: () => void = () => {}
		const held = new Promise<void>((r) => (release = r))
		let translateAttempts = 0
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				translateAttempts++
				const attempt = translateAttempts
				const terms = JSON.parse(await readFile(path.join(ctx.projectDir, 'terms.json'), 'utf8')) as {
					entries: Array<{ vi: string }>
				}
				const captured = { vi: terms.entries[0]?.vi ?? null }
				const abs = path.join(ctx.projectDir, 'translation.json')
				await writeFile(abs, JSON.stringify({ segments: [], captured, attempt }))
				await held
			}
		}
		try {
			// approve → resume mở run + dispatch translate → attempt 1 held running
			expect((await approve(pid, { entries: [{ word: '小美', vi: 'Tiểu Mỹ' }] })).status).toBe(200)
			const readTranslateStatus = async () => {
				const [r] = await db
					.select()
					.from(stageStates)
					.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'translate')))
				return r?.status
			}
			for (let i = 0; i < 500 && (await readTranslateStatus()) !== 'running'; i++) await Bun.sleep(2)

			// PATCH GIỮA CHỪNG — response 200 NGAY (route không đợi run, không 409:
			// invalidation giữa chừng là hành vi chính thức — engine tự invalidated
			// attempt cũ rồi re-dispatch với inputs mới)
			const res = await patchTerms(pid, { entries: [{ word: '小美', vi: 'Tiểu Mỹ (v2)' }] })
			expect(res.status).toBe(200)
			const body = (await res.json()) as { gate: string }
			expect(body.gate).toBe('approved')

			release()
			await waitForIdle(pid)
			// attempt 1 bị invalidated → attempt 2 đọc terms mới
			expect(translateAttempts).toBe(2)
			const final = JSON.parse(await readFile(path.join(dirOf(pid), 'translation.json'), 'utf8')) as {
				captured: { vi: string }
				attempt: number
			}
			expect(final.attempt).toBe(2)
			expect(final.captured).toEqual({ vi: 'Tiểu Mỹ (v2)' })
			const states = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
			expect(states.find((s) => s.stageId === 'translate')?.status).toBe('done')
		} finally {
			release() // phòng test fail giữa chừng — không treo run của test kế
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})
})

// ── Flag review OFF — pipeline TỰ duyệt (project config, chốt lúc tạo) ──────

describe('review flag OFF — pipeline tự duyệt', () => {
	test('review.extractTerms false → extract_terms done tự approved, translate dispatch NGAY', async () => {
		const pid = await createProject()
		await db.update(projects).set({ config: { review: { extractTerms: false } } }).where(eq(projects.id, pid))
		await evaluate(pid)
		for (const s of ['demux', 'separate', 'transcribe'] as StageId[]) await fakeDone(pid, s)
		await writeTranscript(pid, '小美去了江湖')
		await seedProvider()
		const translateOriginal = STAGE_EXECUTORS.translate
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel, '{"segments":[]}')
			}
		}
		try {
			reply = chatWithTheme('[{"word":"小美","vi":"Tiểu Mỹ"}]')
			expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
			await waitForIdle(pid)
			const [row] = await db.select().from(projects).where(eq(projects.id, pid))
			expect(row.termbaseGate).toBe('approved') // TỰ duyệt — không awaiting-review
			const terms = JSON.parse(await readFile(path.join(dirOf(pid), 'terms.json'), 'utf8'))
			expect(terms).toEqual({ entries: [{ word: '小美', vi: 'Tiểu Mỹ' }] }) // entries LLM nguyên văn
			const states = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
			expect(states.find((s) => s.stageId === 'translate')?.status).toBe('done') // dispatch ngay trong cùng run
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})

	test('sửa terms sau khi tự duyệt → PATCH hoạt động như thường (gate approved)', async () => {
		const pid = await createProject()
		await db.update(projects).set({ config: { review: { extractTerms: false } } }).where(eq(projects.id, pid))
		await evaluate(pid)
		for (const s of ['demux', 'separate', 'transcribe'] as StageId[]) await fakeDone(pid, s)
		await writeTranscript(pid, '小美去了江湖')
		await seedProvider()
		const translateOriginal = STAGE_EXECUTORS.translate
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel, '{"segments":[]}')
			}
		}
		try {
			reply = chatWithTheme('[]')
			expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
			await waitForIdle(pid)
			// Sửa terms sau hậu kỳ — gate đã tự approved nên PATCH mở
			expect((await patchTerms(pid, { entries: [{ word: '小美', vi: 'Tiểu Mỹ (sửa)' }] })).status).toBe(200)
			await waitForIdle(pid)
			const terms = JSON.parse(await readFile(path.join(dirOf(pid), 'terms.json'), 'utf8'))
			expect(terms).toEqual({ entries: [{ word: '小美', vi: 'Tiểu Mỹ (sửa)' }] })
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})
})
