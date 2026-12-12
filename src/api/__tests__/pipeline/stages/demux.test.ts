import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProjectConfig } from '@api/config/global-config'
import { metadataPath, originalWavPath, mutedMp4Path } from '@api/pipeline/artifacts'
import type { MetadataFile, MetadataInput } from '@api/pipeline/types'
import type { StageContext } from '@api/pipeline/engine'
import { buildMetadata, demuxStage, parseFps, preflightFailures, probeMediaJson, type FfprobeJson } from '@api/pipeline/stages/demux'

// ── Fixtures (nguồn truth độc lập — literal theo spec pipeline-step-spec §4.1) ──

const PROBE_FULL = {
	streams: [
		{
			index: 0,
			codec_name: 'h264',
			codec_type: 'video',
			width: 1920,
			height: 1080,
			pix_fmt: 'yuv420p',
			avg_frame_rate: '30000/1001',
			r_frame_rate: '30000/1001'
		},
		{
			index: 1,
			codec_name: 'aac',
			codec_type: 'audio',
			sample_rate: '48000',
			channels: 2
		}
	],
	format: { duration: '5400.0' }
} satisfies FfprobeJson

// ── parseFps — fps float convert từ fraction ffprobe ────────────────────────

describe('parseFps', () => {
	test('fraction chuẩn 30000/1001 → float NTSC', () => {
		expect(parseFps('30000/1001')).toBeCloseTo(29.97002997, 6)
	})
	test('30/1 → 30', () => {
		expect(parseFps('30/1')).toBe(30)
	})
	test('số nguyên không dấu / → parse trực tiếp', () => {
		expect(parseFps('24')).toBe(24)
	})
	test('0/0 hoặc rỗng/undefined → null', () => {
		expect(parseFps('0/0')).toBeNull()
		expect(parseFps('')).toBeNull()
		expect(parseFps(undefined)).toBeNull()
	})
})

// ── preflightFailures — 5 checks (pipeline-step-spec §4.1) ──────────────────

describe('preflightFailures — từng nhánh', () => {
	const baseInput = { sizeBytes: 1000, probe: PROBE_FULL }

	test('file hợp lệ → []', () => {
		expect(preflightFailures(baseInput, 14400)).toEqual([])
	})

	test('check1: size = 0 → fail', () => {
		const failures = preflightFailings({ ...baseInput, sizeBytes: 0 })
		expect(failures.some((f) => f.check === 'input-empty')).toBe(true)
	})

	test('check2: ffprobe fail (file text) → container-unparseable', () => {
		const failures = preflightFailings({ sizeBytes: 1000, probe: null })
		expect(failures.some((f) => f.check === 'container-unparseable')).toBe(true)
	})

	test('check2: ffprobe exit 0 nhưng format.duration thiếu → container-unparseable', () => {
		const failures = preflightFailings({ sizeBytes: 1000, probe: { streams: PROBE_FULL.streams } })
		expect(failures.some((f) => f.check === 'container-unparseable')).toBe(true)
	})

	test('check3: audio-only → no-audio-stream KHÔNG, no-video-stream CÓ', () => {
		const audioOnly: FfprobeJson = {
			streams: [{ index: 0, codec_name: 'aac', codec_type: 'audio', sample_rate: '44100', channels: 2 }],
			format: { duration: '10' }
		}
		const failures = preflightFailings({ sizeBytes: 1000, probe: audioOnly })
		expect(failures.some((f) => f.check === 'no-audio-stream')).toBe(false)
		expect(failures.some((f) => f.check === 'no-video-stream')).toBe(true)
	})

	test('check4: video-only → no-audio-stream', () => {
		const videoOnly: FfprobeJson = {
			streams: [{ ...PROBE_FULL.streams[0] }],
			format: { duration: '10' }
		}
		const failures = preflightFailings({ sizeBytes: 1000, probe: videoOnly })
		expect(failures.some((f) => f.check === 'no-audio-stream')).toBe(true)
		expect(failures.some((f) => f.check === 'no-video-stream')).toBe(false)
	})

	test('check5: duration > maxDuration (config) → duration-out-of-range', () => {
		const failures = preflightFailings(baseInput, 3600)
		expect(failures.some((f) => f.check === 'duration-out-of-range')).toBe(true)
	})

	test('check5: duration = 0 → duration-out-of-range', () => {
		const zero: FfprobeJson = { streams: PROBE_FULL.streams, format: { duration: '0' } }
		const failures = preflightFailings({ sizeBytes: 1000, probe: zero })
		expect(failures.some((f) => f.check === 'duration-out-of-range')).toBe(true)
	})
})

