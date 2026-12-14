import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig, projects, stageStates } from '../../../db/schema'
import { api } from '@api/index'
import { stageOutputs, STAGE_IDS, type StageId } from '@api/pipeline/graph'
import { activeRunExists, buildSnapshot, resetEngineForTests } from '@api/pipeline/engine'
import { clearProjectBusForTests } from '@api/pipeline/events'

// DB dev dùng chung: restore app_config singleton + xoá đúng row project test
let priorConfigRow: { id: number; data: Record<string, unknown>; updatedAt: Date } | null = null
let runPrefix: string
const projectRowIds: string[] = []
// PATCH outputs toggle đụng engine thật — PROJECTS_DIR trỏ temp dir riêng
let tempDir: string

beforeEach(async () => {
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	priorConfigRow = row ?? null
	if (row) await db.delete(appConfig).where(eq(appConfig.id, 1))
	runPrefix = `hypercut-pcfg-${crypto.randomUUID().slice(0, 8)}-`
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-pcfg-'))
	process.env.PROJECTS_DIR = tempDir
})

afterEach(async () => {
	resetEngineForTests()
	clearProjectBusForTests()
	delete process.env.PROJECTS_DIR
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
	await rm(tempDir, { recursive: true, force: true })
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
			data: { llmProviders: { entries: [{ name: 'p1', baseUrl: 'https://x/v1', apiKey: 'k', models: ['m'], concurrency: 1 }] } }
		})
		const res = await patch(pid, { providerName: 'p1' })
		expect(res.status).toBe(200)
		const resolved = (await res.json()) as { providerName: string | null }
		expect(resolved.providerName).toBe('p1')

		// explicit null (đặt lại "theo default global") vẫn hợp lệ dù default chưa set
		const resNull = await patch(pid, { providerName: null })
		expect(resNull.status).toBe(200)
	})

	test('modelName lạ so với models của entry → 400; ∈ models → 200', async () => {
		const pid = await createProject()
		await db.insert(appConfig).values({
			id: 1,
			data: {
				llmProviders: {
					entries: [{ name: 'p1', baseUrl: 'https://x/v1', apiKey: 'k', models: ['m-a', 'm-b'], concurrency: 1 }],
					defaultName: 'p1'
				}
			}
		})
		// modelName không thuộc entry (kể cả khi providerName null — check theo
		// providerName hiện tại của project / defaultName global) → 400
		expect((await patch(pid, { modelName: 'nope-model' })).status).toBe(400)
		// patch cùng lúc providerName + modelName — check theo entry patch trỏ tới
		const resModel = await patch(pid, { providerName: 'p1', modelName: 'm-a' })
		expect(resModel.status).toBe(200)
		const resolved = (await resModel.json()) as { providerName: string | null; modelName: string | null }
		expect(resolved.modelName).toBe('m-a')
		// explicit null → resolve defaultModel/models[0] lúc stage chạy
		expect((await patch(pid, { modelName: null })).status).toBe(200)
	})

	test('asrProviderName lạ (không có trong asrProviders.entries) → 400; tồn tại → 200', async () => {
		const pid = await createProject()
		expect((await patch(pid, { asrProviderName: 'nope' })).status).toBe(400)
		await db.insert(appConfig).values({
			id: 1,
			data: {
				asrProviders: {
					entries: [{ name: 'asr-cn', kind: 'dashscope', apiKey: 'k', model: 'm2', gateway: 'https://dashscope.aliyuncs.com' }]
				}
			}
		})
		const res = await patch(pid, { asrProviderName: 'asr-cn' })
		expect(res.status).toBe(200)
		const resolved = (await res.json()) as { asrProviderName: string | null }
		expect(resolved.asrProviderName).toBe('asr-cn')
	})

	test('sai kiểu giá trị → 400', async () => {
		const pid = await createProject()
		expect((await patch(pid, { targetLanguage: 42 })).status).toBe(400)
		expect((await patch(pid, { outputs: { dub: 'yes' } })).status).toBe(400)
		expect((await patch(pid, { volumeVocal: -1 })).status).toBe(400)
		// backgroundVolume cap ≤ 1 (dub-quality 09): > 1 qua duck expression là
		// boost TRONG vùng nói — ngược semantics
		expect((await patch(pid, { backgroundVolume: 1.5 })).status).toBe(400)
	})

	test('project không tồn tại → 404', async () => {
		const res = await patch('22222222-2222-4222-8222-222222222222', { targetLanguage: 'en' })
		expect(res.status).toBe(404)
	})
})

// ── Ticket 05 (story 19/21): PATCH outputs toggles → CHỈ recompute skipped;
// bật lại outputs mà artifacts còn trên disk → done trở lại (integrity —
// evaluate v2 outputs-presence); KHÔNG reset status khác; KHÔNG auto re-run
// (idle → không mở run, re-run tay là con đường duy nhất). HTTP seam — route
// gọi engine thật, executor registry không đụng (không có gì được dispatch). ──

