// Integration thật trên sample video (ticket 02 mục 4/5): demux + separate
// chạy thật qua executor với ffmpeg/ffprobe/uvx demucs trên PATH.
//
// Gate:
// - demux-on-sample: chỉ chạy khi sample tồn tại (đường dẫn máy dev — máy khác
//   không có file → skip, suite vẫn xanh).
// - separate-on-sample: CPU inference vài phút — chỉ chạy khi env
//   HYPERCUT_REAL_SEPARATE=1 (chạy chủ động khi verify ticket; mặc định skip).
// - mux-on-sample (ticket 08): encode video thật vài chục giây + demucs +
//   Piper — chỉ chạy khi env HYPERCUT_REAL_MUX=1 (mặc định skip).
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, type ResolvedProjectConfig } from '@api/config/global-config'
import {
	backgroundWavPath,
	metadataPath,
	mutedMp4Path,
	originalWavPath,
	subMp4Path,
	transcriptPath,
	dubMp4Path,
	dubVocalFittedPath,
	vocalWavPath,
	viSrtPath,
	writeSubtitles,
	writeViSrt
} from '@api/pipeline/artifacts'
import type { StageContext } from '@api/pipeline/engine'
import type { StageId } from '@api/pipeline/graph'
import type { MetadataFile, SubtitlesFile, Transcript } from '@api/pipeline/types'
import { demuxStage, probeMediaJson } from '@api/pipeline/stages/demux'
import { separateStage } from '@api/pipeline/stages/separate'
import { dubPlanStage } from '@api/pipeline/stages/dub-plan'
import { dubTtsStage } from '@api/pipeline/stages/dub-tts'
import { dubFitStage } from '@api/pipeline/stages/dub-fit'
import { muxSubStage } from '@api/pipeline/stages/mux-sub'
import { muxDubStage } from '@api/pipeline/stages/mux-dub'
import { runSpawn } from '@api/pipeline/spawn'

// Sample video 60s h264/aac 44.1kHz stereo (zh) — map Notes effort pipeline-backend
const SAMPLE_PATH = '/Users/lucle/code/08-money-farmer/hypers/creator/data/uploads/4/creator-test-sample.mp4'
const RUN_SEPARATE_REAL = process.env.HYPERCUT_REAL_SEPARATE === '1'
const RUN_MUX_REAL = process.env.HYPERCUT_REAL_MUX === '1'

// Voice vi thật đã cache máy dev (ticket 07) — dub chain thật cho mux_dub
const PIPER_VOICE = 'hub:doanhdoanh-vietnamese-vi-nmh19xx'

const hasSample = await Bun.file(SAMPLE_PATH).exists()

const PROJECT_ID = 'proj-00000000-0000-4000-8000-000000000000'

const CONFIG_STUB = {
	sourceLanguage: 'zh',
	targetLanguage: 'vi',
	providerName: null,
	provider: null,
	voice: 'test-voice',
	stylePrompt: null,
	outputs: { subtitles: true, dub: true },
	volumeVocal: 1,
	backgroundVolume: 0.25
} as ResolvedProjectConfig

// mux verify dùng voice vi thật cho dub chain (dub_tts Piper)
const CONFIG_MUX_STUB = { ...CONFIG_STUB, voice: PIPER_VOICE } as ResolvedProjectConfig

interface CtxRecorder {
	ctx: StageContext
	phases: string[]
	logs: string[]
	progress: number[]
}

let tempDir: string
let projectDir: string

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-real-'))
	process.env.PROJECTS_DIR = tempDir
	projectDir = path.join(tempDir, PROJECT_ID)
	await mkdir(projectDir, { recursive: true })
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

