// Tests subs gate API (ticket 06 — spec pipeline-step-spec §5.2):
// GET /api/projects/:id/cues (cue list + flags + cps + state gate);
// PATCH /api/projects/:id/cues/:cueId — CHỈ text: cập nhật cue.text + re-ghép
// textFinal segment cha (dub TTS và phụ đề cùng một bản text) + re-derive
// lines/cps/CPS flag + regenerate vi.srt; merge/split/sửa timing → 400;
// POST /api/projects/:id/gates/subs/approve → regenerate vi.srt + gate approved
// + event + evaluate (fan-out mux_sub ∥ dub chain ready). Eden-typed qua `api`
// thật (api.handle). DB dev dùng chung — cleanup đúng rows mình tạo + app_config
// save & restore.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { and, eq, like } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import { db } from '../../../db/index'
import { appConfig, projects, stageStates } from '../../../db/schema'
import { api } from '@api/index'
import { clearProjectBusForTests, subscribe, type BusEvent } from '@api/pipeline/events'
import { stageOutputs, type StageId } from '@api/pipeline/graph'
import { evaluate, resetEngineForTests, waitForIdle, runStage } from '@api/pipeline/engine'
import { STAGE_EXECUTORS } from '@api/pipeline/stages/registry'
import { serializeViSrt } from '@api/pipeline/pure/serialize-srt'
import { themeJsonContent } from '@api/__tests__/pipeline/theme-fixture.test-helper'

// ── Setup ───────────────────────────────────────────────────────────────────

let tempDir: string
let runPrefix: string
const projectRowIds: string[] = []
let savedAppConfig: { data: Record<string, unknown> } | null | undefined
let seededAppConfigData: Record<string, unknown> | null = null

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-subs-'))
	process.env.PROJECTS_DIR = tempDir
	runPrefix = `hypercut-subs-${crypto.randomUUID().slice(0, 8)}-`
	resetEngineForTests()
	clearProjectBusForTests()
	const [row] = await db.select().from(appConfig).where(eq(appConfig.id, 1))
	savedAppConfig = row ? { data: row.data } : null
	seededAppConfigData = null
	reply = () => ({ status: 500, body: 'no script' })
})

afterEach(async () => {
	for (const id of projectRowIds) await db.delete(projects).where(eq(projects.id, id))
	await db.delete(projects).where(like(projects.name, `${runPrefix}%`))
	projectRowIds.length = 0
	if (savedAppConfig === null) {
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

const dirOf = (pid: string) => path.join(tempDir, pid)

// ── Mock LLM server — translate-quality 05: fast-path ĐÃ BỎ → executor thật
// của build_subtitles cần provider (engine test chạy qua mock transport,
// pattern Bun.serve như translate.test.ts) ────────────────────────────────────

let reply: (user: string) => { status: number; body: unknown }
let server: Bun.Server<undefined>
let baseUrl = ''

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			const body = (await req.json()) as { messages?: Array<{ role: string; content: string }> }
			const user = body.messages?.find((m) => m.role === 'user')?.content ?? ''
			const out = reply(user)
			return new Response(typeof out.body === 'string' ? out.body : JSON.stringify(out.body), {
				status: out.status,
				headers: { 'content-type': 'application/json' }
			})
		}
	})
	baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

const chat = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] })

async function put(pid: string, relPath: string, content: string): Promise<void> {
	const abs = path.join(dirOf(pid), relPath)
	await mkdir(path.dirname(abs), { recursive: true })
	await writeFile(abs, content)
}

// Mô phỏng stage done v2: đủ outputs trên disk + status done (integrity là
// chân lý — không còn cache key/fingerprint)
async function fakeDone(pid: string, stageId: StageId): Promise<void> {
	for (const rel of stageOutputs(stageId)) {
		// theme.json / terms.json ghi JSON hợp lệ — executor translate/build_subtitles đọc shape
		if (rel === 'theme.json') await put(pid, rel, themeJsonContent())
		else if (rel === 'terms.json') await put(pid, rel, JSON.stringify({ entries: [] }))
		else await put(pid, rel, `content-${rel}`)
	}
	await db
		.update(stageStates)
		.set({ status: 'done', phase: null })
		.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, stageId)))
}

