// E2E smoke STUBBED (ticket 09 — mục 5): engine + toàn bộ route thật chạy trọn
// đồ thị 11 stage KHÔNG key — mọi executor thay bằng fake qua seam
// `STAGE_EXECUTORS` (ghi artifact + publish log/progress). Đủ để CI rẻ: upload
// → start → SSE → approve 2 gate qua API → PATCH cue → re-run build_subtitles
// (v2: reset EAGER fan-out + event reset + gate lại). Test e2e THẬT
// (ffmpeg/demucs/DashScope/LLM/Piper) nằm ngoài suite — chạy qua harness riêng,
// evidence trong ticket (map Notes).
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { eq, like } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { api } from '@api/index'
import { db } from '../../../db'
import { projects } from '../../../db/schema'
import { clearProjectBusForTests } from '@api/pipeline/events'
import { stageOutputs, STAGE_IDS, type StageId } from '@api/pipeline/graph'
import { resetEngineForTests, waitForIdle } from '@api/pipeline/engine'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { themeJsonContent } from '@api/__tests__/pipeline/theme-fixture.test-helper'
import type { StageExecutor } from '@api/pipeline/engine'

// ── Setup ──────────────────────────────────────────────────────────────────────

let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []
const executorOriginals = new Map<StageId, StageExecutor>()

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-e2estub-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-e2e-${crypto.randomUUID().slice(0, 8)}-`
	resetEngineForTests()
	clearProjectBusForTests()
})

afterEach(async () => {
	restoreExecutors()
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
	resetEngineForTests()
	clearProjectBusForTests()
})

// Fake executor: ghi output artifacts (subtitles.json đúng shape cho gates API)
// + publish 1 dòng log + stage có progress thì emit 1 lần (đúng taxonomy §7 —
// mux/dub_fit/dub_tts có progress, demux..translate không).
function installFakeExecutors(): Record<StageId, number> {
	const calls = {} as Record<StageId, number>
	const HAS_PROGRESS = new Set<StageId>(['mux_sub', 'dub_tts', 'dub_fit', 'mux_dub'])
	for (const stage of STAGE_IDS) {
		if (!executorOriginals.has(stage)) executorOriginals.set(stage, STAGE_EXECUTORS[stage])
		STAGE_EXECUTORS[stage] = {
			run: async (ctx) => {
				calls[stage] = (calls[stage] ?? 0) + 1
				const n = calls[stage]
				ctx.publishLog(`${stage}: fake run #${n}`)
				if (HAS_PROGRESS.has(stage)) ctx.publishProgress(Math.min(100, n * 50))
				for (const rel of stageOutputs(stage)) {
					const abs = path.join(ctx.projectDir, rel)
					await mkdir(path.dirname(abs), { recursive: true })
					if (stage === 'build_subtitles' && rel === 'subtitles.json') {
						await writeFile(
							abs,
							JSON.stringify({
								segments: [{ id: 'seg-001', textFinal: `textFinal lần ${n}` }],
								cues: [
									{
										id: 'cue-001',
										segmentId: 'seg-001',
										text: `phụ đề lần ${n}`,
										lines: [`phụ đề lần ${n}`],
										start: 0,
										end: 1,
										cps: 5,
										flags: []
									}
								]
							})
						)
						continue
					}
					// theme.json JSON hợp lệ — cache key translate (translate-quality 04)
					// + build_subtitles (translate-quality 05) fingerprintJson(theme.json)
					if (stage === 'extract_terms' && rel === 'theme.json') {
						await writeFile(abs, themeJsonContent(`Theme lần ${n}`))
						continue
					}
					await writeFile(abs, `${stage}#run-${n}`)
				}
			}
		}
	}
	return calls
}

function restoreExecutors(): void {
	for (const [stage, executor] of executorOriginals) STAGE_EXECUTORS[stage] = executor
	executorOriginals.clear()
}

// ── HTTP helpers qua api.handle (route thật, không server) ─────────────────────

async function uploadProject(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const res = await api.handle(
		new Request('http://localhost/api/projects', {
			method: 'POST',
			headers: {
				'content-type': 'video/mp4',
				'x-file-name': encodeURIComponent(`${name}.mp4`),
				'content-length': String(bytes.byteLength)
			},
			body: new Blob([bytes]) // Blob — BodyInit type-safe; parse:'none' stream raw
		})
	)
	expect(res.status, 'POST /api/projects').toBe(201)
	const body = (await res.json()) as { id: string; status: string }
	expect(body.status).toBe('ready')
	projectRowIds.push(body.id)
	return body.id
}

const startPipelineReq = (pid: string) =>
	api.handle(new Request(`http://localhost/api/projects/${pid}/pipeline/start`, { method: 'POST' }))

const getPipelineReq = (pid: string) => api.handle(new Request(`http://localhost/api/projects/${pid}/pipeline`))

