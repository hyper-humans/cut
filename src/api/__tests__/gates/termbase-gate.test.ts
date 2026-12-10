// Tests gate API termbase (ticket 04 — spec pipeline-step-spec §4.4 gate + §5.1):
// GET /api/projects/:id/terms/candidates, POST /api/projects/:id/gates/termbase/approve,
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
import { computeCacheKey, stageOutputs, STAGE_IDS, type StageId } from '@api/pipeline/graph'
import { getGlobalConfig, resolveProjectConfig } from '@api/config/global-config'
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
	// input.mp4 — cache key demux cần input trên disk (evaluate đọc env lúc gọi)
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

async function fakeDone(pid: string, stageId: StageId): Promise<void> {
	for (const rel of stageOutputs(stageId)) await put(pid, rel, `content-${rel}`)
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
async function projectWithCandidates(): Promise<string> {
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

const getCandidates = (pid: string) => api.handle(new Request(`http://localhost/api/projects/${pid}/terms/candidates`))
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

// ── GET /terms/candidates ───────────────────────────────────────────────────

describe('GET /api/projects/:id/terms/candidates', () => {
	test('project không tồn tại → 404', async () => {
		expect((await getCandidates('99999999-9999-4999-8999-999999999999')).status).toBe(404)
	})

	test('extract_terms chưa chạy (chưa có artifact) → 404', async () => {
		const pid = await createProject()
		const res = await getCandidates(pid)
		expect(res.status).toBe(404)
	})

	test('đọc candidates + state gate', async () => {
		const pid = await projectWithCandidates()
		const res = await getCandidates(pid)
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
		const pid = await projectWithCandidates()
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

	test('approve → 200; terms.json {version: 1, entries đã sửa}; gate approved + event; resume tự chạy translate', async () => {
		const pid = await projectWithCandidates()
		const received: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => received.push(e))

		// approve resume → translate TỰ chạy (§5.2) — stub ghi đủ outputs → done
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
			const body = (await res.json()) as { version: number; gate: string; entries: unknown[] }
			expect(body.version).toBe(1)
			expect(body.gate).toBe('approved')
			expect(body.entries).toHaveLength(2)

			const terms = JSON.parse(await readFile(path.join(dirOf(pid), 'terms.json'), 'utf8'))
			expect(terms).toEqual({
				version: 1,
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
			// assert trạng thái cuối (assert 'ready' giữa chừng flake khi dispatch
			// kịp ghi 'running')
			await waitForIdle(pid)
			const states = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
			expect(states.find((s) => s.stageId === 'translate')?.status).toBe('done')
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})

	test('termbase trống (entries: []) hợp lệ', async () => {
		const pid = await projectWithCandidates()
		// resume tự dispatch translate (§5.2) — stub ghi outputs, không để executor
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
			expect(terms).toEqual({ version: 1, entries: [] })
			await waitForIdle(pid)
			const states = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
			expect(states.find((s) => s.stageId === 'translate')?.status).toBe('done')
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})

	test('gate đã approved → 409 (edit qua PATCH /terms, không re-approve)', async () => {
		const pid = await projectWithCandidates()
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

// ── PATCH /terms — edit sau approval, version++ một bước ────────────────────

describe('PATCH /api/projects/:id/terms', () => {
	test('project không tồn tại → 404', async () => {
		expect((await patchTerms('99999999-9999-4999-8999-999999999999', { entries: [] })).status).toBe(404)
	})

	test('body sai shape → 400', async () => {
		const pid = await projectWithCandidates()
		expect((await patchTerms(pid, { entries: [{ word: 'x' }] })).status).toBe(400)
	})

	test('chưa approve lần nào (terms.json chưa có) → 409', async () => {
		const pid = await projectWithCandidates()
		expect((await patchTerms(pid, { entries: [] })).status).toBe(409)
	})

	test('gate quay lại awaiting (re-run extract_terms) → 409', async () => {
		const pid = await projectWithCandidates()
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

	test('sau approval: version++ một bước + translate TỰ re-run theo cache key (không duyệt lại gate, không cần start)', async () => {
		const pid = await projectWithCandidates()
		const translateOriginal = STAGE_EXECUTORS.translate
		let translateRuns = 0
		STAGE_EXECUTORS.translate = {
			run: async (ctx) => {
				translateRuns++
				for (const rel of stageOutputs('translate')) await put(ctx.projectId, rel, '{"segments":[]}')
			}
		}
		try {
			// approve lần đầu (version 1) — resume tự dispatch translate → done với key K1
			expect((await approve(pid, { entries: [{ word: '小美', vi: 'Tiểu Mỹ' }] })).status).toBe(200)
			await waitForIdle(pid)
			const readTranslate = async () => {
				const [row] = await db
					.select()
					.from(stageStates)
					.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'translate')))
				return row
			}
			const afterFirst = await readTranslate()
			expect(afterFirst?.status).toBe('done')
			const key1 = afterFirst?.cacheKey ?? null
			expect(key1).not.toBeNull()
			expect(translateRuns).toBe(1)

			// PATCH terms — sửa thoải mái → version++ một bước
			const res = await patchTerms(pid, { entries: [{ word: '小美', vi: 'Tiểu Mỹ (v2)' }] })
			expect(res.status).toBe(200)
			const body = (await res.json()) as { version: number; gate: string }
			expect(body.version).toBe(2)
			expect(body.gate).toBe('approved') // không duyệt lại gate

			const terms = JSON.parse(await readFile(path.join(dirOf(pid), 'terms.json'), 'utf8'))
			expect(terms).toEqual({ version: 2, entries: [{ word: '小美', vi: 'Tiểu Mỹ (v2)' }] })

			await waitForIdle(pid) // resume tự re-run — không cần startPipeline
			const afterPatch = await readTranslate()
			expect(afterPatch?.status).toBe('done') // key lệch → tự re-run xong
			expect(translateRuns).toBe(2)
			const [row] = await db.select().from(projects).where(eq(projects.id, pid))
			const global = await getGlobalConfig()
			const key2 = await computeCacheKey(pid, 'translate', {
				global,
				config: resolveProjectConfig(global, row)
			})
			expect(key2).not.toEqual(key1) // version++ đổi cache key translate (spec §7)
			expect(afterPatch?.cacheKey).toEqual(key2) // key mới lưu sau re-run
		} finally {
			STAGE_EXECUTORS.translate = translateOriginal
		}
	})
})