// ── Fixture: 2 segments / 3 cues ────────────────────────────────────────────

const CUE_001 = { id: 'cue-001', text: 'Tiểu Mỹ đến giang hồ', start: 0.12, end: 3.76, cps: 5.6 }
const CUE_002 = { id: 'cue-002', text: 'Cô ấy gặp Đoạn Dự', start: 3.84, end: 7.5, cps: 5.2 }
const CUE_003 = { id: 'cue-003', text: 'Bóng đêm bao trùm', start: 10, end: 13, cps: 5.7 }

async function writeSubtitlesFixture(pid: string): Promise<void> {
	await put(pid, 'transcript.json', JSON.stringify({
		language: 'zh',
		duration: 13,
		segments: [
			{
				id: 'seg-001', start: 0.12, end: 7.5, text: '小美来到江湖遇见段誉', speakerId: null,
				words: [
					{ text: '小美', start: 0.12, end: 1, punctuation: '', confidence: 1 },
					{ text: '来到', start: 1, end: 3, punctuation: '', confidence: 1 },
					{ text: '江湖', start: 3, end: 5, punctuation: '', confidence: 1 },
					{ text: '遇见段誉', start: 5, end: 7.5, punctuation: '', confidence: 1 }
				]
			},
			{
				id: 'seg-002', start: 10, end: 13, text: '夜幕降临', speakerId: null,
				words: [{ text: '夜幕', start: 10, end: 11.5, punctuation: '', confidence: 1 }, { text: '降临', start: 11.5, end: 13, punctuation: '', confidence: 1 }]
			}
		]
	}))
	await put(pid, 'terms.json', JSON.stringify({ entries: [{ word: '小美', vi: 'Tiểu Mỹ' }] }))
	await put(pid, 'theme.json', JSON.stringify({ text: 'Phim cổ trang võ hiệp — Tiểu Mỹ gặp Đoạn Dự.' }))
	await put(pid, 'translation.json', JSON.stringify({
		segments: [
			{ segmentId: 'seg-001', literal: 'Tiểu Mỹ đến giang hồ gặp Đoạn Dự' },
			{ segmentId: 'seg-002', literal: 'Bóng đêm bao trùm' }
		]
	}))
	await put(pid, 'metadata.json', JSON.stringify({
		input: { filename: 'a.mp4', sizeBytes: 1, container: 'mp4' },
		duration: 120,
		video: { codec: 'h264', width: 1920, height: 1080, fps: 25, pixFmt: 'yuv420p' },
		audio: { codec: 'aac', sampleRate: 48000, channels: 2, streamIndex: 0 }
	}))
	await put(
		pid,
		'subtitles.json',
		JSON.stringify({
			segments: [
				{ id: 'seg-001', textFinal: `${CUE_001.text} ${CUE_002.text}`, timeBudget: 7.38 },
				{ id: 'seg-002', textFinal: CUE_003.text, timeBudget: 3 }
			],
			cues: [
				{ ...CUE_001, segmentId: 'seg-001', lines: [CUE_001.text], flags: [] },
				{ ...CUE_002, segmentId: 'seg-001', lines: [CUE_002.text], flags: [] },
				{ ...CUE_003, segmentId: 'seg-002', lines: [CUE_003.text], flags: [] }
			]
		})
	)
	await put(pid, 'vi.srt', 'STALE-SRT-TRƯỚC-KHI-REGENERATE')
}