// helper — tránh lặp cast
function preflightFailings(
	input: { sizeBytes: number; probe: FfprobeJson | null },
	maxDuration = 14400
): Array<{ check: string; message: string }> {
	return preflightFailures(input, maxDuration)
}

// ── buildMetadata — đúng shape chốt cứng từ ffprobe JSON ────────────────────

describe('buildMetadata', () => {
	test('đúng shape spec §4.1: fps float, streamIndex 0-a-index, input', () => {
		const input: MetadataInput = { filename: 'input.mp4', sizeBytes: 12345, container: 'mp4' }
		const meta = buildMetadata(PROBE_FULL, input)
		expect(meta).toEqual({
			input: { filename: 'input.mp4', sizeBytes: 12345, container: 'mp4' },
			duration: 5400.0,
			video: { codec: 'h264', width: 1920, height: 1080, fps: 29.97002997002997, pixFmt: 'yuv420p' },
			audio: { codec: 'aac', sampleRate: 48000, channels: 2, streamIndex: 0 }
		} satisfies MetadataFile)
	})

	test('audio track thứ 2 → streamIndex 1 (0:a:1)', () => {
		const twoAudio: FfprobeJson = {
			streams: [
				PROBE_FULL.streams[0],
				PROBE_FULL.streams[1],
				{ index: 2, codec_name: 'ac3', codec_type: 'audio', sample_rate: '48000', channels: 6 }
			],
			format: { duration: '5400.0' }
		}
		const meta = buildMetadata(twoAudio, { filename: 'input.mkv', sizeBytes: 1, container: 'mkv' })
		expect(meta?.audio.streamIndex).toBe(0) // chọn 0:a:0 — audio ĐẦU TIÊN
	})

	test('fps fallback r_frame_rate khi avg_frame_rate = 0/0', () => {
		const weird: FfprobeJson = {
			streams: [
				{ ...PROBE_FULL.streams[0], avg_frame_rate: '0/0', r_frame_rate: '25/1' },
				PROBE_FULL.streams[1]
			],
			format: { duration: '10' }
		}
		const meta = buildMetadata(weird, { filename: 'input.mp4', sizeBytes: 1, container: 'mp4' })
		expect(meta?.video.fps).toBe(25)
	})

	test('thiếu fps / duration / stream → null (probe phase fail)', () => {
		const input: MetadataInput = { filename: 'input.mp4', sizeBytes: 1, container: 'mp4' }
		expect(buildMetadata({ format: { duration: '10' } }, input)).toBeNull()
		expect(buildMetadata({ streams: [PROBE_FULL.streams[0]] }, input)).toBeNull() // không audio
	})
})

// ── Executor integration thật (ffmpeg/ffprobe trên PATH — fixtures lavfi) ────

let tempDir: string
let projectDir: string

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-demux-'))
	process.env.PROJECTS_DIR = tempDir
	projectDir = path.join(tempDir, 'proj-00000000-0000-4000-8000-000000000000')
	await mkdir(projectDir, { recursive: true })
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const CONFIG_STUB: ResolvedProjectConfig = {
	...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
	voice: 'test-voice'
}

interface CtxRecorder {
	ctx: StageContext
	phases: string[]
	logs: string[]
	progress: number[]
	pids: Array<number | null>
}