async function projectAllDone(): Promise<string> {
	const pid = await createProject()
	await mkdir(path.join(tempDir, pid), { recursive: true })
	for (const stage of STAGE_IDS) {
		for (const rel of stageOutputs(stage)) {
			const abs = path.join(tempDir, pid, rel)
			await mkdir(path.dirname(abs), { recursive: true })
			await writeFile(abs, `done-${stage}`)
		}
		await db
			.insert(stageStates)
			.values({ projectId: pid, stageId: stage, status: 'done', phase: null })
	}
	await db.update(projects).set({ termbaseGate: 'approved', subsGate: 'approved' }).where(eq(projects.id, pid))
	return pid
}

async function statusesOf(pid: string): Promise<Record<string, string>> {
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
	const map: Record<string, string> = {}
	for (const r of rows) map[r.stageId] = r.status
	return map
}

const DUB_CHAIN: StageId[] = ['dub_plan', 'dub_tts', 'dub_fit', 'mux_dub']

describe('PATCH outputs toggles — chỉ recompute skipped (ticket 05)', () => {
	test('dub OFF → dub chain skipped; nhánh khác giữ done; KHÔNG mở run; artifact không bị xoá', async () => {
		const pid = await projectAllDone()

		const res = await patch(pid, { outputs: { dub: false } })
		expect(res.status).toBe(200)

		const states = await statusesOf(pid)
		for (const stage of DUB_CHAIN) expect(states[stage], stage).toBe('skipped')
		expect(states.mux_sub).toBe('done') // nhánh sub không đụng
		expect(states.demux).toBe('done') // trunk giữ nguyên — KHÔNG reset status khác
		expect(states.transcribe).toBe('done')

		expect(activeRunExists(pid)).toBe(false) // không auto re-run
		const snap = await buildSnapshot(pid)
		expect(snap?.active).toBe(false)
		// artifacts không đụng — tắt checkbox không phá thành quả cũ (story 19)
		expect(await Bun.file(path.join(tempDir, pid, 'dub.mp4')).exists()).toBe(true)
	})

	test('dub bật lại → done TRỞ LẠI (artifacts còn trên disk — integrity, không attempt mới)', async () => {
		const pid = await projectAllDone()
		await patch(pid, { outputs: { dub: false } })
		expect((await statusesOf(pid)).mux_dub).toBe('skipped')

		const dubMp4 = path.join(tempDir, pid, 'dub.mp4')
		const before = await Bun.file(dubMp4).text()

		const res = await patch(pid, { outputs: { dub: true } })
		expect(res.status).toBe(200)
		const states = await statusesOf(pid)
		for (const stage of DUB_CHAIN) expect(states[stage], stage).toBe('done')
		expect(await Bun.file(dubMp4).text()).toBe(before) // cùng artifact — không chạy lại
		expect(activeRunExists(pid)).toBe(false)
	})

	test('subtitles OFF → mux_sub skipped; mux_dub (dub ON) giữ done — integrity theo outputs', async () => {
		const pid = await projectAllDone()
		const res = await patch(pid, { outputs: { subtitles: false } })
		expect(res.status).toBe(200)
		const states = await statusesOf(pid)
		expect(states.mux_sub).toBe('skipped')
		expect(states.mux_dub).toBe('done') // dub bật + dub.mp4 còn trên disk
		expect(states.dub_plan).toBe('done')
	})

	test('idle có stage dispatchable (pending) → PATCH KHÔNG mở run, stage chờ re-run tay (story 21)', async () => {
		const pid = await projectAllDone()
		// mux_dub xoá artifact + về pending — đủ điều kiện dispatch nếu có run
		await rm(path.join(tempDir, pid, 'dub.mp4'), { force: true })
		await db
			.update(stageStates)
			.set({ status: 'pending', phase: null })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'mux_dub')))

		const res = await patch(pid, { outputs: { dub: true } })
		expect(res.status).toBe(200)
		expect(activeRunExists(pid)).toBe(false) // không resume — KHÔNG tự chạy
		expect((await statusesOf(pid)).mux_dub).toBe('pending') // chờ re-run/re-run kế
	})

	test('patch GIỐNG HỆT giá trị hiện có → KHÔNG evaluate (không recompute integrity), không mở run (story 21)', async () => {
		const pid = await projectAllDone()
		await patch(pid, { targetLanguage: 'vi' }) // ghi giá trị trước (evaluate vô hại — artifacts còn nguyên)

		// demux mất artifact nhưng row vẫn 'done' — evaluate BẤT KỲ sẽ demote về
		// pending (integrity); status giữ 'done' sau PATCH chứng minh không evaluate
		await rm(path.join(tempDir, pid, stageOutputs('demux')[0]), { force: true })

		const res = await patch(pid, { targetLanguage: 'vi' })
		expect(res.status).toBe(200)
		expect((await res.json()).targetLanguage).toBe('vi') // resolved vẫn trả đầy đủ
		expect((await statusesOf(pid)).demux).toBe('done') // KHÔNG evaluate
		expect(activeRunExists(pid)).toBe(false)

		// {} rỗng cũng không đổi merged → no-op
		expect((await patch(pid, {})).status).toBe(200)
		expect((await statusesOf(pid)).demux).toBe('done')

		// control: ĐỔI giá trị thật → evaluate chạy → demux rơi về pending
		const res2 = await patch(pid, { targetLanguage: 'en' })
		expect(res2.status).toBe(200)
		expect((await statusesOf(pid)).demux).toBe('pending')
		expect(activeRunExists(pid)).toBe(false) // idle → không tự mở run (story 21)
	})
})