// Project có subtitles.json + vi.srt stale + upstream done tới translate +
// build_subtitles done + subs gate ở trạng thái yêu cầu
async function projectWithSubs(gate: 'awaiting-review' | 'approved'): Promise<string> {
	const [row] = await db
		.insert(projects)
		.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
		.returning()
	projectRowIds.push(row.id)
		const pid = row.id
	await put(pid, 'input.mp4', 'video-input')
	await db.update(projects).set({ termbaseGate: 'approved', subsGate: gate }).where(eq(projects.id, pid))
	await evaluate(pid) // tạo 11 rows stage_states — fakeDone update cần row tồn tại
	// junk outputs của demux..transcribe (nội dung không ai đọc — chỉ cần đủ file)
	for (const s of ['demux', 'separate', 'transcribe'] as StageId[]) await fakeDone(pid, s)
	// fixture thật — metadata/transcript/translation/subtitles/vi.srt
	await writeSubtitlesFixture(pid)
	await fakeDone(pid, 'extract_terms') // output junk không ai đọc
	// translate + build_subtitles done — outputs là fixture thật (không ghi lại)
	await db
		.update(stageStates)
		.set({ status: 'done', phase: null })
		.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'translate')))
	await db
		.update(stageStates)
		.set({ status: 'done', phase: null })
		.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'build_subtitles')))
	// evaluate CUỐI — fan-out tính đúng trạng thái với toàn bộ upstream done
	await evaluate(pid)
	return pid
}

async function readStates(pid: string): Promise<Record<string, { status: string; phase: string | null }>> {
	const rows = await db.select().from(stageStates).where(eq(stageStates.projectId, pid))
	const map: Record<string, { status: string; phase: string | null }> = {}
	for (const r of rows) map[r.stageId] = { status: r.status, phase: r.phase }
	return map
}

// ── HTTP helpers ────────────────────────────────────────────────────────────