interface Detail {
	active: boolean
	gates: { termbase: string | null; subs: string | null }
	stages: Array<{ stageId: string; status: string }>
}

async function pipelineDetail(pid: string): Promise<Detail> {
	const res = await getPipelineReq(pid)
	expect(res.status).toBe(200)
	return (await res.json()) as Detail
}

// ── SSE client — đọc stream, parse `id:/event:/data:` ──────────────────────────

interface SseEvent {
	id: number
	type: string
	data: unknown
	raw: string
}

function pumpSse(res: Response, collected: SseEvent[]): { stop: () => void } {
	const reader = res.body!.getReader()
	const decoder = new TextDecoder()
	let buf = ''
	let stopped = false
	const tick = (): Promise<void> =>
		reader.read().then(({ value, done }) => {
			if (stopped) return
			if (done) return
			buf += decoder.decode(value, { stream: true })
			let idx: number
			while ((idx = buf.indexOf('\n\n')) !== -1) {
				const block = buf.slice(0, idx)
				buf = buf.slice(idx + 2)
				const idLine = block.match(/^id: (\d+)$/m)?.[1]
				const type = block.match(/^event: (.+)$/m)?.[1]
				const data = block.match(/^data: (.+)$/m)?.[1]
				if (type && data) {
					collected.push({
						id: idLine ? Number(idLine) : -1,
						type,
						data: JSON.parse(data),
						raw: block
					})
				}
			}
			return tick()
		})
	void tick().catch(() => {}) // cancel giữa chừng → bỏ qua
	return {
		stop: () => {
			stopped = true
			reader.cancel().catch(() => {})
		}
	}
}

// ── Test ───────────────────────────────────────────────────────────────────────

