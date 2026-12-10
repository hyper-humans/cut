// Tests gate plumbing termbase (ticket 04 — spec effort §5 + pipeline-step-spec
// §5.1): extract_terms done → gate awaiting-review + event; approve → gate
// approved + translate ready; stage trước gate re-run → gate quay lại
// awaiting-review, terms.json cũ giữ nguyên, translate blocked tới approve lại.
// app_config save & restore quanh test — DB dev dùng chung (không TRUNCATE).
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig, projects, stageStates } from '../../../db/schema'
import { clearProjectBusForTests, subscribe, type BusEvent } from '@api/pipeline/events'
import { computeCacheKey, STAGE_IDS, stageOutputs, type StageId } from '@api/pipeline/graph'
import {
	activeRunExists,
	evaluate,
	evaluateAllProjectsForConfigChange,
	evaluateAndDispatchAfter,
	resetEngineForTests,
	runStage,
	setGateState,
	startPipeline,
	waitForIdle
} from '@api/pipeline/engine'
import { getGlobalConfig, resolveProjectConfig } from '@api/config/global-config'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { chat, chatWithTheme, themeJsonContent, THEME_CONTENT } from '@api/__tests__/pipeline/theme-fixture.test-helper'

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

// ── Setup: temp project dir + DB rows riêng + app_config save & restore ─────