const getCues = (pid: string) => api.handle(new Request(`http://localhost/api/projects/${pid}/cues`))
const patchCue = (pid: string, cueId: string, body: unknown) =>
	api.handle(
		new Request(`http://localhost/api/projects/${pid}/cues/${cueId}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		})
	)
const approveSubs = (pid: string) =>
	api.handle(new Request(`http://localhost/api/projects/${pid}/gates/subs/approve`, { method: 'POST' }))

// ── GET /api/projects/:id/cues ──────────────────────────────────────────────

describe('GET /api/projects/:id/cues', () => {
	test('project không tồn tại → 404', async () => {
		expect((await getCues('99999999-9999-4999-8999-999999999999')).status).toBe(404)
	})

	test('chưa có subtitles.json → 404', async () => {
		const [row] = await db
			.insert(projects)
			.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
			.returning()
		projectRowIds.push(row.id)
		expect((await getCues(row.id)).status).toBe(404)
	})

	test('trả cue list + flags + cps + state gate (surface review)', async () => {
		const pid = await projectWithSubs('awaiting-review')
		const res = await getCues(pid)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			gate: string | null
			cues: Array<{ id: string; segmentId: string; text: string; lines: string[]; start: number; end: number; cps: number; flags: string[] }>
		}
		expect(body.gate).toBe('awaiting-review')
		expect(body.cues).toHaveLength(3)
		expect(body.cues[0]).toMatchObject({ id: 'cue-001', segmentId: 'seg-001', text: CUE_001.text, cps: CUE_001.cps, flags: [] })
	})
})

// ── PATCH /api/projects/:id/cues/:cueId ─────────────────────────────────────

describe('PATCH /api/projects/:id/cues/:cueId — chỉ text', () => {
	test('project không tồn tại → 404', async () => {
		expect((await patchCue('99999999-9999-4999-8999-999999999999', 'cue-001', { text: 'x' })).status).toBe(404)
	})

	test('subtitles.json chưa có → 404; cueId lạ → 404', async () => {
		const pid = await projectWithSubs('awaiting-review')
		const dir = path.join(dirOf(pid))
		await writeFile(path.join(dir, 'subtitles.json'), JSON.stringify({ segments: [], cues: [] }))
		// artifact có nhưng cue lạ → 404
		expect((await patchCue(pid, 'cue-999', { text: 'x' })).status).toBe(404)
		// artifact không có → 404
		const pid2 = await (async () => {
			const [row] = await db
				.insert(projects)
				.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
				.returning()
			projectRowIds.push(row.id)
			return row.id
		})()
		expect((await patchCue(pid2, 'cue-001', { text: 'x' })).status).toBe(404)
	})

	test('body sai: thiếu text / text rỗng / key lạ (merge/split/timing) → 400', async () => {
		const pid = await projectWithSubs('awaiting-review')
		expect((await patchCue(pid, 'cue-001', {})).status).toBe(400)
		expect((await patchCue(pid, 'cue-001', { text: '   ' })).status).toBe(400)
		expect((await patchCue(pid, 'cue-001', { text: 42 })).status).toBe(400)
		expect((await patchCue(pid, 'cue-001', { text: 'x', start: 5 })).status).toBe(400) // sửa timing → 400
		expect((await patchCue(pid, 'cue-001', { cues: [{}, {}] })).status).toBe(400) // split/merge → 400
	})

	test('sửa text → cue.text + lines/cps re-derive + textFinal segment cha re-ghép + vi.srt regenerate', async () => {
		const pid = await projectWithSubs('awaiting-review')
		const newText = 'Tiểu Mỹ một mình bước vào chốn giang hồ tăm tối đầy sóng gió và hiểm nguy chờ đợi' // > 64 → 2 dòng
		const res = await patchCue(pid, 'cue-001', { text: newText })
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			cue: { id: string; text: string; lines: string[]; cps: number; flags: string[]; start: number; end: number }
			textFinal: string
		}
		expect(body.cue.id).toBe('cue-001')
		expect(body.cue.text).toBe(newText)
		expect(body.cue.lines).toHaveLength(2) // re-split render-ready
		for (const line of body.cue.lines) expect([...line].length).toBeLessThanOrEqual(64)
		expect(body.cue.lines.join(' ')).toBe(newText)
		// timing không đổi → cps recompute trên duration cũ
		expect(body.cue.start).toBe(CUE_001.start)
		expect(body.cue.end).toBe(CUE_001.end)
		expect(body.cue.cps).toBeCloseTo([...newText].length / (CUE_001.end - CUE_001.start), 6)
		// re-ghép textFinal segment cha TỪ cues sau sửa
		expect(body.textFinal).toBe(`${newText} ${CUE_002.text}`)
		// artifact bền: segment kia không đổi
		const artifact = JSON.parse(await readFile(path.join(dirOf(pid), 'subtitles.json'), 'utf8')) as {
			segments: Array<{ id: string; textFinal: string }>
			cues: Array<{ id: string; text: string; flags: string[] }>
		}
		expect(artifact.segments[0].textFinal).toBe(`${newText} ${CUE_002.text}`)
		expect(artifact.segments[1].textFinal).toBe(CUE_003.text)
		// vi.srt regenerate chứa text mới (không còn stale)
		const srt = await readFile(path.join(dirOf(pid), 'vi.srt'), 'utf8')
		expect(srt).not.toContain('STALE')
		// text mới > 64 chars → 2 dòng trong srt (cắt tại gap tier 2 — "và" connector)
		expect(srt).toContain('Tiểu Mỹ một mình bước vào chốn giang hồ tăm tối đầy sóng gió\r\nvà hiểm nguy chờ đợi')
		expect(srt).toContain(CUE_002.text)
	})

	test('text dài tràn → cps > constraints → flag CPS_VIOLATION (flag khác giữ nguyên)', async () => {
		const pid = await projectWithSubs('awaiting-review')
		// pre-set flag khác trên cue-001 (giữ nguyên qua edit)
		const subPath = path.join(dirOf(pid), 'subtitles.json')
		const sub = JSON.parse(await readFile(subPath, 'utf8')) as { cues: Array<{ id: string; flags: string[] }> }
		sub.cues[0].flags = ['OUTSIDE_DURATION']
		await writeFile(subPath, JSON.stringify(sub))
		// 200 ký tự / 3.64s → cps ~55 > 17
		const longText = 'dài'.repeat(100)
		const res = await patchCue(pid, 'cue-001', { text: longText })
		expect(res.status).toBe(200)
		const body = (await res.json()) as { cue: { flags: string[] } }
		expect(body.cue.flags).toContain('CPS_VIOLATION')
		expect(body.cue.flags).toContain('OUTSIDE_DURATION')
	})

	test('gate approved: PATCH cue → fan-out reset EAGER (cả 2 nhánh) + tự chạy lại với cues mới; build_subtitles KHÔNG chạy lại; subs gate stays approved (story 18, ticket 06)', async () => {
		const pid = await projectWithSubs('approved')
		// products STALE từ attempt trước + fan-out done — invalidation tường minh
		// phải xoá sạch + đưa về pending rồi attempt mới ghi đè (không còn thì cũ)
		for (const s of ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
			await fakeDone(pid, s)
		}
		await evaluate(pid) // fan-out done (outputs đủ trên disk + prior done)
		expect((await readStates(pid)).mux_dub?.status).toBe('done')
		// patch fan-out executors — stub "consume" vi.srt: product nhúng nội dung
		// phụ đề hiện hành để assert sản phẩm phản ánh cues MỚI sau invalidation
		const originals = swapFanoutExecutors()
		const events: BusEvent[] = []
		const unsubscribe = subscribe(pid, undefined, (e) => events.push(e))
		try {
			const res = await patchCue(pid, 'cue-003', { text: 'Bóng tối' })
			expect(res.status).toBe(200)
			await waitForIdle(pid)
			unsubscribe()
			const states = await readStates(pid)
			// reset + resume ngầm → fan-out chạy lại tới hết (cả 2 nhánh hội tụ)
			expect(states.dub_plan?.status).toBe('done')
			expect(states.mux_sub?.status).toBe('done')
			expect(states.mux_dub?.status).toBe('done')
			// ĐÚNG 1 event reset — subtree BELOW build_subtitles, đủ CẢ 2 nhánh
			// fan-out (mux_sub + dub chain), KHÔNG chứa build_subtitles
			const resets = events.filter((e) => e.type === 'reset')
			expect(resets).toHaveLength(1)
			expect(resets[0].payload).toEqual({
				stageIds: ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub']
			})
			// subs gate stays approved — subtree KHÔNG chứa stage giữ gate: không có
			// gate event nào (không null, không re-await)
			expect(events.some((e) => e.type === 'gate')).toBe(false)
			const [gateRow] = await db.select({ subsGate: projects.subsGate }).from(projects).where(eq(projects.id, pid))
			expect(gateRow?.subsGate).toBe('approved')
			// build_subtitles KHÔNG chạy lại — subtitles.json vẫn là bản user vừa sửa
			// (route ghi theo edit; executor build_subtitles re-run sẽ ghi đè mất)
			const artifact = JSON.parse(await readFile(path.join(dirOf(pid), 'subtitles.json'), 'utf8')) as {
				segments: Array<{ id: string; textFinal: string }>
			}
			expect(artifact.segments[1].textFinal).toBe('Bóng tối')
			// products phản ánh cues MỚI — mux_sub/mux_dub đọc vi.srt sau khi route
			// regenerate (cũ: 'content-sub.mp4' junk từ fakeDone phải biến mất)
			const subMp4 = await readFile(path.join(dirOf(pid), 'sub.mp4'), 'utf8')
			expect(subMp4).toContain('Bóng tối')
			expect(subMp4).not.toBe('content-sub.mp4')
			const dubMp4 = await readFile(path.join(dirOf(pid), 'dub.mp4'), 'utf8')
			expect(dubMp4).toContain('Bóng tối')
		} finally {
			unsubscribe()
			restoreExecutors(originals)
		}
	})
})

