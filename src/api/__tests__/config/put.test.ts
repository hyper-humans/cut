import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig } from '../../../db/schema'
import { api } from '@api/index'

// app_config singleton — save & restore quanh test (DB dev dùng chung)
let priorRow: { id: number; data: Record<string, unknown>; updatedAt: Date } | null = null

beforeEach(async () => {
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	priorRow = row ?? null
	if (row) await db.delete(appConfig).where(eq(appConfig.id, 1))
})

afterEach(async () => {
	await db.delete(appConfig).where(eq(appConfig.id, 1))
	if (priorRow) {
		await db.insert(appConfig).values({ id: priorRow.id, data: priorRow.data, updatedAt: priorRow.updatedAt })
		priorRow = null
	}
})

function put(body: unknown): Promise<Response> {
	return api.handle(
		new Request('http://localhost/api/config', {
			method: 'PUT',
			body: JSON.stringify(body),
			headers: { 'content-type': 'application/json' }
		})
	)
}

describe('PUT /api/config', () => {
	test('partial object → deep-merge + upsert singleton + trả full merged', async () => {
		const res = await put({ demux: { maxDuration: 600 }, mux: { backgroundVolume: 0.4 } })
		expect(res.status).toBe(200)
		const merged = (await res.json()) as Record<string, unknown>
		expect((merged.demux as { maxDuration: number }).maxDuration).toBe(600)
		expect((merged.mux as { backgroundVolume: number }).backgroundVolume).toBe(0.4)
		expect((merged.mux as { volumeVocal: number }).volumeVocal).toBe(1.0) // default còn nguyên

		// GET thấy thay đổi (không cache in-memory)
		const res2 = await api.handle(new Request('http://localhost/api/config'))
		const cfg = (await res2.json()) as typeof merged
		expect((cfg.demux as { maxDuration: number }).maxDuration).toBe(600)

		// chỉ 1 row singleton
		const rows = await db.select().from(appConfig)
		expect(rows).toHaveLength(1)
	})

	test('2 PUT liên tiếp merge chồng nhau, không mất data lần trước', async () => {
		await put({ demux: { maxDuration: 100 } })
		const res = await put({ demux: { maxDuration: 200 }, tts: { defaultVoice: 'hub:custom' } })
		expect(res.status).toBe(200)
		const merged = (await res.json()) as { demux: { maxDuration: number }; tts: { defaultVoice: string } }
		expect(merged.demux.maxDuration).toBe(200)
		expect(merged.tts.defaultVoice).toBe('hub:custom')
	})

	test('sai kiểu giá trị → 400 (validate thủ công — Elysia 1.4 lenient không 400 nổi)', async () => {
		expect((await put({ demux: { maxDuration: 'chuỗi' } })).status).toBe(400)
		expect((await put({ demux: 42 })).status).toBe(400)
		expect((await put({ transcribe: { pollIntervalMs: 1.5 } })).status).toBe(400) // Integer
	})

	test('key lạ (section lẫn trong section) → 400', async () => {
		expect((await put({ khongTonTai: {} })).status).toBe(400)
		expect((await put({ demux: { khongTonTai: 1 } })).status).toBe(400)
	})

	test('entry llmProviders thiếu field bắt buộc → 400', async () => {
		const res = await put({
			llmProviders: { entries: [{ name: 'p1', baseUrl: 'https://x/v1', model: 'm', concurrency: 2 }] } // thiếu apiKey
		})
		expect(res.status).toBe(400)
	})

	test('defaultName lạ (không khớp entry nào sau merge) → 400, không lưu', async () => {
		expect((await put({ llmProviders: { defaultName: 'ghost' } })).status).toBe(400)
		// sau merge vẫn lạ (entries trống) → 400
		expect((await put({ llmProviders: { entries: [{ name: 'p1', baseUrl: 'https://x/v1', apiKey: 'k', model: 'm', concurrency: 1 }] } })).status).toBe(200)
		expect((await put({ llmProviders: { defaultName: 'ghost' } })).status).toBe(400)
		// defaultName khớp entry đã lưu → 200
		expect((await put({ llmProviders: { defaultName: 'p1' } })).status).toBe(200)
		const cfg = (await api.handle(new Request('http://localhost/api/config')).then((r) => r.json())) as {
			llmProviders: { defaultName: string | null }
		}
		expect(cfg.llmProviders.defaultName).toBe('p1')
	})

	test('body không phải object → 400', async () => {
		const res = await api.handle(
			new Request('http://localhost/api/config', {
				method: 'PUT',
				body: JSON.stringify([1, 2]),
				headers: { 'content-type': 'application/json' }
			})
		)
		expect(res.status).toBe(400)
	})

	test('sweeper scope — PUT config dưới PROJECTS_DIR ngoại lai không đè project không có dir', async () => {
		// Regression (sweeper scope path 2 — config/put.ts:39): route PUT gọi
		// evaluateAllProjectsForConfigChange() UNSCOPED. Process test khác
		// (bun test chạy cùng process, hook async xen kẽ) hoặc worktree khác
		// (cùng DATABASE_URL) có PROJECTS_DIR trỏ dir không chứa project thật →
		// mọi cache key null → status project thật bị đè done→blocked. Sweeper
		// chỉ được chạm project mà project dir tồn tại dưới PROJECTS_DIR hiện tại.
		const { projects, stageStates } = await import('../../../db/schema')
		const { STAGE_IDS } = await import('@api/pipeline/graph')
		const [victim] = await db
			.insert(projects)
			.values({ name: `config-put-victim-${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
			.returning()
		for (const stage of STAGE_IDS) {
			await db
				.insert(stageStates)
				.values({ projectId: victim.id, stageId: stage, status: 'done', cacheKey: 'victim-key' })
		}
		const priorEnv = process.env.PROJECTS_DIR
		process.env.PROJECTS_DIR = '/tmp/hypercut-config-put-foreign-' + crypto.randomUUID().slice(0, 8)
		try {
			const res = await put({ demux: { maxDuration: 600 } })
			expect(res.status).toBe(200)
			const victimStates = await db.select().from(stageStates).where(eq(stageStates.projectId, victim.id))
			expect(victimStates.length).toBe(STAGE_IDS.length)
			for (const s of victimStates) {
				expect(s.status).toBe('done')
				expect(s.cacheKey).toBe('victim-key')
			}
		} finally {
			if (priorEnv === undefined) delete process.env.PROJECTS_DIR
			else process.env.PROJECTS_DIR = priorEnv
			await db.delete(stageStates).where(eq(stageStates.projectId, victim.id))
			await db.delete(projects).where(eq(projects.id, victim.id))
		}
	})
})