let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []
let savedAppConfig: { data: Record<string, unknown> } | null | undefined
let seededAppConfigData: Record<string, unknown> | null = null

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-gate-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-gate-${crypto.randomUUID().slice(0, 8)}-`
	resetEngineForTests()
	clearProjectBusForTests()
	callCount = 0
	reply = () => ({ status: 500, body: 'no script' })
	// save & restore app_config — ticket 02 đang chạy test song song cùng DB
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

async function createProject(opts: { withInput?: boolean } = {}): Promise<string> {
	const [row] = await db
		.insert(projects)
		.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
		.returning()
	projectRowIds.push(row.id)
	const dir = path.join(tempDir, row.id)
	await mkdir(dir, { recursive: true })
	if (opts.withInput !== false) await writeFile(path.join(dir, 'input.mp4'), 'video-input')
	return row.id
}

const dirOf = (pid: string) => path.join(tempDir, pid)

async function put(pid: string, relPath: string, content = `content-${relPath}`): Promise<void> {
	const abs = path.join(dirOf(pid), relPath)
	await mkdir(path.dirname(abs), { recursive: true })
	await writeFile(abs, content)
}

// Seed llmProviders entry trỏ mock server (deep-merge lên defaults khi đọc)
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

// Mô phỏng stage done: đủ outputs + status/cacheKey khớp key hiện tại.
// theme.json ghi JSON parse được — translate key fingerprintJson(theme)
// (translate-quality 04); junk nội dung chỉ hợp cho file không ai đọc.
async function fakeDone(pid: string, stageId: StageId): Promise<void> {
	for (const rel of stageOutputs(stageId)) {
		await put(pid, rel, rel === 'theme.json' ? themeJsonContent() : `content-${rel}`)
	}
	const [row] = await db.select().from(projects).where(eq(projects.id, pid))
	const global = await getGlobalConfig()
	const key = await computeCacheKey(pid, stageId, {
		global,
		config: resolveProjectConfig(global, row)
	})
	expect(key).not.toBeNull()
	await db
		.update(stageStates)
		.set({ status: 'done', cacheKey: key, phase: null })
		.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, stageId)))
}

type StatusMap = Record<string, { status: string; phase: string | null; cacheKey: string | null }>

async function readStates(pid: string): Promise<StatusMap> {
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
	const map: StatusMap = {}
	for (const r of rows) map[r.stageId] = { status: r.status, phase: r.phase, cacheKey: r.cacheKey }
	return map
}

async function gateOf(pid: string): Promise<string | null> {
	const [row] = await db.select({ termbaseGate: projects.termbaseGate }).from(projects).where(eq(projects.id, pid))
	return row?.termbaseGate ?? null
}

// Dựng project sẵn sàng chạy extract_terms: demux..transcribe done + transcript.json
async function projectReadyForExtract(): Promise<string> {
	const pid = await createProject()
	await evaluate(pid)
	for (const s of ['demux', 'separate', 'transcribe'] as StageId[]) await fakeDone(pid, s)
	await put(pid, 'transcript.json', JSON.stringify({
		language: 'zh',
		duration: 4,
		segments: [{ id: 'seg-001', start: 0, end: 2, text: '小美去了江湖', speakerId: null, words: [] }]
	}))
	await seedProvider()
	return pid
}

// ── Gate dominance: gate chưa approved chặn mọi stage phía dưới (dù done) ───

describe('evaluate — gate dominance (spec §5.1: translate blocked tới khi approve lại)', () => {
	test('translate done + gate quay về awaiting-review → demote về blocked', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate'] as StageId[]) {
			await fakeDone(pid, s)
		}
		await db.update(projects).set({ termbaseGate: 'approved' }).where(eq(projects.id, pid))
		await evaluate(pid)
		expect((await readStates(pid)).translate?.status).toBe('done')

		// re-run extract_terms → gate quay lại awaiting (mô phỏng: set trực tiếp)
		await db.update(projects).set({ termbaseGate: 'awaiting-review' }).where(eq(projects.id, pid))
		await evaluate(pid)
		expect((await readStates(pid)).translate?.status).toBe('blocked')
	})

	test('translate done + gate null (chưa tới lượt) → blocked', async () => {
		const pid = await createProject()
		await evaluate(pid)
		for (const s of ['demux', 'separate', 'transcribe', 'extract_terms', 'translate'] as StageId[]) {
			await fakeDone(pid, s)
		}
		await evaluate(pid) // gate null
		expect((await readStates(pid)).translate?.status).toBe('blocked')
	})
})

// ── Gate plumbing qua executor thật + seam engine ───────────────────────────

describe('termbase gate plumbing', () => {
	test('runStage extract_terms (executor thật, mock LLM) → done + gate awaiting-review + event gate', async () => {
		const pid = await projectReadyForExtract()
		reply = chatWithTheme('[{"word":"小美","vi":"Tiểu Mỹ"}]')

		const received: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => received.push(e))
		try {
			const result = await runStage(pid, 'extract_terms')
			expect(result.ok).toBe(true)
			await waitForIdle(pid)
		} finally {
			unsubscribe()
		}

		const states = await readStates(pid)
		expect(states.extract_terms?.status).toBe('done')
		expect(states.extract_terms?.cacheKey).not.toBeNull() // cacheKey ghi vào stage_states khi chạy
		expect(await gateOf(pid)).toBe('awaiting-review')
		const gateEvent = received.find((e) => e.type === 'gate' && e.payload.gateId === 'termbase')
		expect(gateEvent).toBeDefined()
		const candidates = JSON.parse(await readFile(path.join(dirOf(pid), 'terms-candidates.json'), 'utf8'))
		expect(candidates.entries).toEqual([{ word: '小美', vi: 'Tiểu Mỹ' }])
		// gate chưa approve → translate đứng blocked
		expect(states.translate?.status).toBe('blocked')
	})

	test('approve (setGateState + evaluateAndDispatchAfter) → gate approved + translate ready; startPipeline → translate chạy done', async () => {
		const pid = await projectReadyForExtract()
		reply = chatWithTheme('[{"word":"小美","vi":"Tiểu Mỹ"}]')
		// chạy extract_terms thật trước → done + gate awaiting-review
		expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
		await waitForIdle(pid)
		expect(await gateOf(pid)).toBe('awaiting-review')
		expect((await readStates(pid)).translate?.status).toBe('blocked')

		// chưa có input.mp4 → demux không cản; fake translate executor ghi output
		const translateOriginal = STAGE_EXECUTORS.translate
		let translateRuns = 0
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				translateRuns++
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel)
			}
		}
		try {
			await setGateState(pid, 'termbase', 'approved')
			expect(await gateOf(pid)).toBe('approved')
			await evaluateAndDispatchAfter(pid) // run KHÔNG active → chỉ evaluate
			expect((await readStates(pid)).translate?.status).toBe('ready')

			// startPipeline → dispatch translate → done (extract_terms done + key khớp → không chạy lại)
			await startPipeline(pid)
			await waitForIdle(pid)
			const states = await readStates(pid)
			expect(translateRuns).toBe(1)
			expect(states.translate?.status).toBe('done')
			const keyAfterDone = states.translate?.cacheKey ?? null
			expect(keyAfterDone).not.toBeNull()

			// version++ đổi cache key translate (spec §7) — ghi terms.json version 2
			await put(pid, 'terms.json', JSON.stringify({ version: 2, entries: [{ word: '小美', vi: 'Tiểu Mỹ (sửa)' }] }))
			const [row] = await db.select().from(projects).where(eq(projects.id, pid))
			const global = await getGlobalConfig()
			const newKey = await computeCacheKey(pid, 'translate', {
				global,
				config: resolveProjectConfig(global, row)
			})
			expect(newKey).not.toBeNull()
			expect(newKey).not.toEqual(keyAfterDone) // key đổi → translate re-run theo cache key
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})

	test('retry 3 attempt vẫn hỏng → failed + HALT + errors/extract_terms.json đúng phase; gate chưa mở', async () => {
		const pid = await projectReadyForExtract()
		// JSON rác CHỈ cho call extract (Theme call OK) — rejection đến từ
		// 'chunk-001' deterministic (không đua với Theme call)
		reply = (_call, user) =>
			user.includes('{"text"')
				? { status: 200, body: chat(JSON.stringify({ text: THEME_CONTENT })) }
				: { status: 200, body: chat('tôi không trả json đâu') }

		const result = await runStage(pid, 'extract_terms')
		expect(result.ok).toBe(true)
		await waitForIdle(pid)

		const states = await readStates(pid)
		expect(states.extract_terms?.status).toBe('failed')
		expect(states.extract_terms?.phase).toBe('extract')
		const error = JSON.parse(
			await readFile(path.join(dirOf(pid), 'errors', 'extract_terms.json'), 'utf8')
		) as { stage: string; phase: string; message: string }
		expect(error.stage).toBe('extract_terms')
		expect(error.phase).toBe('extract')
		expect(error.message).toContain('chunk-001')
		// HALT: downstream không bao giờ ready; gate chưa tới lượt (executor fail
		// → không set awaiting-review); log per attempt đã publish qua bus
		expect(states.translate?.status).toBe('blocked')
		expect(await gateOf(pid)).toBeNull()
		expect(activeRunExists(pid)).toBe(false)
	})

	// translate-quality 03 — STAGE_OUTPUTS extract_terms += theme.json: done ⟺ đủ
	// 2 artifact (spec §4.4 revise). Project cũ chỉ có terms-candidates.json tự
	// rơi khỏi done (key KHÔNG đổi — Theme là output của stage) → re-run sinh đủ.
	test('project cũ thiếu theme.json → rơi khỏi done (ready); re-run sinh đủ 2 artifact → done', async () => {
		const pid = await projectReadyForExtract()
		// mô phỏng project cũ: done + key khớp NHƯNG trên disk chỉ có
		// terms-candidates.json (chưa có theme.json)
		await put(pid, 'terms-candidates.json', 'candidates')
		const [row] = await db.select().from(projects).where(eq(projects.id, pid))
		const global = await getGlobalConfig()
		const key = await computeCacheKey(pid, 'extract_terms', {
			global,
			config: resolveProjectConfig(global, row)
		})
		expect(key).not.toBeNull() // cache key extract_terms KHÔNG đổi (Theme là output)
		await db
			.update(stageStates)
			.set({ status: 'done', cacheKey: key, phase: null })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'extract_terms')))

		await evaluate(pid)
		expect((await readStates(pid)).extract_terms?.status).toBe('ready') // không còn done

		// re-run khi tới lượt: executor thật + mock LLM → đủ 2 artifact → done
		reply = chatWithTheme('[{"word":"小美","vi":"Tiểu Mỹ"}]')
		expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
		await waitForIdle(pid)
		const after = await readStates(pid)
		expect(after.extract_terms?.status).toBe('done')
		await readFile(path.join(dirOf(pid), 'theme.json'), 'utf8') // theme.json có mặt
		await expect(readFile(path.join(dirOf(pid), 'terms-candidates.json'), 'utf8')).resolves.toContain('小美')
		expect(await gateOf(pid)).toBe('awaiting-review') // gate plumbing không đổi
	})

	test('re-run extract_terms sau approved → gate quay lại awaiting-review; terms.json cũ giữ nguyên; translate blocked', async () => {		const pid = await projectReadyForExtract()
		reply = chatWithTheme('[{"word":"小美","vi":"Tiểu Mỹ"}]')
		// lần chạy đầu: extract_terms done → gate awaiting-review
		expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
		await waitForIdle(pid)
		expect(await gateOf(pid)).toBe('awaiting-review')

		const translateOriginal = STAGE_EXECUTORS.translate
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel)
			}
		}
		try {
			// approve lần 1 → terms.json version 1 (mô phỏng artifact của route approve)
			await setGateState(pid, 'termbase', 'approved')
			await put(pid, 'terms.json', JSON.stringify({ version: 1, entries: [{ word: '小美', vi: 'Tiểu Mỹ' }] }))
			await evaluate(pid)
			expect((await readStates(pid)).translate?.status).toBe('ready')

			// re-run extract_terms với transcript mới (đúng scenario spec §5.1 —
			// transcript unchanged + key khớp thì re-run là no-op hợp lệ)
			await put(pid, 'transcript.json', JSON.stringify({
				language: 'zh',
				duration: 6,
				segments: [{ id: 'seg-001', start: 0, end: 3, text: '江湖风波又起', speakerId: null, words: [] }]
			}))
			reply = chatWithTheme('[{"word":"江湖","vi":"giang hồ"}]')
			const result = await runStage(pid, 'extract_terms')
			expect(result.ok).toBe(true)
			await waitForIdle(pid)
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}

		expect(await gateOf(pid)).toBe('awaiting-review')
		const candidates = JSON.parse(await readFile(path.join(dirOf(pid), 'terms-candidates.json'), 'utf8'))
		expect(candidates.entries).toEqual([{ word: '江湖', vi: 'giang hồ' }]) // candidates mới
		const terms = JSON.parse(await readFile(path.join(dirOf(pid), 'terms.json'), 'utf8'))
		expect(terms).toEqual({ version: 1, entries: [{ word: '小美', vi: 'Tiểu Mỹ' }] }) // terms.json cũ giữ nguyên
		expect((await readStates(pid)).translate?.status).toBe('blocked') // tới khi approve lại
	})

	test('approve khi idle + resume → mở run ngầm, translate dispatch NGAY (§5.2 Approve = resume)', async () => {
		const pid = await projectReadyForExtract()
		reply = chatWithTheme('[{"word":"小美","vi":"Tiểu Mỹ"}]')
		// extract_terms done → gate awaiting-review → run kết thúc (idle)
		expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
		await waitForIdle(pid)
		expect(await gateOf(pid)).toBe('awaiting-review')
		expect((await readStates(pid)).translate?.status).toBe('blocked')

		const translateOriginal = STAGE_EXECUTORS.translate
		let translateRuns = 0
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				translateRuns++
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel)
			}
		}
		try {
			await setGateState(pid, 'termbase', 'approved')
			await evaluateAndDispatchAfter(pid, { resume: true })
			// resume mở run ngầm — không cần startPipeline nữa
			expect(activeRunExists(pid)).toBe(true)
			await waitForIdle(pid)
			const states = await readStates(pid)
			expect(translateRuns).toBe(1)
			expect(states.translate?.status).toBe('done')
			expect(activeRunExists(pid)).toBe(false) // hết việc → run kết thúc sạch
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})

	test('config đổi khi idle → chỉ evaluate, KHÔNG dispatch (spec effort §4: engine evaluate)', async () => {
		const pid = await projectReadyForExtract()
		reply = chatWithTheme('[{"word":"小美","vi":"Tiểu Mỹ"}]')
		expect((await runStage(pid, 'extract_terms')).ok).toBe(true)
		await waitForIdle(pid)
		// mô phỏng đã approved → translate ready (không resume)
		await setGateState(pid, 'termbase', 'approved')
		await put(pid, 'terms.json', JSON.stringify({ version: 1, entries: [{ word: '小美', vi: 'Tiểu Mỹ' }] }))
		await evaluate(pid)
		expect((await readStates(pid)).translate?.status).toBe('ready')

		const translateOriginal = STAGE_EXECUTORS.translate
		let translateRuns = 0
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				translateRuns++
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel)
			}
		}
		try {
			// config change path — evaluateAllProjectsForConfigChange không resume
			const { evaluateAllProjectsForConfigChange } = await import('@api/pipeline/engine')
			await evaluateAllProjectsForConfigChange([pid])
			expect(translateRuns).toBe(0) // idle → ready chờ run kế, không tự chạy
			expect(activeRunExists(pid)).toBe(false)
			expect((await readStates(pid)).translate?.status).toBe('ready')
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})

	test('sweeper scope — evaluateAllProjectsForConfigChange chỉ đụng project được truyền vào', async () => {
		// Regression: sweeper unscoped evaluate MỌI row trong stage_states — gồm
		// project thật ngoài fixture. Process test trỏ PROJECTS_DIR vào temp dir
		// rỗng → mọi key null → status project thật bị đè done→blocked (từng phá
		// project dev thật khi chạy `bun test`). Victim 'done' ngoài scope phải
		// nguyên vẹn status lẫn cacheKey.
		const [victim] = await db
			.insert(projects)
			.values({ name: `sweeper-victim-${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
			.returning()
		for (const stage of STAGE_IDS) {
			await db
				.insert(stageStates)
				.values({ projectId: victim.id, stageId: stage, status: 'done', cacheKey: 'victim-key' })
		}
		try {
			const pid = await projectReadyForExtract()
			await evaluateAllProjectsForConfigChange([pid])
			const victimStates = await db.select().from(stageStates).where(eq(stageStates.projectId, victim.id))
			expect(victimStates.length).toBe(STAGE_IDS.length)
			for (const s of victimStates) {
				expect(s.status).toBe('done')
				expect(s.cacheKey).toBe('victim-key')
			}
		} finally {
			await db.delete(stageStates).where(eq(stageStates.projectId, victim.id))
			await db.delete(projects).where(eq(projects.id, victim.id))
		}
	})

	test('sweeper scope — unscoped (path PUT /api/config) bỏ qua project không có dir dưới PROJECTS_DIR', async () => {
		// Regression 2: route PUT /api/config gọi sweeper KHÔNG truyền ids — trong
		// process test (PROJECTS_DIR = temp dir của file khác do bun test chạy cùng
		// process) đánh trúng project thật ngoài fixture: mọi key null → done bị đè
		// blocked. Rule: sweeper chỉ chạm project mà project dir của nó tồn tại
		// dưới PROJECTS_DIR hiện tại — victim không có dir → bỏ qua nguyên vẹn.
		const [victim] = await db
			.insert(projects)
			.values({ name: `sweeper-victim-${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
			.returning()
		for (const stage of STAGE_IDS) {
			await db
				.insert(stageStates)
				.values({ projectId: victim.id, stageId: stage, status: 'done', cacheKey: 'victim-key' })
		}
		try {
			await evaluateAllProjectsForConfigChange() // unscoped — đúng path của route
			const victimStates = await db.select().from(stageStates).where(eq(stageStates.projectId, victim.id))
			expect(victimStates.length).toBe(STAGE_IDS.length)
			for (const s of victimStates) {
				expect(s.status).toBe('done')
				expect(s.cacheKey).toBe('victim-key')
			}
		} finally {
			await db.delete(stageStates).where(eq(stageStates.projectId, victim.id))
			await db.delete(projects).where(eq(projects.id, victim.id))
		}
	})
})