// Swap toàn bộ fan-out (mux_sub + dub chain + mux_dub) sang executor giả ghi đủ
// outputs — resume/PATCH paths dispatch thật; stub giữ cascade không chạm tool.
// mux_sub/mux_dub "consume" vi.srt: product nhúng nội dung phụ đề hiện hành
// (assert sản phẩm phản ánh cues MỚI sau invalidation — ticket 06). Trả map gốc
// cho restoreExecutors.
function swapFanoutExecutors(): Map<StageId, (typeof STAGE_EXECUTORS)[StageId]> {
	const originals = new Map<StageId, (typeof STAGE_EXECUTORS)[StageId]>()
	for (const stage of ['mux_sub', 'dub_plan', 'dub_tts', 'dub_fit', 'mux_dub'] as StageId[]) {
		originals.set(stage, STAGE_EXECUTORS[stage])
		STAGE_EXECUTORS[stage] = {
			run: async (ctx) => {
				const srt =
					stage === 'mux_sub' || stage === 'mux_dub'
						? await readFile(path.join(ctx.projectDir, 'vi.srt'), 'utf8')
						: null
				for (const rel of stageOutputs(stage)) {
					const abs = path.join(ctx.projectDir, rel)
					await mkdir(path.dirname(abs), { recursive: true })
					const product = srt !== null && (rel === 'sub.mp4' || rel === 'dub.mp4')
					await writeFile(abs, product ? `product-of:${srt}` : `${stage}#stub`)
				}
			}
		}
	}
	return originals
}

