import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { appConfig, projects } from '../../../db/schema'
import { api } from '@api/index'
import { inputPath } from '@api/shared/project-storage'
import { saveGlobalConfig } from '@api/config/global-config'

// Seam đã duyệt (ticket 02): HTTP seam — api.handle(new Request(...)), không cần
// server listen. PROJECTS_DIR trỏ sang temp dir (getProjectsDir đọc env lúc gọi
// hàm); DB thật là dev Postgres dùng chung — row test đặt tên unique theo prefix
// run và cleanup delete-by-id, KHÔNG TRUNCATE/DROP.
let tempDir: string
// Prefix unique mỗi lần chạy — name của row test đều mang nó, để afterEach quét
// sạch row test ngay cả khi test fail trước khi kịp push id vào projectRowIds.
let runPrefix: string
const projectRowIds: string[] = []
// app_config singleton (DB dev dùng chung — row thật có API keys) — save & restore
let priorConfigRow: { id: number; data: Record<string, unknown>; updatedAt: Date } | null = null

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-p-${crypto.randomUUID().slice(0, 8)}-`
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	priorConfigRow = row ?? null
	if (row) await db.delete(appConfig).where(eq(appConfig.id, 1))
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	// Chỉ xoá row test tự tạo: theo id, cộng safety-net theo prefix name unique của run
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	await rm(tempDir, { recursive: true, force: true })
	await db.delete(appConfig).where(eq(appConfig.id, 1))
	if (priorConfigRow) {
		await db
			.insert(appConfig)
			.values({ id: priorConfigRow.id, data: priorConfigRow.data, updatedAt: priorConfigRow.updatedAt })
		priorConfigRow = null
	}
})

// Bun không tự set Content-Length khi tạo Request từ string body, còn XHR thật
// luôn gửi — nên helper cho phép truyền header tuỳ ý.
function create(body: BodyInit, headers: Record<string, string>): Promise<Response> {
	return api.handle(new Request('http://localhost/api/projects', { method: 'POST', body, headers }))
}

describe('POST /api/projects', () => {
	test('happy path: 201 + row ready + file input.mp4 đúng bytes + .part đã rename', async () => {
		const originalName = `${runPrefix}video-demo.mp4`
		const res = await create('hello world', {
			'x-file-name': encodeURIComponent(originalName),
			'content-type': 'video/mp4',
			'content-length': '11'
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; name: string; status: string; createdAt: string }
		projectRowIds.push(row.id)
		// name derive từ tên video bỏ extension; status đã ready sau update
		expect(row.name).toBe(`${runPrefix}video-demo`)
		expect(row.status).toBe('ready')
		expect(row.createdAt).toBeDefined()

		// Bytes nằm đúng layout PROJECTS_DIR/<id>/input.<ext>, .part đã rename mất
		const bytes = await readFile(inputPath(row.id, '.mp4'))
		expect(bytes.toString()).toBe('hello world')
		expect(await readdir(path.join(tempDir, row.id))).toEqual(['input.mp4'])

		// Row trong DB đã ready
		const [dbRow] = await db.select().from(projects).where(eq(projects.id, row.id))
		expect(dbRow.status).toBe('ready')
		expect(dbRow.name).toBe(`${runPrefix}video-demo`)
	})

	test('X-File-Name extension lạ (webm) + video/webm → file input.webm', async () => {
		const originalName = `${runPrefix}clip.webm`
		const res = await create('webm-bytes', {
			'x-file-name': encodeURIComponent(originalName),
			'content-type': 'video/webm',
			'content-length': '10'
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; name: string }
		projectRowIds.push(row.id)
		expect(row.name).toBe(`${runPrefix}clip`)
		const bytes = await readFile(inputPath(row.id, '.webm'))
		expect(bytes.toString()).toBe('webm-bytes')
		expect(await readdir(path.join(tempDir, row.id))).toEqual(['input.webm'])
	})

	test('X-Project-Name URI-encoded (tên có dấu) → decode đúng chuỗi gốc + trim, không derive', async () => {
		// Header là ByteString — client gửi encodeURIComponent (api-client); server
		// decode ngược để name là đúng chuỗi user gõ (review fix-all: trước đây
		// gửi thô, WebIDL biến ký tự ≥ 256 thành '?' hỏng tên trên wire thật)
		const res = await create('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}raw-name.mp4`),
			'x-project-name': encodeURIComponent(`  ${runPrefix}Tên riêng  `),
			'content-type': 'video/mp4',
			'content-length': '5'
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; name: string }
		projectRowIds.push(row.id)
		expect(row.name).toBe(`${runPrefix}Tên riêng`)
	})

	test('X-Project-Name encode hỏng (URIError lúc decode) → 400, không ghi disk không tạo row', async () => {
		const res = await create('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}bad-project-name.mp4`),
			// '%' trần không hợp lệ percent-encoding — decodeURIComponent ném URIError
			'x-project-name': `%${runPrefix}broken`,
			'content-type': 'video/mp4',
			'content-length': '5'
		})

		expect(res.status).toBe(400)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('thiếu X-File-Name → 400, không ghi disk không tạo row', async () => {
		const res = await create('hello', {
			'content-type': 'video/mp4',
			'content-length': '5'
		})

		expect(res.status).toBe(400)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('Content-Type text/plain → 415', async () => {
		const res = await create('hello', {
			'x-file-name': encodeURIComponent(`${runPrefix}not-video.mp4`),
			'content-type': 'text/plain',
			'content-length': '5'
		})

		expect(res.status).toBe(415)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('thiếu Content-Type → 415', async () => {
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('hello'))
				c.close()
			}
		})
		const res = await create(body, {
			'x-file-name': encodeURIComponent(`${runPrefix}no-mime.mp4`),
			'content-length': '5'
		})

		expect(res.status).toBe(415)
		expect(await readdir(tempDir)).toEqual([])
	})

	test('thiếu Content-Length → 411', async () => {
		// Body ReadableStream unknown-length → không có Content-Length (như proxy strip header)
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('hello'))
				c.close()
			}
		})
		const res = await create(body, {
			'x-file-name': encodeURIComponent(`${runPrefix}no-length.mp4`),
			'content-type': 'video/mp4'
		})

		expect(res.status).toBe(411)
		expect(await readdir(tempDir)).toEqual([])
	})

	test("Content-Length: '' (chuỗi rỗng) → 411 + không dir + không row", async () => {
		// Number('') === 0 — trước đây header rỗng lọt validate rồi stream 0 byte
		// thành công; review fix-all: whitespace-only cũng phải bị chặn như thiếu
		const name = `${runPrefix}empty-length.mp4`
		const res = await create('hello', {
			'x-file-name': encodeURIComponent(name),
			'content-type': 'video/mp4',
			'content-length': ''
		})

		expect(res.status).toBe(411)
		expect(await readdir(tempDir)).toEqual([])
		const [row] = await db.select().from(projects).where(eq(projects.name, name))
		expect(row).toBeUndefined()
	})

	test('Content-Length vượt MAX_FILE_SIZE → 413 + không dir + không row', async () => {
		// Header khai báo 5 GiB (> cap 4 GiB) nhưng body nhỏ — pre-check chặn trước khi stream
		const name = `${runPrefix}huge.mp4`
		const res = await create('tiny', {
			'x-file-name': encodeURIComponent(name),
			'content-type': 'video/mp4',
			'content-length': String(5 * 1024 * 1024 * 1024)
		})

		expect(res.status).toBe(413)
		expect(await readdir(tempDir)).toEqual([])
		const [row] = await db.select().from(projects).where(eq(projects.name, name))
		expect(row).toBeUndefined()
	})

	test('stream đứt giữa chừng → 500 + cleanup: không còn row + không còn dir', async () => {
		// Body stream tự error sau chunk đầu — mô phỏng client ngắt kết nối
		const name = `${runPrefix}aborted.mp4`
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('partial'))
				queueMicrotask(() => c.error(new Error('client aborted')))
			}
		})
		const res = await create(body, {
			'x-file-name': encodeURIComponent(name),
			'content-type': 'video/mp4',
			'content-length': '100'
		})

		expect(res.status).toBe(500)
		// Cleanup đã xoá project dir (cả .part trong đó) + row — không để rác
		expect(await readdir(tempDir)).toEqual([])
		const [row] = await db.select().from(projects).where(eq(projects.name, name))
		expect(row).toBeUndefined()
	})
})

