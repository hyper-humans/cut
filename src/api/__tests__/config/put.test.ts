import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig, projects, stageStates } from '../../../db/schema'
import { api } from '@api/index'
import { STAGE_IDS } from '@api/pipeline/graph'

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
		const res = await put({ demux: { maxDuration: 200 }, voices: { defaultVoice: 'hub:custom' } })
		expect(res.status).toBe(200)
		const merged = (await res.json()) as { demux: { maxDuration: number }; voices: { defaultVoice: string } }
		expect(merged.demux.maxDuration).toBe(200)
		expect(merged.voices.defaultVoice).toBe('hub:custom')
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
			llmProviders: { entries: [{ name: 'p1', baseUrl: 'https://x/v1', models: ['m'], concurrency: 2 }] } // thiếu apiKey
		})
		expect(res.status).toBe(400)
		// models rỗng cũng 400 (schema minItems 1)
		const res2 = await put({
			llmProviders: { entries: [{ name: 'p1', baseUrl: 'https://x/v1', apiKey: 'k', models: [], concurrency: 2 }] }
		})
		expect(res2.status).toBe(400)
	})

	test('defaultName lạ (không khớp entry nào sau merge) → 400, không lưu', async () => {
		expect((await put({ llmProviders: { defaultName: 'ghost' } })).status).toBe(400)
		// sau merge vẫn lạ (entries trống) → 400
		expect((await put({ llmProviders: { entries: [{ name: 'p1', baseUrl: 'https://x/v1', apiKey: 'k', models: ['m'], concurrency: 1 }] } })).status).toBe(200)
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

	// ── Ticket 05: global config chỉ là default template — PUT KHÔNG đụng bất
	// kỳ project nào đã tồn tại (config sweep toàn project chết hẳn); chỉ project
	// MỚI (materialize lúc tạo) nhận defaults mới. ──

	test('PUT config KHÔNG đụng project đã tồn tại — config lẫn stage status giữ nguyên', async () => {
		// Victim có dir dưới PROJECTS_DIR + status done nhưng outputs VẮNG trên
		// disk — nếu PUT còn evaluate project (sweep cũ) thì integrity flip
		// done → pending ngay. Ticket 05: PUT không được đụng project nào.
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-config-put-'))
		const priorEnv = process.env.PROJECTS_DIR
		process.env.PROJECTS_DIR = tempDir
		const [victim] = await db
			.insert(projects)
			.values({
				name: `config-put-victim-${crypto.randomUUID().slice(0, 8)}`,
				status: 'ready',
				// config materialized từ defaults CŨ lúc tạo — PUT global không được sửa
				config: { voice: 'hub:old-voice', demux: { maxDuration: 3600 } } as never
			})
			.returning()
		for (const stage of STAGE_IDS) {
			await db.insert(stageStates).values({ projectId: victim.id, stageId: stage, status: 'done' })
		}
		await mkdir(path.join(tempDir, victim.id), { recursive: true })
		try {
			const res = await put({ voices: { defaultVoice: 'hub:new-voice' }, demux: { maxDuration: 600 } })
			expect(res.status).toBe(200)

			// global thực sự đổi (PUT vẫn có tác dụng cho defaults MỚI)
			const res2 = await api.handle(new Request('http://localhost/api/config'))
			const global = (await res2.json()) as { voices: { defaultVoice: string }; demux: { maxDuration: number } }
			expect(global.voices.defaultVoice).toBe('hub:new-voice')
			expect(global.demux.maxDuration).toBe(600)

			// project đã tồn tại: config NGUYÊN VẸN — snapshot lúc tạo không bị đụng
			const [row] = await db.select().from(projects).where(eq(projects.id, victim.id))
			expect(row.config).toEqual({ voice: 'hub:old-voice', demux: { maxDuration: 3600 } })

			// status KHÔNG bị evaluate đè (outputs vắng trên disk — PUT không evaluate)
			const victimStates = await db.select().from(stageStates).where(eq(stageStates.projectId, victim.id))
			expect(victimStates.length).toBe(STAGE_IDS.length)
			for (const s of victimStates) {
				expect(s.status).toBe('done')
			}
		} finally {
			if (priorEnv === undefined) delete process.env.PROJECTS_DIR
			else process.env.PROJECTS_DIR = priorEnv
			await db.delete(stageStates).where(eq(stageStates.projectId, victim.id))
			await db.delete(projects).where(eq(projects.id, victim.id))
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('PUT config chỉ đụng project MỚI — project tạo sau PUT materialize defaults mới', async () => {
		const tempDir = await mkdtemp(path.join('/tmp', 'hypercut-config-put-new-'))
		const priorEnv = process.env.PROJECTS_DIR
		process.env.PROJECTS_DIR = tempDir
		let newId: string | null = null
		try {
			const res = await put({ voices: { defaultVoice: 'hub:new-defaults' }, mux: { volumeVocal: 0.66 } })
			expect(res.status).toBe(200)

			// Project MỚI qua POST /api/projects — materialize FULL defaults MỚI lúc tạo
			const createRes = await api.handle(
				new Request('http://localhost/api/projects', {
					method: 'POST',
					body: 'new-defaults',
					headers: {
						'x-file-name': encodeURIComponent('after-put.mp4'),
						'content-type': 'video/mp4',
						'content-length': '12'
					}
				})
			)
			expect(createRes.status).toBe(201)
			const created = (await createRes.json()) as { id: string }
			newId = created.id
			const [row] = await db.select().from(projects).where(eq(projects.id, created.id))
			expect(row.config?.voice).toBe('hub:new-defaults')
			expect(row.config?.volumeVocal).toBe(0.66)
			expect(row.config?.demux).toEqual({ maxDuration: 14400 }) // phần không đụng → default
		} finally {
			if (priorEnv === undefined) delete process.env.PROJECTS_DIR
			else process.env.PROJECTS_DIR = priorEnv
			if (newId) {
				await db.delete(projects).where(eq(projects.id, newId))
				await rm(path.join(tempDir, newId), { recursive: true, force: true })
			}
			await rm(tempDir, { recursive: true, force: true })
		}
	})
})