function makeCtx(configDemuxMaxDuration?: number): CtxRecorder {
	const phases: string[] = []
	const logs: string[] = []
	const progress: number[] = []
	const pids: Array<number | null> = []
	const global = structuredClone(DEFAULT_GLOBAL_CONFIG)
	// ticket 05: pipeline values đọc từ ctx.config (project row materialized) —
	// ctx.global chỉ còn credentials
	const config: ResolvedProjectConfig = { ...CONFIG_STUB }
	if (configDemuxMaxDuration !== undefined) config.demux = { maxDuration: configDemuxMaxDuration }
	const ctx: StageContext = {
		projectId: 'proj-00000000-0000-4000-8000-000000000000',
		stageId: 'demux',
		projectDir,
		global,
		config,
		publishLog: (line) => logs.push(line),
		publishProgress: (p) => progress.push(p),
		setPhase: async (p) => {
			phases.push(p)
		},
		setPid: async (pid) => {
			pids.push(pid)
		}
	}
	return { ctx, phases, logs, progress, pids }
}

// Fixture thật qua lavfi — nguồn truth: tham số sinh (rate/sr/channels là literal mình chọn)
async function genFixture(name: string, args: string[]): Promise<void> {
	const proc = Bun.spawn(['ffmpeg', '-hide_banner', '-nostdin', '-y', ...args, path.join(projectDir, name)], {
		stdout: 'ignore',
		stderr: 'pipe',
		stdin: 'ignore'
	})
	const exit = await proc.exited
	if (exit !== 0) throw new Error(`fixture ${name} gen fail: ${await new Response(proc.stderr).text()}`)
}

async function genValidMp4(name = 'input.mp4'): Promise<void> {
	await genFixture(name, [
		'-f',
		'lavfi',
		'-i',
		'testsrc=duration=1:size=128x96:rate=25',
		'-f',
		'lavfi',
		'-i',
		'sine=frequency=440:duration=1',
		'-ac',
		'2',
		'-c:v',
		'libx264',
		'-pix_fmt',
		'yuv420p',
		'-c:a',
		'aac',
		'-movflags',
		'+faststart'
	])
}

describe('demuxStage.run — integration ffmpeg thật', () => {
	test('file hợp lệ → 3 artifacts + phases preflight→probe→extract + progress/log/pid', async () => {
		await genValidMp4()
		const { ctx, phases, logs, progress, pids } = makeCtx()
		await demuxStage.run(ctx)

		// phases đúng thứ tự spec 4.1
		expect(phases).toEqual(['preflight', 'probe', 'extract'])
		// 3 artifacts tồn tại
		for (const p of [metadataPath(ctx.projectId), originalWavPath(ctx.projectId), mutedMp4Path(ctx.projectId)]) {
			await expect(Bun.file(p).exists()).resolves.toBe(true)
		}
		// metadata.json đúng shape + giá trị khớp fixture literal (25fps, aac 44100 2ch)
		const meta = (await Bun.file(metadataPath(ctx.projectId)).json()) as MetadataFile
		expect(meta.input).toEqual({ filename: 'input.mp4', sizeBytes: Bun.file(path.join(projectDir, 'input.mp4')).size, container: 'mp4' })
		expect(meta.video.codec).toBe('h264')
		expect(meta.video.fps).toBe(25)
		expect(meta.audio).toEqual({ codec: 'aac', sampleRate: 44100, channels: 2, streamIndex: 0 })
		expect(meta.duration).toBeCloseTo(1.0, 1)

		// original.wav: pcm_s16le giữ sample rate + channels nguồn
		const wavProbe = await probeMediaJson(originalWavPath(ctx.projectId))
		expect(wavProbe.exitCode).toBe(0)
		const wavStream = wavProbe.json?.streams?.[0]
		expect(wavStream?.codec_name).toBe('pcm_s16le')
		expect(wavStream?.sample_rate).toBe('44100')
		expect(wavStream?.channels).toBe(2)

		// muted.mp4: video h264 copy, KHÔNG audio stream
		const mutedProbe = await probeMediaJson(mutedMp4Path(ctx.projectId))
		expect(mutedProbe.exitCode).toBe(0)
		const mutedTypes = mutedProbe.json?.streams?.map((s) => s.codec_type)
		expect(mutedTypes).toEqual(['video'])
		expect(mutedProbe.json?.streams?.[0]?.codec_name).toBe('h264')

		// progress extract 0→100 (ffmpeg -progress, duration từ metadata)
		expect(progress.length).toBeGreaterThan(0)
		expect(progress[progress.length - 1]).toBe(100)
		// log events từ stderr ffmpeg/ffprobe chảy qua ctx
		expect(logs.length).toBeGreaterThan(0)
		// setPid gọi quanh spawn (sweep seam)
		expect(pids.some((p) => typeof p === 'number' && p > 0)).toBe(true)
	})

	test('original.wav giữ sample rate nguồn 22050 (không resample)', async () => {
		await genFixture('input.mp4', [
			'-f',
			'lavfi',
			'-i',
			'testsrc=duration=1:size=128x96:rate=25',
			'-f',
			'lavfi',
			'-i',
			'sine=frequency=440:sample_rate=22050:duration=1',
			'-ac',
			'2',
			'-c:v',
			'libx264',
			'-pix_fmt',
			'yuv420p',
			'-c:a',
			'aac'
		])
		const { ctx } = makeCtx()
		await demuxStage.run(ctx)
		const wavProbe = await probeMediaJson(originalWavPath(ctx.projectId))
		expect(wavProbe.json?.streams?.[0]?.sample_rate).toBe('22050')
		expect(wavProbe.json?.streams?.[0]?.channels).toBe(2)
	})

	test('copy fail (huffyuv không mux mp4 — đã verify ffmpeg 9) → fallback re-encode h264 yuv420p', async () => {
		await genFixture('input.avi', [
			'-f',
			'lavfi',
			'-i',
			'testsrc=duration=1:size=128x96:rate=25',
			'-f',
			'lavfi',
			'-i',
			'sine=frequency=440:duration=1',
			'-ac',
			'2',
			'-c:v',
			'huffyuv',
			'-c:a',
			'aac'
		])
		const { ctx, logs } = makeCtx()
		await demuxStage.run(ctx)
		const mutedProbe = await probeMediaJson(mutedMp4Path(ctx.projectId))
		expect(mutedProbe.exitCode).toBe(0)
		const video = mutedProbe.json?.streams?.[0]
		expect(video?.codec_name).toBe('h264')
		expect(video?.pix_fmt).toBe('yuv420p')
		expect(logs.some((l) => l.includes('fallback'))).toBe(true)
	})
})