function makeCtx(): CtxRecorder {
	const phases: string[] = []
	const logs: string[] = []
	const progress: number[] = []
	const ctx: StageContext = {
		projectId: PROJECT_ID,
		stageId: 'demux', // separate test override field trước khi dùng
		projectDir,
		global: structuredClone(DEFAULT_GLOBAL_CONFIG),
		config: CONFIG_STUB,
		publishLog: (line) => logs.push(line),
		publishProgress: (p) => progress.push(p),
		setPhase: async (p) => {
			phases.push(p)
		},
		setPid: async () => {}
	}
	return { ctx, phases, logs, progress }
}

async function copySampleAsInput(): Promise<void> {
	await Bun.write(path.join(projectDir, 'input.mp4'), Bun.file(SAMPLE_PATH))
}

describe.skipIf(!hasSample)('real sample — demux integration thật', () => {
	test('sample 60s → 3 artifacts đúng shape + progress 0→100 + logs', async () => {
		await copySampleAsInput()
		const { ctx, phases, logs, progress } = makeCtx()
		await demuxStage.run(ctx)

		expect(phases).toEqual(['preflight', 'probe', 'extract'])

		// metadata.json đúng shape chốt cứng — giá trị khớp ffprobe sample
		// (h264 854x480 30fps yuv420p; aac 44100 2ch streamIndex 0; ~60s)
		const meta = (await Bun.file(metadataPath(PROJECT_ID)).json()) as MetadataFile
		expect(meta.input.filename).toBe('input.mp4')
		expect(meta.input.container).toBe('mp4')
		expect(meta.input.sizeBytes).toBe(Bun.file(SAMPLE_PATH).size)
		expect(meta.duration).toBeGreaterThan(59)
		expect(meta.duration).toBeLessThan(61)
		expect(meta.video).toEqual({ codec: 'h264', width: 854, height: 480, fps: 30, pixFmt: 'yuv420p' })
		expect(meta.audio).toEqual({ codec: 'aac', sampleRate: 44100, channels: 2, streamIndex: 0 })

		// original.wav: pcm_s16le 44100 2ch giữ nguồn
		const wav = await probeMediaJson(originalWavPath(PROJECT_ID))
		expect(wav.exitCode).toBe(0)
		expect(wav.json?.streams?.[0]).toMatchObject({ codec_name: 'pcm_s16le', sample_rate: '44100', channels: 2 })

		// muted.mp4: chỉ video h264 (copy — không re-encode)
		const muted = await probeMediaJson(mutedMp4Path(PROJECT_ID))
		expect(muted.exitCode).toBe(0)
		expect(muted.json?.streams?.map((s) => s.codec_type)).toEqual(['video'])
		expect(muted.json?.streams?.[0]?.codec_name).toBe('h264')

		// events: progress chảy 0→100 integer (ffmpeg -progress), logs từ stderr.
		// Sample 60s extract rất nhanh — ít block progress là bình thường; files
		// dài (4h) mới thấy chuỗi 0→100 dày.
		expect(progress.length).toBeGreaterThanOrEqual(1)
		expect(progress[progress.length - 1]).toBe(100)
		for (const p of progress) expect(Number.isInteger(p)).toBe(true)
		expect(logs.length).toBeGreaterThan(0)
	}, 120_000)
})

