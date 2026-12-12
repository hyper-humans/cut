import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { api } from '@api/index'
import { inputPath } from '@api/shared/project-storage'
import { STAGE_IDS, stageOutputs, type StageId } from '@api/pipeline/graph'
import {
	activeRunExists,
	resetEngineForTests,
	waitForIdle,
	type StageExecutor
} from '@api/pipeline/engine'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { clearProjectBusForTests } from '@api/pipeline/events'
import { stageError } from '@api/pipeline/spawn'

// Seam đã duyệt (ticket 02): HTTP seam — api.handle(new Request(...)), không cần
// server listen. PROJECTS_DIR trỏ sang temp dir (getProjectsDir đọc env lúc gọi
// hàm); DB thật là dev Postgres dùng chung — row test đặt tên unique theo prefix
// run và cleanup delete-by-id, KHÔNG TRUNCATE/DROP.
let tempDir: string
// Prefix unique mỗi lần chạy — name của row test đều mang nó, để afterEach quét
// sạch row test ngay cả khi test fail trước khi kịp push id vào projectRowIds.
let runPrefix: string
const projectRowIds: string[] = []
const executorOriginals = new Map<StageId, StageExecutor>()
let releaseStages: () => void = () => {}

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-projects-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-p-${crypto.randomUUID().slice(0, 8)}-`
	// Executor seam (tests-map — registry mutable có chủ ý): auto-start (ticket
	// 04) mở run + dispatch ngay LÚC create — mặc định treo CẢ 11 executor trên
	// gate promise: project dir giữ nguyên trạng thái upload (không executor thật
	// chạy ffmpeg trên input rác, không error file đè shape dir mà các test
	// upload assert). Test flow auto-start ở dưới swap sang fixture chạy thật.
	const gate = new Promise<void>((r) => (releaseStages = r))
	for (const stage of STAGE_IDS) {
		if (!executorOriginals.has(stage)) executorOriginals.set(stage, STAGE_EXECUTORS[stage])
		STAGE_EXECUTORS[stage] = {
			run: async () => {
				await gate
			}
		}
	}
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	// Chỉ xoá row test tự tạo: theo id, cộng safety-net theo prefix name unique của run
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	// Release SAU khi row đã xoá — executor treo hồi tiếp → finalizeStage thấy
	// project mất → bail (không ghi gì vào tempDir trước khi rm). Engine map
	// reset — không run/cascade nào sót sang test kế.
	releaseStages()
	for (const [stage, executor] of executorOriginals) STAGE_EXECUTORS[stage] = executor
	executorOriginals.clear()
	resetEngineForTests()
	clearProjectBusForTests()
	await rm(tempDir, { recursive: true, force: true })
})

// Fixture executors kiểu e2e-smoke (tests-map): ghi ĐỦ stageOutputs (finalize
// verify integrity presence — v2 không còn cache key), đếm calls; `failOn`
// throw StagePhaseError — giả lập stage thiếu điều kiện (Q3: thiếu API key →
// failed + error log rõ ràng, KHÔNG chặn auto-start của các stage trước nó).
function installRunExecutors(calls: Record<string, number>, failOn?: StageId): void {
	for (const stage of STAGE_IDS) {
		if (!executorOriginals.has(stage)) executorOriginals.set(stage, STAGE_EXECUTORS[stage])
		STAGE_EXECUTORS[stage] = {
			run: async (ctx) => {
				calls[stage] = (calls[stage] ?? 0) + 1
				if (stage === failOn) throw stageError('missing-key', `thiếu API key cho ${stage}`)
				for (const rel of stageOutputs(stage)) {
					const abs = path.join(ctx.projectDir, rel)
					await mkdir(path.dirname(abs), { recursive: true })
					await writeFile(abs, `${stage} fixture`)
				}
			}
		}
	}
}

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

// ── Auto-start khi create (pipeline-run-controls 04) ────────────────────────
// Tạo project xong (upload xong, row ready) → pipeline mở run + dispatch demux
// NGAY TRONG cùng request, trước khi trả 201 — không cần bấm Start. Nút Start
// vẫn giữ cho ngữ cảnh resume (sau stop/fail/gate-halt — gate test ở dưới mô
// phỏng đúng ngữ cảnh này).
describe('Auto-start khi create (pipeline-run-controls 04)', () => {
	test('create 201 → run mở + demux dispatched, KHÔNG gọi start API — cascade tới gate termbase', async () => {
		const calls: Record<string, number> = {}
		installRunExecutors(calls)
		const res = await create('auto-start-bytes', {
			'x-file-name': encodeURIComponent(`${runPrefix}auto-start.mp4`),
			'content-type': 'video/mp4',
			'content-length': String('auto-start-bytes'.length)
		})

		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string; status: string }
		projectRowIds.push(row.id)
		expect(row.status).toBe('ready')

		// Dispatch đã xảy ra TRƯỚC khi response trả về: run active ngay tại lần
		// GET /pipeline đầu tiên — trong toàn bộ test này không hề gọi
		// POST /pipeline/start (engine surface — flows theo tests-map)
		const snap = (await (
			await api.handle(new Request(`http://localhost/api/projects/${row.id}/pipeline`))
		).json()) as { active: boolean; startedAt: string | null }
		expect(snap.active).toBe(true)
		expect(typeof snap.startedAt).toBe('string')

		// Cascade tự chạy tới gate termbase — ngữ cảnh resume của nút Start
		await waitForIdle(row.id)
		const detail = (await (
			await api.handle(new Request(`http://localhost/api/projects/${row.id}/pipeline`))
		).json()) as {
			active: boolean
			gates: { termbase: string | null; subs: string | null }
			stages: Array<{ stageId: string; status: string }>
		}
		expect(detail.active).toBe(false)
		expect(detail.gates.termbase).toBe('awaiting-review')
		for (const stage of ['demux', 'separate', 'transcribe', 'extract_terms']) {
			expect(calls[stage], stage).toBe(1)
			expect(detail.stages.find((s) => s.stageId === stage)!.status).toBe('done')
		}
		expect(calls.translate ?? 0).toBe(0) // gate chặn — chờ duyệt, không attempt
	})

	test('Q3: stage thiếu key → auto-start vẫn chạy, transcribe failed + error log rõ ràng', async () => {
		const calls: Record<string, number> = {}
		installRunExecutors(calls, 'transcribe')
		const res = await create('missing-key-bytes', {
			'x-file-name': encodeURIComponent(`${runPrefix}missing-key.mp4`),
			'content-type': 'video/mp4',
			'content-length': String('missing-key-bytes'.length)
		})

		// Stage fail KHÔNG làm fail create (auto-start không chặn khi thiếu key)
		expect(res.status).toBe(201)
		const row = (await res.json()) as { id: string }
		projectRowIds.push(row.id)
		await waitForIdle(row.id)

		// demux/separate không cần key — vẫn chạy; transcribe fail rõ ràng
		expect(calls.demux).toBe(1)
		expect(calls.separate).toBe(1)
		expect(calls.transcribe).toBe(1)
		expect(calls.extract_terms ?? 0).toBe(0) // dep failed → không dispatch

		const errRes = await api.handle(
			new Request(`http://localhost/api/projects/${row.id}/stages/transcribe/error`)
		)
		expect(errRes.status).toBe(200)
		const { stageError: logged } = (await errRes.json()) as {
			stageError: { phase: string; message: string } | null
		}
		expect(logged?.phase).toBe('missing-key')
		expect(logged?.message).toContain('API key')
	})

	test('upload đứt giữa chừng → 500 + KHÔNG để lại run active', async () => {
		const name = `${runPrefix}aborted-no-run.mp4`
		let release: () => void = () => {}
		const gate = new Promise<void>((r) => (release = r))
		// Stream đợi gate ở pull — handler park giữa chừng, cho test poll DB bắt
		// id của row uploading TRƯỚC khi stream error (id không có trong response
		// lỗi — cleanup xoá row)
		const body = new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode('partial'))
			},
			async pull(c) {
				await gate
				c.error(new Error('client aborted'))
			}
		})
		const resPromise = create(body, {
			'x-file-name': encodeURIComponent(name),
			'content-type': 'video/mp4',
			'content-length': '100'
		})
		let capturedId: string | null = null
		// name trên DB là bản derive (không extension) — poll đúng cột name
		const rowName = name.replace(/\.mp4$/, '')
		for (let i = 0; i < 500; i++) {
			const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.name, rowName))
			if (row) {
				capturedId = row.id
				break
			}
			await Bun.sleep(2)
		}
		expect(capturedId).not.toBeNull()
		release()

		const res = await resPromise
		expect(res.status).toBe(500)
		expect(await readdir(tempDir)).toEqual([]) // dir sạch — không rác
		const [gone] = await db.select().from(projects).where(eq(projects.name, name))
		expect(gone).toBeUndefined()

		// Không run nào còn active cho project đã chết (engine surface —
		// activeRunExists là nguồn của summary badge)
		expect(activeRunExists(capturedId!)).toBe(false)
		await waitForIdle(capturedId!) // hygiene — resolves ngay khi không còn gì
	})
})