// ── Ticket 05: global config là default template — lúc tạo project, config
// được materialize ĐẦY ĐỦ từ global defaults tại thời điểm tạo lên row
// (projects.config). Pipeline resolve config CHỈ từ project row từ đó về sau.

async function createVideo(name: string): Promise<{ id: string }> {
	const res = await create('materialize-bytes', {
		'x-file-name': encodeURIComponent(name),
		'content-type': 'video/mp4',
		'content-length': '18'
	})
	expect(res.status).toBe(201)
	const row = (await res.json()) as { id: string }
	projectRowIds.push(row.id)
	return row
}

async function configOf(pid: string): Promise<Record<string, unknown>> {
	const [row] = await db.select().from(projects).where(eq(projects.id, pid))
	return (row?.config ?? null) as Record<string, unknown>
}

describe('POST /api/projects — config materialize từ global lúc tạo (ticket 05)', () => {
	test('app_config rỗng → materialize FULL config từ CODE defaults (không field nào bỏ trống)', async () => {
		const { id } = await createVideo(`${runPrefix}materialize-defaults.mp4`)
		const config = await configOf(id)
		// Literal độc lập — worked example từ DEFAULT_GLOBAL_CONFIG (spec §4):
		// mọi field của template đều có mặt trên row ngay từ lúc tạo.
		expect(config).toEqual({
			sourceLanguage: 'zh',
			targetLanguage: 'vi',
			providerName: null,
			voice: 'hub:doanhdoanh-vietnamese-vi-nmh19xx',
			stylePrompt: null,
			outputs: { subtitles: true, dub: true },
			volumeVocal: 1.0,
			backgroundVolume: 0.25,
			demux: { maxDuration: 14400 },
			separate: { model: 'htdemucs', device: 'auto' },
			transcribe: { model: 'qwen-audio-3.1-asr-flash-filetrans', pollIntervalMs: 3000, timeoutMs: 7200000 },
			extractTerms: { tokenBudget: 8000, charsPerToken: 3.5 },
			subtitles: {
				constraints: {
					vi: {
						maxCharsPerLine: 42,
						cps: 17,
						minCueDuration: 0.625,
						maxCueDuration: 7,
						extensionMin: 0.5,
						extensionMax: 2
					}
				},
				style: {
					fontName: '',
					fontSize: 24,
					outline: 1,
					blur: 1,
					marginV: 30,
					primaryColour: '&H00FFFFFF',
					outlineColour: '&H00000000'
				}
			},
			dubPlan: { minUnitDur: 1.0, maxMergeGap: 0.8, cpsTTS: { vi: 13 } },
			dubFit: { absorbRatio: 0.6, gapFloor: 1.2, speedTolerance: 0.2, maxSpeed: 1.4 }
		})
	})

	test('global có data → materialize snapshot từ global LÚC TẠO; apiKey KHÔNG bao giờ lên project', async () => {
		await saveGlobalConfig({
			demux: { maxDuration: 600 },
			separate: { model: 'custom-sep-model' },
			transcribe: { model: 'asr-model-x', apiKey: 'sk-secret-do-not-materialize', pollIntervalMs: 1500, timeoutMs: 900000 },
			llmProviders: {
				entries: [{ name: 'prov-a', baseUrl: 'https://x/v1', apiKey: 'k-provider', model: 'm', concurrency: 2 }],
				defaultName: 'prov-a'
			},
			extractTerms: { tokenBudget: 5000 },
			subtitles: { style: { fontSize: 30 }, constraints: { vi: { cps: 19 } } },
			dubPlan: { cpsTTS: { vi: 15 } },
			dubFit: { maxSpeed: 1.9 },
			tts: { defaultVoice: 'hub:custom-voice' },
			mux: { volumeVocal: 0.7, backgroundVolume: 0.33 }
		})

		const { id } = await createVideo(`${runPrefix}materialize-snapshot.mp4`)
		const config = await configOf(id)
		// Scalar fields + sections từ global lúc tạo (đỉnh deep-merge với defaults)
		expect(config.sourceLanguage).toBe('zh')
		expect(config.targetLanguage).toBe('vi')
		expect(config.providerName).toBe('prov-a') // defaultName chốt lúc tạo
		expect(config.voice).toBe('hub:custom-voice')
		expect(config.stylePrompt).toBeNull()
		expect(config.outputs).toEqual({ subtitles: true, dub: true })
		expect(config.volumeVocal).toBe(0.7)
		expect(config.backgroundVolume).toBe(0.33)
		expect(config.demux).toEqual({ maxDuration: 600 })
		expect(config.separate).toEqual({ model: 'custom-sep-model', device: 'auto' })
		expect(config.extractTerms).toEqual({ tokenBudget: 5000, charsPerToken: 3.5 })
		expect(config.dubPlan).toEqual({ minUnitDur: 1.0, maxMergeGap: 0.8, cpsTTS: { vi: 15 } })
		expect(config.dubFit).toEqual({ absorbRatio: 0.6, gapFloor: 1.2, speedTolerance: 0.2, maxSpeed: 1.9 })
		expect((config.subtitles as { style: { fontSize: number } }).style.fontSize).toBe(30)
		expect((config.subtitles as { constraints: { vi: { cps: number } } }).constraints.vi.cps).toBe(19)

		// transcribe materialize KHÔNG apiKey — credential toàn cục, chỉ đọc lúc chạy
		expect(config.transcribe).toEqual({ model: 'asr-model-x', pollIntervalMs: 1500, timeoutMs: 900000 })
		const raw = JSON.stringify(config)
		expect(raw).not.toContain('sk-secret-do-not-materialize')
		expect(raw).not.toContain('k-provider')
	})
})