function restoreExecutors(originals: Map<StageId, (typeof STAGE_EXECUTORS)[StageId]>): void {
	for (const [stage, executor] of originals) STAGE_EXECUTORS[stage] = executor
}

// ── POST /api/projects/:id/gates/subs/approve ───────────────────────────────

describe('POST /api/projects/:id/gates/subs/approve', () => {
	test('project không tồn tại → 404', async () => {
		expect((await approveSubs('99999999-9999-4999-8999-999999999999')).status).toBe(404)
	})

	test('gate chưa tới lượt (null) → 409; đã approved → 409', async () => {
		const [row] = await db
			.insert(projects)
			.values({ name: `${runPrefix}${crypto.randomUUID().slice(0, 8)}`, status: 'ready' })
			.returning()
		projectRowIds.push(row.id)
		await writeSubtitlesFixture(row.id)
		expect((await approveSubs(row.id)).status).toBe(409) // gate null
		const pid = await projectWithSubs('awaiting-review')
		expect((await approveSubs(pid)).status).toBe(200)
		// approved lần nữa → 409
		expect((await approveSubs(pid)).status).toBe(409)
	})

	test('approve → regenerate vi.srt (gồm text user sửa) + gate approved + event + fan-out dispatch (stub executor)', async () => {
		const pid = await projectWithSubs('awaiting-review')
		// user sửa text trước khi approve
		const newText = 'Tiểu Mỹ độc hành khắp chốn giang hồ'
		expect((await patchCue(pid, 'cue-001', { text: newText })).status).toBe(200)

		const events: BusEvent[] = []
		subscribe(pid, undefined, (e) => events.push(e))

		// patch fan-out executors — approve resume dispatch thật; stub ghi outputs
		// để cascade chạy trọn mà không chạm ffmpeg/TTS (assert runtime flake tránh)
		const originals = swapFanoutExecutors()
		try {
			const res = await approveSubs(pid)
			expect(res.status).toBe(200)
			const body = (await res.json()) as { gate: string; cues: number }
			expect(body.gate).toBe('approved')
			expect(body.cues).toBe(3)

			await waitForIdle(pid)

			// vi.srt regenerated từ cues approved — gồm text user sửa
			const srt = await readFile(path.join(dirOf(pid), 'vi.srt'), 'utf8')
			expect(srt).toContain(newText)
			expect(srt).toContain('2\r\n') // serialize đúng format
			const expectedSrt = serializeViSrt([
				{ start: CUE_001.start, end: CUE_001.end, lines: [newText] },
				{ start: CUE_002.start, end: CUE_002.end, lines: [CUE_002.text] },
				{ start: CUE_003.start, end: CUE_003.end, lines: [CUE_003.text] }
			])
			expect(srt).toBe(expectedSrt)

			// gate event
			expect(events.some((e) => e.type === 'gate' && e.payload.gateId === 'subs' && e.payload.state === 'approved')).toBe(true)

			// gate DB
			const [row] = await db.select({ subsGate: projects.subsGate }).from(projects).where(eq(projects.id, pid))
			expect(row?.subsGate).toBe('approved')

			// fan-out: mux_sub ∥ dub_plan dispatch đồng thời (resume ngầm) → done
			const states = await readStates(pid)
			expect(states.mux_sub?.status).toBe('done')
			expect(states.dub_plan?.status).toBe('done')
			expect(states.mux_dub?.status).toBe('done') // cả 2 nhánh hội tụ
		} finally {
			restoreExecutors(originals)
		}
	})

	test('vi.srt sau approve là nguồn burn: re-approve sau build_subtitles re-run → awaiting lại', async () => {
		// build_subtitles re-run → gate quay lại awaiting (gate plumbing engine §5)
		const pid = await projectWithSubs('approved')
		await db
			.update(projects)
			.set({ subsGate: 'awaiting-review' })
			.where(eq(projects.id, pid))
		const [row] = await db.select({ subsGate: projects.subsGate }).from(projects).where(eq(projects.id, pid))
		expect(row?.subsGate).toBe('awaiting-review')
		// approve lại được (không 409 'đã approved')
		const res = await approveSubs(pid)
		expect(res.status).toBe(200)
	})
})