describe.skipIf(!hasSample || !RUN_SEPARATE_REAL)('real sample — separate integration thật (CPU inference)', () => {
	test('uvx demucs thật → 2 stems chuẩn 44.1/2ch/s16le', async () => {
		await copySampleAsInput()
		const demuxRecorder = makeCtx()
		await demuxStage.run(demuxRecorder.ctx)

		const { ctx, phases, logs } = makeCtx()
		ctx.stageId = 'separate'
		await separateStage.run(ctx)

		expect(phases).toEqual(['load', 'infer', 'normalize'])
		for (const [name, p] of [
			['vocal.wav', vocalWavPath(PROJECT_ID)],
			['background.wav', backgroundWavPath(PROJECT_ID)]
		] as const) {
			await expect(Bun.file(p).exists()).resolves.toBe(true)
			const probe = await probeMediaJson(p)
			expect(probe.exitCode).toBe(0)
			// chốt cứng §4.2: 44.1 kHz stereo PCM s16le bất kể nguồn/tool
			expect(probe.json?.streams?.[0]).toMatchObject({
				codec_name: 'pcm_s16le',
				sample_rate: '44100',
				channels: 2
			})
			// non-empty — stem có dữ liệu thật (không file 0 byte)
			expect(Bun.file(p).size).toBeGreaterThan(1_000_000) // 60s stereo s16 ≈ 10.6 MB
			expect(name).toBeDefined()
		}
		// log demucs chảy qua bus
		expect(logs.some((l) => l.includes('separate: device='))).toBe(true)
		// temp .demucs dọn sạch
		await expect(Bun.file(path.join(projectDir, '.demucs')).exists()).resolves.toBe(false)
	}, 900_000)
})