describe('e2e smoke stubbed — engine + routes chạy trọn đồ thị không key', () => {
	test('upload → start → SSE → approve termbase → PATCH cue → approve subs → all done → churn stylePrompt', async () => {
		const calls = installFakeExecutors()
		const pid = await uploadProject(`${runPrefix}sample`, Uint8Array.from([1, 2, 3, 4, 5]))

		// SSE trước khi start — snapshot đầu phiên + mọi event sau đó
		const events: SseEvent[] = []
		const sseRes = await api.handle(new Request(`http://localhost/api/projects/${pid}/events`))
		expect(sseRes.status).toBe(200)
		expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
		const sse = pumpSse(sseRes, events)

		// ── đợt 1: tới termbase gate
		expect((await startPipelineReq(pid)).status).toBe(200)
		await waitForIdle(pid)

		let detail = await pipelineDetail(pid)
		expect(detail.gates.termbase).toBe('awaiting-review')
		const termbaseTypes = events.filter((e) => e.type === 'gate' && (e.data as { gateId: string }).gateId === 'termbase')
		expect(termbaseTypes.length).toBeGreaterThanOrEqual(1)

		// ── approve termbase qua API (body entries đã "sửa")
		const approveRes = await api.handle(
			new Request(`http://localhost/api/projects/${pid}/gates/termbase/approve`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ entries: [{ word: '小美', vi: 'Tiểu Mỹ' }] })
			})
		)
		expect(approveRes.status).toBe(200)
		expect(((await approveRes.json()) as { version: number }).version).toBe(1)

		// ── đợt 2: approve resume → translate + build_subtitles tự chạy tới subs gate
		await waitForIdle(pid)
		detail = await pipelineDetail(pid)
		expect(detail.gates.subs).toBe('awaiting-review')

		// ── hand-edit cue qua API rồi approve subs (regenerate vi.srt gồm text sửa)
		const cuesRes = await api.handle(new Request(`http://localhost/api/projects/${pid}/cues`))
		expect(cuesRes.status).toBe(200)
		const cues = (await cuesRes.json()) as { cues: Array<{ id: string; text: string }> }
		expect(cues.cues.length).toBeGreaterThanOrEqual(1)
		const patchRes = await api.handle(
			new Request(`http://localhost/api/projects/${pid}/cues/${cues.cues[0].id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ text: 'phụ đề đã sửa tay' })
			})
		)
		expect(patchRes.status).toBe(200)
		const patched = (await patchRes.json()) as { textFinal: string }
		expect(patched.textFinal).toBe('phụ đề đã sửa tay') // re-ghép textFinal segment cha

		const subsApproveRes = await api.handle(
			new Request(`http://localhost/api/projects/${pid}/gates/subs/approve`, { method: 'POST' })
		)
		expect(subsApproveRes.status).toBe(200)

		// ── đợt 3: approve resume → fan-out mux_sub ∥ dub chain → mux_dub → hết
		await waitForIdle(pid)

		detail = await pipelineDetail(pid)
		expect(detail.active).toBe(false)
		expect(detail.gates).toEqual({ termbase: 'approved', subs: 'approved' })
		for (const s of detail.stages) expect(s.status, s.stageId).toBe('done')
		for (const stage of STAGE_IDS) expect(calls[stage], `executor ${stage}`).toBe(1)

		// outputs bắt buộc trên disk (stub content — shape layout đúng §1)
		const dir = path.join(tempDir, pid)
		for (const rel of [
			'sub.mp4',
			'dub.mp4',
			'vi.srt',
			'dub/plan.json',
			'dub/tts/manifest.json',
			'dub/vocal-fitted.wav',
			'dub/fit-report.json'
		]) {
			expect(await Bun.file(path.join(dir, rel)).exists(), rel).toBe(true)
		}
		// vi.srt là derivation CỦA bản đã sửa tay (PATCH → approve regenerate)
		const srt = await readFile(path.join(dir, 'vi.srt'), 'utf8')
		expect(srt).toContain('phụ đề đã sửa tay')

		// ── churn thật qua API: PATCH config KHÔNG tự re-run (v2 — re-run là con
		// đường duy nhất) → re-run build_subtitles qua route → reset EAGER fan-out
		// → gate lại → approve → fan-out re-run
		const patchConfigRes = await api.handle(
			new Request(`http://localhost/api/projects/${pid}/config`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ stylePrompt: 'văn phong trẻ trung' })
			})
		)
		expect(patchConfigRes.status).toBe(200)
		detail = await pipelineDetail(pid)
		// v2: đổi config không invalidate — build_subtitles giữ done (outputs còn)
		const buildSub = detail.stages.find((s) => s.stageId === 'build_subtitles')!
		expect(buildSub.status).toBe('done')
		expect(calls.build_subtitles).toBe(1) // không attempt mới nào tự chạy

		// re-run build_subtitles qua route — luôn chạy thật + reset EAGER downstream
		const rerunRes = await api.handle(
			new Request(`http://localhost/api/projects/${pid}/stages/build_subtitles/run`, { method: 'POST' })
		)
		expect(rerunRes.status).toBe(200)
		await waitForIdle(pid)
		detail = await pipelineDetail(pid)
		expect(detail.gates.subs).toBe('awaiting-review') // gate quay lại sau done lần nữa

		const subsApprove2 = await api.handle(
			new Request(`http://localhost/api/projects/${pid}/gates/subs/approve`, { method: 'POST' })
		)
		expect(subsApprove2.status).toBe(200)
		await waitForIdle(pid) // approve resume — fan-out re-run, không cần start

		detail = await pipelineDetail(pid)
		for (const s of detail.stages) expect(s.status, s.stageId).toBe('done')
		// fan-out re-run (reset EAGER xoá artifacts + pending) — upstream không đụng
		expect(calls.build_subtitles).toBe(2)
		expect(calls.mux_sub).toBe(2)
		expect(calls.dub_plan).toBe(2)
		expect(calls.dub_tts).toBe(2)
		expect(calls.dub_fit).toBe(2)
		expect(calls.mux_dub).toBe(2)
		expect(calls.demux).toBe(1)
		expect(calls.translate).toBe(1)

		// ── SSE evidence: đủ 6 event types (reset có mặt từ re-run) + snapshot đầu
		// tiên + progress + format
		const types = new Set(events.map((e) => e.type))
		for (const t of ['snapshot', 'stage', 'log', 'gate', 'pipeline', 'reset']) {
			expect(types.has(t), `event type ${t}`).toBe(true)
		}
		// event reset duy nhất của lượt re-run mang đúng subtree
		const resetEvents = events.filter((e) => e.type === 'reset')
		expect(resetEvents).toHaveLength(1)
		expect((resetEvents[0].data as { stageIds: string[] }).stageIds).toEqual([
			'build_subtitles',
			'mux_sub',
			'dub_plan',
			'dub_tts',
			'dub_fit',
			'mux_dub'
		])
		expect(events[0]?.type).toBe('snapshot') // đầu phiên luôn snapshot
		const progressEvent = events.find((e) => e.type === 'stage' && typeof (e.data as { progress?: number }).progress === 'number')
		expect(progressEvent).toBeDefined()
		for (const e of events) {
			expect(e.raw).toMatch(/^id: \d+\nevent: .+\ndata: .+$/s) // format `id:/event:/data:`
		}
		// replay theo Last-Event-ID: reconnect với id cuối → chỉ nhận event mới hơn
		const lastId = events[events.length - 1].id
		const replayRes = await api.handle(
			new Request(`http://localhost/api/projects/${pid}/events`, { headers: { 'last-event-id': String(lastId) } })
		)
		const replayEvents: SseEvent[] = []
		const replay = pumpSse(replayRes, replayEvents)
		await Bun.sleep(50)
		replay.stop()
		expect(replayEvents.find((e) => e.type === 'snapshot')).toBeUndefined() // replay được → không snapshot
		expect(replayEvents.every((e) => e.id > lastId)).toBe(true)

		sse.stop()
	})
})