// ── Qua engine thật: build_subtitles done → subsGate awaiting-review ────────

describe('build_subtitles qua engine — done → gate awaiting (plumbing §5)', () => {
	test('runStage build_subtitles (mock LLM — fast-path đã bỏ, mọi segment qua polish) → done + subsGate awaiting-review + downstream pending', async () => {
		// provider mock vào app_config TRƯỚC projectWithSubs — translate-quality 05:
		// MỌI segment = 1 LLM call polish → stage không thể chạy thiếu provider.
		// Seed TRƯỚC để mọi cache key (extract_terms/translate/build_subtitles đều
		// có phần LLM entry) tính nhất quán với global đã seed — seed sau làm key
		// sibling lệch → cascade re-run executor thật. providerName để null →
		// resolve theo llmProviders.defaultName.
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
		const pid = await projectWithSubs(null as unknown as 'awaiting-review')
		// build-subtitles-refactor 07: polish 1 segment = 1 call batch chunks
		// ({"chunks": [...]}) — 1 chunk/segment ở fixture này
		// match bằng chunk text (prompt liệt kê từng chunk — nguyên văn full câu
		// không còn nguyên vẹn vì chunker cắt theo caps)
		reply = (user) =>
			user.includes('遇见段誉')
				// seg-001 window 7.38s > maxCueDuration 7 → chunker cắt 2 chunks
				? { status: 200, body: chat(JSON.stringify({ chunks: ['Tiểu Mỹ đến giang hồ', 'gặp Đoạn Dự'] })) }
				: { status: 200, body: chat(JSON.stringify({ chunks: ['Bóng đêm bao trùm'] })) }
		// xoá artifact build_subtitles để stage chạy thật (project mới: gate null —
		// upstream done + artifacts đầy đủ, build_subtitles chưa; runStage v2 cũng
		// tự xoá outputs subtree khi reset)
		const { rm: rmFn } = await import('node:fs/promises')
		await rmFn(path.join(dirOf(pid), 'subtitles.json'), { force: true })
		await rmFn(path.join(dirOf(pid), 'vi.srt'), { force: true })
		await db
			.update(stageStates)
			.set({ status: 'pending' })
			.where(and(eq(stageStates.projectId, pid), eq(stageStates.stageId, 'build_subtitles')))

		expect((await runStage(pid, 'build_subtitles')).ok).toBe(true)
		await waitForIdle(pid)

		const states = await readStates(pid)
		expect(states.build_subtitles?.status).toBe('done')
		const [proj] = await db.select({ subsGate: projects.subsGate }).from(projects).where(eq(projects.id, pid))
		expect(proj?.subsGate).toBe('awaiting-review')
		// gate chưa approved → fan-out pending (không dispatchable) dù upstream done
		expect(states.mux_sub?.status).toBe('pending')
		expect(states.dub_plan?.status).toBe('pending')
		// artifact đúng shape (textFinal từ LLM polish — prompt mới có mandate +
		// Policy + Theme, shape output không đổi)
		const artifact = JSON.parse(await readFile(path.join(dirOf(pid), 'subtitles.json'), 'utf8')) as {
			segments: Array<{ id: string; textFinal: string; timeBudget: number }>
		}
		expect(artifact.segments[0]).toMatchObject({ id: 'seg-001', textFinal: 'Tiểu Mỹ đến giang hồ gặp Đoạn Dự' })
		// timeBudget từ word đầu .start → word cuối .end
		expect(artifact.segments[0].timeBudget).toBeCloseTo(7.38, 6)
	})
})
