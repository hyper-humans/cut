import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig, projects } from '../../../db/schema'
import { api } from '@api/index'

// DB dev dùng chung: restore app_config singleton + xoá đúng row project test
let priorConfigRow: { id: number; data: Record<string, unknown>; updatedAt: Date } | null = null
let runPrefix: string
const projectRowIds: string[] = []

beforeEach(async () => {
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	priorConfigRow = row ?? null
	if (row) await db.delete(appConfig).where(eq(appConfig.id, 1))
	runPrefix = `hypercut-pcfg-${crypto.randomUUID().slice(0, 8)}-`
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	await db.delete(appConfig).where(eq(appConfig.id, 1))
	if (priorConfigRow) {
		await db
			.insert(appConfig)
			.values({ id: priorConfigRow.id, data: priorConfigRow.data, updatedAt: priorConfigRow.updatedAt })
		priorConfigRow = null
	}
})

async function createProject(config?: Record<string, unknown>): Promise<string> {
	const [row] = await db
		.insert(projects)
		.values({ name: `${runPrefix}p-${projectRowIds.length}`, config: config as never })
		.returning()
	projectRowIds.push(row.id)
	return row.id
}

const url = (id: string) => `http://localhost/api/projects/${id}/config`

function patch(id: string, body: unknown): Promise<Response> {
	return api.handle(new Request(url(id), { method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))
}

describe('GET /api/projects/:id/config', () => {
	test('config null → 200 resolved toàn default global', async () => {
		const pid = await createProject()
		const res = await api.handle(new Request(url(pid)))
		expect(res.status).toBe(200)
		const cfg = (await res.json()) as {
			sourceLanguage: string
			targetLanguage: string
			outputs: { subtitles: boolean; dub: boolean }
			voice: string
		}
		expect(cfg.sourceLanguage).toBe('zh')
		expect(cfg.targetLanguage).toBe('vi')
		expect(cfg.outputs).toEqual({ subtitles: true, dub: true })
		expect(typeof cfg.voice).toBe('string')
	})

	test('config override từng field → resolved đúng', async () => {
		await db.insert(appConfig).values({ id: 1, data: { tts: { defaultVoice: 'hub:global-voice' } } })
		const pid = await createProject({ targetLanguage: 'en', voice: 'hub:custom', outputs: { dub: false } })
		const res = await api.handle(new Request(url(pid)))
		const cfg = (await res.json()) as { targetLanguage: string; voice: string; outputs: { dub: boolean } }
		expect(cfg.targetLanguage).toBe('en')
		expect(cfg.voice).toBe('hub:custom') // project đè global
		expect(cfg.outputs.dub).toBe(false)
	})

	test('project không tồn tại → 404', async () => {
		const res = await api.handle(new Request(url('11111111-1111-4111-8111-111111111111')))
		expect(res.status).toBe(404)
	})
})

describe('PATCH /api/projects/:id/config', () => {
	test('partial → merge vào config hiện có, trả resolved; raw lưu đúng DB', async () => {
		const pid = await createProject({ stylePrompt: 'formal', volumeVocal: 1.5 })
		const res = await patch(pid, { targetLanguage: 'en', stylePrompt: null })
		expect(res.status).toBe(200)
		const resolved = (await res.json()) as { targetLanguage: string; stylePrompt: string | null; volumeVocal: number }
		expect(resolved.targetLanguage).toBe('en')
		expect(resolved.stylePrompt).toBeNull() // explicit null xoá field
		expect(resolved.volumeVocal).toBe(1.5) // field không đụng giữ nguyên

		const [row] = await db.select().from(projects).where(eq(projects.id, pid))
		expect(row.config?.targetLanguage).toBe('en')
		expect(row.config?.volumeVocal).toBe(1.5)
	})

	test('key lạ → 400 (Elysia strip im lặng nên route tự check keys)', async () => {
		const pid = await createProject()
		expect((await patch(pid, { notAField: 1 })).status).toBe(400)
		expect((await patch(pid, { outputs: { subtitles: true, dub: true, extra: 1 } })).status).toBe(400)
	})

	test('patch outputs.subtitles → outputs.dub hiện có GIỮ NGUYÊN (deep-merge nhánh outputs)', async () => {
		const pid = await createProject({ outputs: { subtitles: true, dub: false } })
		const res = await patch(pid, { outputs: { subtitles: false } })
		expect(res.status).toBe(200)
		const resolved = (await res.json()) as { outputs: { subtitles: boolean; dub: boolean } }
		expect(resolved.outputs).toEqual({ subtitles: false, dub: false }) // dub không bị flip về default

		const [row] = await db.select().from(projects).where(eq(projects.id, pid))
		expect(row.config?.outputs).toEqual({ subtitles: false, dub: false }) // raw DB cũng merge sâu
	})

	test('providerName lạ (không có trong llmProviders.entries) → 400', async () => {
		const pid = await createProject()
		expect((await patch(pid, { providerName: 'nope' })).status).toBe(400)

		// entry tồn tại → chấp nhận
		await db.insert(appConfig).values({
			id: 1,
			data: { llmProviders: { entries: [{ name: 'p1', baseUrl: 'https://x/v1', apiKey: 'k', model: 'm', concurrency: 1 }] } }
		})
		const res = await patch(pid, { providerName: 'p1' })
		expect(res.status).toBe(200)
		const resolved = (await res.json()) as { providerName: string | null }
		expect(resolved.providerName).toBe('p1')

		// explicit null (đặt lại "theo default global") vẫn hợp lệ dù default chưa set
		const resNull = await patch(pid, { providerName: null })
		expect(resNull.status).toBe(200)
	})

	test('sai kiểu giá trị → 400', async () => {
		const pid = await createProject()
		expect((await patch(pid, { targetLanguage: 42 })).status).toBe(400)
		expect((await patch(pid, { outputs: { dub: 'yes' } })).status).toBe(400)
		expect((await patch(pid, { volumeVocal: -1 })).status).toBe(400)
	})

	test('project không tồn tại → 404', async () => {
		const res = await patch('22222222-2222-4222-8222-222222222222', { targetLanguage: 'en' })
		expect(res.status).toBe(404)
	})
})