// ── mux_sub + mux_dub trên artifacts thật (ticket 08 mục 6) ─────────────────
// Chain: demux + separate THẬT (ffmpeg/demucs) → subtitles/transcript fixture
// tay đúng shape (§4.3/§4.6 — LLM chain không thuộc verify mux) → dub chain
// THẬT (dub_plan pure + dub_tts Piper + dub_fit ffmpeg) → mux_sub → mux_dub
// CẢ 2 combo outputs.subtitles. Encode video thật — CHẬM (từng chục giây).
describe.skipIf(!hasSample || !RUN_MUX_REAL)('real sample — mux_sub + mux_dub integration thật (encode chậm)', () => {
	// transcript/subtitles fixture tay — window speech [1,5] và [6,10] (sample 60s
	// có tiếng nói/pháo nhạc thật); text vi ngắn để estDur < window (không flag)
	async function seedSubtitlesAndDubFixtures(duration: number): Promise<void> {
		const transcript: Transcript = {
			language: 'zh',
			duration,
			segments: [
				{
					id: 'seg-001',
					start: 1.0,
					end: 5.0,
					text: '大家好',
					speakerId: null,
					words: [{ text: '大家好', start: 1.0, end: 5.0, punctuation: '', confidence: null }]
				},
				{
					id: 'seg-002',
					start: 6.0,
					end: 10.0,
					text: '欢迎观看',
					speakerId: null,
					words: [{ text: '欢迎观看', start: 6.0, end: 10.0, punctuation: '', confidence: null }]
				}
			]
		}
		await Bun.write(transcriptPath(PROJECT_ID), JSON.stringify(transcript, null, 2))

		const subtitles: SubtitlesFile = {
			segments: [
				{ id: 'seg-001', textFinal: 'Xin chào mọi người.', timeBudget: 4.0 },
				{ id: 'seg-002', textFinal: 'Chào mừng các bạn xem video này.', timeBudget: 4.0 }
			],
			cues: [
				{
					id: 'cue-001',
					segmentId: 'seg-001',
					text: 'Xin chào mọi người.',
					lines: ['Xin chào mọi người.'],
					start: 1.0,
					end: 5.0,
					cps: 4.75,
					flags: []
				},
				{
					id: 'cue-002',
					segmentId: 'seg-002',
					text: 'Chào mừng các bạn xem video này.',
					lines: ['Chào mừng các bạn', 'xem video này.'],
					start: 6.0,
					end: 10.0,
					cps: 8.0,
					flags: []
				}
			]
		}
		await writeSubtitles(PROJECT_ID, subtitles)
		// vi.srt — derivation (serialize_vi_srt sẽ sinh từ cues approved); fixture
		// tay đúng shape UTF-8 + CRLF, khớp cue ở trên
		await writeViSrt(
			PROJECT_ID,
			[
				'1',
				'00:00:01,000 --> 00:00:05,000',
				'Xin chào mọi người.',
				'',
				'2',
				'00:00:06,000 --> 00:00:10,000',
				'Chào mừng các bạn',
				'xem video này.',
				''
			].join('\r\n')
		)
	}

	async function runStage(stage: StageId, config: ResolvedProjectConfig): Promise<{ phases: string[]; logs: string[]; progress: number[] }> {
		const phases: string[] = []
		const logs: string[] = []
		const progress: number[] = []
		const ctx: StageContext = {
			projectId: PROJECT_ID,
			stageId: stage,
			projectDir,
			global: structuredClone(DEFAULT_GLOBAL_CONFIG),
			config,
			publishLog: (line) => logs.push(line),
			publishProgress: (p) => progress.push(p),
			setPhase: async (p) => {
				phases.push(p)
			},
			setPid: async () => {}
		}
		if (stage === 'demux') await demuxStage.run(ctx)
		else if (stage === 'separate') await separateStage.run(ctx)
		else if (stage === 'dub_plan') await dubPlanStage.run(ctx)
		else if (stage === 'dub_tts') await dubTtsStage.run(ctx)
		else if (stage === 'dub_fit') await dubFitStage.run(ctx)
		else if (stage === 'mux_sub') await muxSubStage.run(ctx)
		else if (stage === 'mux_dub') await muxDubStage.run(ctx)
		else throw new Error(`stage ${stage} không thuộc verify này`)
		return { phases, logs, progress }
	}

	test('mux_sub + mux_dub cả 2 combos trên artifacts thật (60s)', async () => {
		await copySampleAsInput()
		// ── Upstream thật: demux → separate (đúng artifacts tickets 02) ─────────
		const demuxRes = await runStage('demux', CONFIG_MUX_STUB)
		expect(demuxRes.phases).toEqual(['preflight', 'probe', 'extract'])
		const sepRes = await runStage('separate', CONFIG_MUX_STUB)
		expect(sepRes.phases).toEqual(['load', 'infer', 'normalize'])

		const meta = (await Bun.file(metadataPath(PROJECT_ID)).json()) as MetadataFile
		await seedSubtitlesAndDubFixtures(meta.duration)

		// ── Dub chain thật: dub_plan → dub_tts (Piper) → dub_fit ────────────────
		expect((await runStage('dub_plan', CONFIG_MUX_STUB)).phases).toEqual(['plan'])
		const ttsRes = await runStage('dub_tts', CONFIG_MUX_STUB)
		expect(ttsRes.phases).toEqual(['synthesize'])
		expect((await runStage('dub_fit', CONFIG_MUX_STUB)).phases).toEqual(['fit'])
		// vocal-fitted full-length bằng duration video (§4.10)
		const fittedProbe = await probeMediaJson(dubVocalFittedPath(PROJECT_ID))
		expect(fittedProbe.exitCode).toBe(0)
		expect(parseFloat(fittedProbe.json?.streams?.[0]?.duration ?? '0')).toBeCloseTo(meta.duration, 0)

		// ── mux_sub thật ─────────────────────────────────────────────────────────
		const muxSubRes = await runStage('mux_sub', CONFIG_MUX_STUB)
		expect(muxSubRes.phases).toEqual(['encode'])
		expect(muxSubRes.progress[muxSubRes.progress.length - 1]).toBe(100)
		const subProbe = await probeMediaJson(subMp4Path(PROJECT_ID))
		expect(subProbe.exitCode).toBe(0)
		const subStreams = subProbe.json?.streams ?? []
		expect(subStreams[0]).toMatchObject({ codec_name: 'h264', codec_type: 'video', width: 854, height: 480, pix_fmt: 'yuv420p' })
		// fps nguồn giữ (30 — literal sample)
		expect(subStreams[0]?.avg_frame_rate).toBe('30/1')
		// audio AAC LC 192k 48k stereo (resample từ original.wav 44.1k)
		expect(subStreams[1]).toMatchObject({ codec_name: 'aac', codec_type: 'audio', sample_rate: '48000', channels: 2 })
		expect(subStreams[1]?.profile).toBe('LC')
		expect(parseFloat(subProbe.json?.format?.duration ?? '0')).toBeCloseTo(meta.duration, 0)
		// +faststart: moov trước mdat
		const subHead = Buffer.from(await Bun.file(subMp4Path(PROJECT_ID)).slice(0, 256 * 1024).arrayBuffer())
		const moov = subHead.indexOf('moov')
		const mdat = subHead.indexOf('mdat')
		expect(moov).toBeGreaterThan(0)
		if (mdat > 0) expect(moov).toBeLessThan(mdat)

		// ── mux_dub combo ON (outputs.subtitles=true) — -c:v copy từ sub.mp4 ────
		const dubOnRes = await runStage('mux_dub', CONFIG_MUX_STUB)
		expect(dubOnRes.phases).toEqual(['measure', 'encode'])
		expect(dubOnRes.logs.some((l) => l.includes(`from '${subMp4Path(PROJECT_ID)}'`))).toBe(true)
		expect(dubOnRes.progress[dubOnRes.progress.length - 1]).toBe(100)
		const dubOnProbe = await probeMediaJson(dubMp4Path(PROJECT_ID))
		expect(dubOnProbe.exitCode).toBe(0)
		expect(dubOnProbe.json?.streams?.[0]).toMatchObject({ codec_name: 'h264', codec_type: 'video', width: 854, height: 480 })
		expect(dubOnProbe.json?.streams?.[1]).toMatchObject({ codec_name: 'aac', codec_type: 'audio', sample_rate: '48000', channels: 2, profile: 'LC' })
		expect(parseFloat(dubOnProbe.json?.format?.duration ?? '0')).toBeCloseTo(meta.duration, 0)
		// KHÔNG dub/mix.wav (§4.11)
		expect(await Bun.file(path.join(projectDir, 'dub', 'mix.wav')).exists()).toBe(false)

		// ── mux_dub combo OFF (outputs.subtitles=false) — tự burn muted.mp4 ─────
		const configOff = { ...CONFIG_MUX_STUB, outputs: { subtitles: false, dub: true } } as ResolvedProjectConfig
		const dubOffRes = await runStage('mux_dub', configOff)
		expect(dubOffRes.phases).toEqual(['measure', 'encode'])
		expect(dubOffRes.logs.some((l) => l.includes(`from '${mutedMp4Path(PROJECT_ID)}'`))).toBe(true)
		expect(dubOffRes.logs.some((l) => l.includes(`from '${subMp4Path(PROJECT_ID)}'`))).toBe(false)
		const dubOffProbe = await probeMediaJson(dubMp4Path(PROJECT_ID))
		expect(dubOffProbe.exitCode).toBe(0)
		expect(dubOffProbe.json?.streams?.[0]).toMatchObject({ codec_name: 'h264', width: 854, height: 480, pix_fmt: 'yuv420p', avg_frame_rate: '30/1' })
		expect(dubOffProbe.json?.streams?.[1]).toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 })

		// burn-in thật (combo OFF): frame @3s trong cue-001 khác frame muted.mp4
		const png = (src: string, dst: string) =>
			runSpawn('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-ss', '3', '-i', src, '-map', '0:v:0', '-frames:v', '1', '-c:v', 'png', dst])
		await png(dubMp4Path(PROJECT_ID), path.join(tempDir, 'dub-off.png'))
		await png(mutedMp4Path(PROJECT_ID), path.join(tempDir, 'muted.png'))
		const dubPng = await Bun.file(path.join(tempDir, 'dub-off.png')).arrayBuffer()
		const mutedPng = await Bun.file(path.join(tempDir, 'muted.png')).arrayBuffer()
		expect(Buffer.from(dubPng).equals(Buffer.from(mutedPng))).toBe(false)
	}, 600_000)
})