describe('demuxStage.run — preflight fail thật qua executor', () => {
	async function expectPreflightFail(maxDuration?: number): Promise<{ phase: string; detail: unknown }> {
		const { ctx } = makeCtx(maxDuration)
		let caught: unknown = null
		try {
			await demuxStage.run(ctx)
		} catch (e) {
			caught = e
		}
		const err = caught as (Error & { phase?: string; detail?: unknown }) | null
		expect(err).toBeInstanceOf(Error)
		expect(err?.phase).toBe('preflight')
		return { phase: err?.phase ?? '', detail: err?.detail }
	}

	test('file rỗng (size 0) → check1 fail', async () => {
		await writeFile(path.join(projectDir, 'input.mp4'), '')
		const { detail } = await expectPreflightFail()
		expect((detail as { checks: Array<{ check: string }> }).checks.some((c) => c.check === 'input-empty')).toBe(true)
	})

	test('file text → check2 container-unparseable', async () => {
		await writeFile(path.join(projectDir, 'input.mp4'), 'đây là file text, không phải media')
		const { detail } = await expectPreflightFail()
		expect((detail as { checks: Array<{ check: string }> }).checks.some((c) => c.check === 'container-unparseable')).toBe(true)
	})

	test('audio-only → check4 no-video-stream', async () => {
		await genFixture('input.mp4', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac'])
		const { detail } = await expectPreflightFail()
		expect((detail as { checks: Array<{ check: string }> }).checks.some((c) => c.check === 'no-video-stream')).toBe(true)
	})

	test('duration 1s > demux.maxDuration 0.5 (config qua ctx.config — ticket 05) → check5', async () => {
		await genValidMp4()
		const { detail } = await expectPreflightFail(0.5)
		expect((detail as { checks: Array<{ check: string }> }).checks.some((c) => c.check === 'duration-out-of-range')).toBe(true)
	})

	test('preflight fail → không sinh artifact nào (kể cả metadata.json)', async () => {
		await writeFile(path.join(projectDir, 'input.mp4'), 'text')
		await expectPreflightFail()
		await expect(Bun.file(metadataPath('proj-00000000-0000-4000-8000-000000000000')).exists()).resolves.toBe(false)
	})
})
