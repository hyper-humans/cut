// Tests mux_dub (ticket 08 — spec pipeline-step-spec §4.11): phases
// measure | encode. measure: loudnorm I=-16 TP=-1.5 LRA=11 print_format=json
// trên dub/vocal-fitted.wav (audio-only, null muxer) → parse measured; invalid
// (file câm — -inf) → cờ fallback 1-pass dynamic. encode: video theo combo
// outputs.subtitles (ON → -c:v copy từ sub.mp4; OFF → tự burn muted.mp4 +
// vi.srt đúng params mux_sub), audio filter_complex golden: aresample 48k →
// loudnorm (linear measured | dynamic fallback) → volume sau loudnorm → amix
// normalize=0 → alimiter -1 dBFS level=disabled → AAC LC 192k 48k stereo
// +faststart. KHÔNG dub/mix.wav. Encode fail → measured vào detail. Executor
// đọc dub/plan.json + dub/fit-report.json để duck background theo vùng unit
// phát (dub-quality 09 — trong vùng = backgroundVolume, ngoài vùng = full).
// Executor chạy FFMPEG THẬT trên fixtures nhỏ.
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProjectConfig, type SubtitleStyle } from '@api/config/global-config'
	import {
		backgroundWavPath,
		dubMp4Path,
		dubVocalFittedPath,
		metadataPath,
		mutedMp4Path,
		readDubFitReport,
		subMp4Path,
		viSrtPath,
		vocalWavPath,
		writeDubFitReport
	} from '@api/pipeline/artifacts'
import { buildDuckVolumeExpr } from '@api/pipeline/pure/dub-fit'
import { runSpawn } from '@api/pipeline/spawn'
import { probeMediaJson } from '@api/pipeline/stages/demux'
import { balanceGainDbOf, buildMixFilterComplex, buildMuxDubArgs, muxDubStage, parseLoudnormMeasurements, type LoudnormMeasured } from '@api/pipeline/stages/mux-dub'
import { buildBackdropFilterChain } from '@api/pipeline/stages/mux-sub'
import { makeSineWav } from '@api/__tests__/pipeline/wav-fixture.test-helper'
import type { StageContext } from '@api/pipeline/engine'
import type { DubFitReport, MetadataFile } from '@api/pipeline/types'

// ── Fixtures + helpers ───────────────────────────────────────────────────────

const STYLE: SubtitleStyle = { ...DEFAULT_GLOBAL_CONFIG.subtitles.style }

const SRT_CONTENT = '1\r\n00:00:00,000 --> 00:00:01,900\r\nXin chào thế giới\r\n'

const PROJECT_ID = '66666666-6666-6666-8666-666666666666'

const METADATA: MetadataFile = {
	input: { filename: 'input.mp4', sizeBytes: 1, container: 'mp4' },
	duration: 2,
	video: { codec: 'h264', width: 128, height: 96, fps: 25, pixFmt: 'yuv420p' },
	audio: { codec: 'aac', sampleRate: 44100, channels: 2, streamIndex: 0 }
}

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
function makeConfig(outputs: { subtitles: boolean; dub: boolean }): ResolvedProjectConfig {
	return {
		...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
		voice: 'test-voice',
		outputs
	}
}

// stderr THẬT của ffmpeg 9.1 loudnorm measure (chụp tay từ lần chạy thật —
// nguồn truth độc lập cho golden parse)
const MEASURE_STDERR_FIXTURE = [
	'[aist#0:0/pcm_s16le @ 0x84103c180] Guessed Channel Layout: mono',
	"Input #0, wav, from 'voc.wav':",
	'  Duration: 00:00:01.00, bitrate: 706 kb/s',
	'Stream mapping:',
	'  Stream #0:0 -> #0:0 (pcm_s16le (native) -> pcm_s16le (native))',
	'[Parsed_loudnorm_0 @ 0x841074b40] ',
	'{',
	'\t"input_i" : "-21.75",',
	'\t"input_tp" : "-18.06",',
	'\t"input_lra" : "0.00",',
	'\t"input_thresh" : "-31.75",',
	'\t"output_i" : "-16.05",',
	'\t"output_tp" : "-12.31",',
	'\t"output_lra" : "0.00",',
	'\t"output_thresh" : "-26.05",',
	'\t"normalization_type" : "linear",',
	'\t"target_offset" : "0.05"',
	'}',
	'[out#0/null @ 0x841074180] video:0KiB audio:375KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown',
	'size=N/A time=00:00:01.00 bitrate=N/A speed= 181x elapsed=0:00:00.00'
].join('\n')

const MEASURED: LoudnormMeasured = {
	inputI: '-21.75',
	inputTp: '-18.06',
	inputLra: '0.00',
	inputThresh: '-31.75',
	targetOffset: '0.05'
}

// dub/fit-report.json — nguồn DUY NHẤT vùng duck background (dub-rhythm 03,
// dub-quality 09): placed line interval [0.3, 1.2] → bg full ngoài vùng,
// ×backgroundVolume trong vùng.
const FIT_REPORT: DubFitReport = {
	units: [
		{
			unitId: 'u-001',
			chunkIndex: 0,
			speed: 1,
			fast: false,
			flags: [],
			lines: [{ cueId: 'cue-001', start: 0.3, end: 1.2, realDur: 0.9, fittedDur: 0.9, truncated: false, driftOver: false }]
		}
	]
}

let tempDir = ''
let phases: string[]
let logs: string[]
let progress: number[]
let config: ResolvedProjectConfig

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-muxdub-'))
	process.env.PROJECTS_DIR = tempDir
	await mkdir(path.join(tempDir, PROJECT_ID), { recursive: true })
	phases = []
	logs = []
	progress = []
	config = makeConfig({ subtitles: true, dub: true })
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

function makeCtx(): StageContext {
	return {
		projectId: PROJECT_ID,
		stageId: 'mux_dub',
		projectDir: path.join(tempDir, PROJECT_ID),
		global: structuredClone(DEFAULT_GLOBAL_CONFIG),
		config,
		publishLog: (l) => logs.push(l),
		publishProgress: (p) => progress.push(p),
		setPhase: async (p) => {
			phases.push(p)
		},
		setPid: async () => {}
	}
}

async function genVideoFixture(relPath: string): Promise<void> {
	const res = await runSpawn('ffmpeg', [
		'-hide_banner', '-nostdin', '-nostats', '-y',
		'-f', 'lavfi', '-i', 'testsrc=duration=2:size=128x96:rate=25',
		'-c:v', 'libx264', '-crf', '30', '-pix_fmt', 'yuv420p', '-an',
		path.join(tempDir, PROJECT_ID, relPath)
	])
	if (res.exitCode !== 0) throw new Error(`fixture ${relPath} gen fail`)
}

async function seedDubInputs(opts: { vocalAmplitude?: number; silenceVocal?: boolean } = {}): Promise<void> {
	await genVideoFixture('muted.mp4')
	await genVideoFixture('sub.mp4')
	await Bun.write(viSrtPath(PROJECT_ID), SRT_CONTENT)
	await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(METADATA))
	await writeDubFitReport(PROJECT_ID, FIT_REPORT)
	// vocal-fitted: mono s16le 44.1k (đúng shape §4.10) — amplitude nhỏ để loudnorm
	// linear phải boost; digital silence (amplitude 0) → measured -inf → fallback
	const amp = opts.silenceVocal ? 0 : (opts.vocalAmplitude ?? 0.01)
	await Bun.write(dubVocalFittedPath(PROJECT_ID), makeSineWav({ sampleRate: 44100, channels: 1, seconds: 2, frequency: 440, amplitude: amp }))
	// background: stereo s16le 44.1k (đúng shape §4.2)
	await Bun.write(backgroundWavPath(PROJECT_ID), makeSineWav({ sampleRate: 44100, channels: 2, seconds: 2, frequency: 200, amplitude: 0.05 }))
}

// Đo integrated loudness của audio trong file output (loudnorm measure 1 pass)
async function integratedLoudnessOf(absPath: string): Promise<number | null> {
	const res = await runSpawn('ffmpeg', [
		'-hide_banner', '-nostdin', '-nostats', '-y',
		'-i', absPath, '-map', '0:a:0',
		'-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json',
		'-f', 'null', '-'
	], { captureStderr: true })
	if (res.exitCode !== 0) return null
	const m = parseLoudnormMeasurements(res.stderrFull ?? '')
	return m ? Number(m.inputI) : null
}

// ── parseLoudnormMeasurements ────────────────────────────────────────────────

describe('parseLoudnormMeasurements — parse khối JSON trong stderr thật', () => {
	test('stderr ffmpeg thật → measured (raw strings passthrough)', () => {
		expect(parseLoudnormMeasurements(MEASURE_STDERR_FIXTURE)).toEqual(MEASURED)
	})

	test('file câm: input_i/-tp -inf + target_offset inf → null (fallback)', () => {
		const silent = MEASURE_STDERR_FIXTURE
			.replace('"input_i" : "-21.75"', '"input_i" : "-inf"')
			.replace('"input_tp" : "-18.06"', '"input_tp" : "-inf"')
			.replace('"target_offset" : "0.05"', '"target_offset" : "inf"')
		expect(parseLoudnormMeasurements(silent)).toBeNull()
	})

	test('thiếu key / JSON hỏng / không có khối → null', () => {
		expect(parseLoudnormMeasurements('no json here')).toBeNull()
		expect(
			parseLoudnormMeasurements('{\n\t"input_i" : "-21.75"\n}') // thiếu 4 key còn lại
		).toBeNull()
		expect(parseLoudnormMeasurements('{ broken json')).toBeNull()
		expect(parseLoudnormMeasurements('')).toBeNull()
	})

	test('giá trị non-numeric → null', () => {
		const bad = MEASURE_STDERR_FIXTURE.replace('"input_lra" : "0.00"', '"input_lra" : "N/A"')
		expect(parseLoudnormMeasurements(bad)).toBeNull()
	})
})

// ── buildMixFilterComplex — golden 3 biến thể ────────────────────────────────

describe('buildMixFilterComplex — golden (linear measured | fallback dynamic | bg duck + balance)', () => {
	test('measured → loudnorm linear với measured values, volume SAU loudnorm', () => {
		expect(
			buildMixFilterComplex({ measured: MEASURED, volumeVocal: 1, backgroundVolume: 0.25, bgBalanceGainDb: -3, bgDuckExpr: null })
		).toBe(
			'[1:a]aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=-21.75:measured_TP=-18.06:measured_LRA=0.00:measured_thresh=-31.75:offset=0.05:linear=true,aresample=48000,volume=1[voc];' +
				'[2:a]aresample=48000,volume=-3dB,volume=0.25[bg];' +
				'[voc][bg]amix=inputs=2:normalize=0,alimiter=limit=0.8912509381337456:level=disabled[aout]'
		)
	})

	test('measured null → fallback 1-pass dynamic (không measured_*/linear)', () => {
		expect(
			buildMixFilterComplex({ measured: null, volumeVocal: 1.5, backgroundVolume: 0.4, bgBalanceGainDb: 0, bgDuckExpr: null })
		).toBe(
			'[1:a]aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,volume=1.5[voc];' +
				'[2:a]aresample=48000,volume=0dB,volume=0.4[bg];' +
				'[voc][bg]amix=inputs=2:normalize=0,alimiter=limit=0.8912509381337456:level=disabled[aout]'
		)
	})

	test('bgDuckExpr → volume expression thay static volume (duck theo vùng — dub-quality 09)', () => {
		const expr = buildDuckVolumeExpr([{ start: 0.3, end: 1.2 }], 0.25)
		expect(
			buildMixFilterComplex({ measured: MEASURED, volumeVocal: 1, backgroundVolume: 0.25, bgBalanceGainDb: -3, bgDuckExpr: expr })
		).toBe(
			'[1:a]aresample=48000,loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=-21.75:measured_TP=-18.06:measured_LRA=0.00:measured_thresh=-31.75:offset=0.05:linear=true,aresample=48000,volume=1[voc];' +
				"[2:a]aresample=48000,volume=-3dB,volume='1-(1-0.25)*min(1,clip((t-0.25)/0.05,0,1)*clip((1.25-t)/0.05,0,1))':eval=frame[bg];" +
				'[voc][bg]amix=inputs=2:normalize=0,alimiter=limit=0.8912509381337456:level=disabled[aout]'
		)
	})

	test('alimiter -1 dBFS level=disabled: limit = 10^(-1/20) = 0.8912509381337456', () => {
		const f = buildMixFilterComplex({ measured: null, volumeVocal: 1, backgroundVolume: 0.25, bgBalanceGainDb: 0, bgDuckExpr: null })
		expect(f).toContain('alimiter=limit=0.8912509381337456:level=disabled')
		expect(f).toContain('amix=inputs=2:normalize=0')
	})
})

// ── balanceGainDbOf — cân bằng background theo vocal (dub-quality 10) ────────

describe('balanceGainDbOf — gain = LOUDNORM_I − measured vocal, clamp ±12, thiếu đo → 0', () => {
	test('vocal −13.0 → gain −3 (đúng offset loudnorm áp lên vocal — giữ tỉ lệ nguồn)', () => {
		expect(balanceGainDbOf('-13.0', '-17.6')).toBe(-3)
	})

	test('vocal không đo được (fallback dynamic) → 0; background không đo được → 0', () => {
		expect(balanceGainDbOf(null, '-17.6')).toBe(0)
		expect(balanceGainDbOf('-13.0', null)).toBe(0)
		expect(balanceGainDbOf(null, null)).toBe(0)
	})

	test('clamp ±12 dB — measured bất thường vẫn an toàn', () => {
		expect(balanceGainDbOf('-40.0', '-10.0')).toBe(12) // −16−(−40) = +24 → +12
		expect(balanceGainDbOf('-1.0', '-10.0')).toBe(-12) // −16−(−1) = −15 → −12
	})

	test('làm tròn 3 chữ số thập phân', () => {
		expect(balanceGainDbOf('-13.0014', '-17.6')).toBe(-2.999)
	})
})

// ── buildMuxDubArgs — golden 2 combos ────────────────────────────────────────

describe('buildMuxDubArgs — golden combo outputs.subtitles ON/OFF', () => {
	const mix = buildMixFilterComplex({ measured: MEASURED, volumeVocal: 1, backgroundVolume: 0.25, bgBalanceGainDb: -3, bgDuckExpr: null })

	test('combo ON: -c:v copy từ sub.mp4 — KHÔNG -vf, không re-encode', () => {
		expect(
			buildMuxDubArgs({
				videoSourcePath: '/p/sub.mp4',
				vocalPath: '/p/dub/vocal-fitted.wav',
				backgroundPath: '/p/background.wav',
				srtName: null, // burn đã nằm trong sub.mp4
				style: STYLE,
				mixFilter: mix,
				outPath: '/p/dub.mp4'
			})
		).toEqual([
			'-y',
			'-i', '/p/sub.mp4',
			'-i', '/p/dub/vocal-fitted.wav',
			'-i', '/p/background.wav',
			'-map', '0:v:0',
			'-map', '[aout]',
			'-filter_complex', mix,
			'-c:v', 'copy',
			'-movflags', '+faststart',
			'-c:a', 'aac',
			'-profile:a', 'aac_low',
			'-b:a', '192k',
			'-ar', '48000',
			'-ac', '2',
			'-progress', 'pipe:1',
			'/p/dub.mp4'
		])
	})

	test('combo OFF: tự burn muted.mp4 + vi.srt đúng params mux_sub (libx264 CRF18 medium yuv420p)', () => {
		const args = buildMuxDubArgs({
			videoSourcePath: '/p/muted.mp4',
			vocalPath: '/p/dub/vocal-fitted.wav',
			backgroundPath: '/p/background.wav',
			srtName: 'vi.srt',
			style: { ...STYLE, backdropBlur: 0 },
			mixFilter: mix,
			outPath: '/p/dub.mp4'
		})
		expect(args).toEqual([
			'-y',
			'-i', '/p/muted.mp4',
			'-i', '/p/dub/vocal-fitted.wav',
			'-i', '/p/background.wav',
			'-map', '0:v:0',
			'-map', '[aout]',
			'-vf',
			"subtitles=vi.srt:force_style='FontSize=17,Outline=1,Blur=1,MarginL=4,MarginR=4,MarginV=4,Alignment=2,Shadow=0,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000'",
			'-c:v', 'libx264',
			'-crf', '18',
			'-preset', 'medium',
			'-pix_fmt', 'yuv420p',
			'-filter_complex', mix,
			'-movflags', '+faststart',
			'-c:a', 'aac',
			'-profile:a', 'aac_low',
			'-b:a', '192k',
			'-ar', '48000',
			'-ac', '2',
			'-progress', 'pipe:1',
			'/p/dub.mp4'
		])
	})

	test('combo OFF + backdrop blur bật: video chain gộp filter_complex với audio mix, map [vout] + [aout]', () => {
		const args = buildMuxDubArgs({
			videoSourcePath: '/p/muted.mp4',
			vocalPath: '/p/dub/vocal-fitted.wav',
			backgroundPath: '/p/background.wav',
			srtName: 'vi.srt',
			style: STYLE, // backdropBlur 12 (default)
			mixFilter: mix,
			outPath: '/p/dub.mp4'
		})
		expect(args).toEqual([
			'-y',
			'-i', '/p/muted.mp4',
			'-i', '/p/dub/vocal-fitted.wav',
			'-i', '/p/background.wav',
			'-filter_complex', `${buildBackdropFilterChain('vi.srt', STYLE)};${mix}`,
			'-map', '[vout]',
			'-map', '[aout]',
			'-c:v', 'libx264',
			'-crf', '18',
			'-preset', 'medium',
			'-pix_fmt', 'yuv420p',
			'-movflags', '+faststart',
			'-c:a', 'aac',
			'-profile:a', 'aac_low',
			'-b:a', '192k',
			'-ar', '48000',
			'-ac', '2',
			'-progress', 'pipe:1',
			'/p/dub.mp4'
		])
	})
})

// ── Executor — ffmpeg thật ───────────────────────────────────────────────────

describe('mux_dub executor (ffmpeg thật)', () => {
	test('combo ON: measure → encode — video copy từ sub.mp4, mix loudnorm về -16 LUFS, AAC LC 48k stereo', async () => {
		await seedDubInputs()
		await muxDubStage.run(makeCtx())

		expect(phases).toEqual(['measure', 'encode'])

		// input 0 là sub.mp4 (combo ON — nhìn qua log stderr ffmpeg 'Input #0 ... from')
		expect(logs.some((l) => l.includes(`from '${subMp4Path(PROJECT_ID)}'`))).toBe(true)

		const probe = await probeMediaJson(dubMp4Path(PROJECT_ID))
		expect(probe.exitCode).toBe(0)
		const streams = probe.json?.streams ?? []
		expect(streams).toHaveLength(2)
		expect(streams[0]).toMatchObject({ codec_name: 'h264', codec_type: 'video' })
		expect(streams[1]).toMatchObject({ codec_name: 'aac', codec_type: 'audio', sample_rate: '48000', channels: 2, profile: 'LC' })
		const duration = parseFloat(probe.json?.format?.duration ?? '0')
		expect(duration).toBeCloseTo(2, 0)

		// mix nghe được: vocal (amplitude 0.01, measured ≈ -44 LUFS) được loudnorm
		// linear boost về target → integrated loudness đầu ra quanh -16 ± 3 LUFS
		const lufs = await integratedLoudnessOf(dubMp4Path(PROJECT_ID))
		expect(lufs).not.toBeNull()
		expect(lufs!).toBeGreaterThan(-19)
		expect(lufs!).toBeLessThan(-13)

		// progress + log
		expect(progress.length).toBeGreaterThanOrEqual(1)
		expect(progress[progress.length - 1]).toBe(100)
		expect(logs.length).toBeGreaterThan(0)

		// KHÔNG dub/mix.wav (§4.11)
		expect(await Bun.file(path.join(tempDir, PROJECT_ID, 'dub', 'mix.wav')).exists()).toBe(false)
	}, 60_000)

	test('combo OFF: tự burn muted.mp4 — frame dub.mp4 có phụ đề (khác muted), params giữ fps/resolution', async () => {
		await seedDubInputs()
		config = makeConfig({ subtitles: false, dub: true })
		await muxDubStage.run(makeCtx())

		expect(phases).toEqual(['measure', 'encode'])
		// input 0 là muted.mp4 (combo OFF)
		expect(logs.some((l) => l.includes(`from '${mutedMp4Path(PROJECT_ID)}'`))).toBe(true)
		expect(logs.some((l) => l.includes(`from '${subMp4Path(PROJECT_ID)}'`))).toBe(false)

		const probe = await probeMediaJson(dubMp4Path(PROJECT_ID))
		expect(probe.exitCode).toBe(0)
		expect(probe.json?.streams?.[0]).toMatchObject({
			codec_name: 'h264',
			width: 128,
			height: 96,
			pix_fmt: 'yuv420p',
			avg_frame_rate: '25/1'
		})

		// burn-in thật: frame @0.5s của dub.mp4 khác muted.mp4 (phụ đề dưới khung)
		const png = (src: string, dst: string) =>
			runSpawn('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-ss', '0.5', '-i', src, '-map', '0:v:0', '-frames:v', '1', '-c:v', 'png', dst])
		await png(dubMp4Path(PROJECT_ID), path.join(tempDir, 'dub.png'))
		await png(mutedMp4Path(PROJECT_ID), path.join(tempDir, 'muted.png'))
		const dubPng = await Bun.file(path.join(tempDir, 'dub.png')).arrayBuffer()
		const mutedPng = await Bun.file(path.join(tempDir, 'muted.png')).arrayBuffer()
		expect(Buffer.from(dubPng).equals(Buffer.from(mutedPng))).toBe(false)
	}, 60_000)

	test('file câm → measured invalid → fallback dynamic vẫn encode được', async () => {
		await seedDubInputs({ silenceVocal: true })
		await muxDubStage.run(makeCtx())
		expect(phases).toEqual(['measure', 'encode'])
		expect(logs.some((l) => l.includes('fallback 1-pass dynamic'))).toBe(true)
		const probe = await probeMediaJson(dubMp4Path(PROJECT_ID))
		expect(probe.exitCode).toBe(0)
		expect(probe.json?.streams?.[1]).toMatchObject({ codec_name: 'aac' })
	}, 60_000)

	test('vocal-fitted thiếu → throw phase measure', async () => {
		await genVideoFixture('muted.mp4')
		await genVideoFixture('sub.mp4')
		await Bun.write(backgroundWavPath(PROJECT_ID), makeSineWav({ sampleRate: 44100, channels: 2, seconds: 2 }))
		expect(muxDubStage.run(makeCtx())).rejects.toMatchObject({ phase: 'measure' })
	})

	test('vocal-fitted rác → ffmpeg fail phase measure', async () => {
		await seedDubInputs()
		await Bun.write(dubVocalFittedPath(PROJECT_ID), 'not-a-wav')
		await expect(muxDubStage.run(makeCtx())).rejects.toMatchObject({ phase: 'measure' })
	})

	test('dub/fit-report.json thiếu → throw phase encode (duck cần vùng line — dub-rhythm 03)', async () => {
		await seedDubInputs()
		await rm(path.join(tempDir, PROJECT_ID, 'dub', 'fit-report.json'), { force: true })
		await expect(muxDubStage.run(makeCtx())).rejects.toMatchObject({ phase: 'encode' })
	})

	test('fit-report rỗng (0 unit) → không duck — static backgroundVolume (hợp lệ)', async () => {
		await seedDubInputs()
		await writeDubFitReport(PROJECT_ID, { units: [] })
		await muxDubStage.run(makeCtx())
		// expr null → static volume — encode vẫn xong, không HALT
		const probe = await probeMediaJson(dubMp4Path(PROJECT_ID))
		expect(probe.exitCode).toBe(0)
	})

	test('measure ok + encode fail (background rác) → phase encode, measured vào detail, cleanup dub.mp4', async () => {
		await seedDubInputs()
		await Bun.write(backgroundWavPath(PROJECT_ID), 'not-a-wav')

		let thrown: unknown = null
		try {
			await muxDubStage.run(makeCtx())
		} catch (e) {
			thrown = e
		}
		expect(thrown).toMatchObject({ phase: 'encode' })
		const detail = (thrown as Error & { detail?: Record<string, unknown> }).detail
		// measured ghi vào detail (spec §4.11 — fail measure ok nhưng encode fail)
		expect(detail?.measured).toEqual({
			inputI: expect.any(String),
			inputTp: expect.any(String),
			inputLra: expect.any(String),
			inputThresh: expect.any(String),
			targetOffset: expect.any(String)
		})
		expect(detail?.fallback).toBe(false)
		// không artifact nửa vời
		expect(await Bun.file(dubMp4Path(PROJECT_ID)).exists()).toBe(false)
	}, 60_000)

		test('câm + encode fail → detail.fallback true, measured null', async () => {
			await seedDubInputs({ silenceVocal: true })
			await Bun.write(backgroundWavPath(PROJECT_ID), 'not-a-wav')
			let thrown: unknown = null
			try {
				await muxDubStage.run(makeCtx())
			} catch (e) {
				thrown = e
			}
			expect(thrown).toMatchObject({ phase: 'encode' })
			expect((thrown as Error & { detail?: Record<string, unknown> }).detail?.fallback).toBe(true)
			expect((thrown as Error & { detail?: Record<string, unknown> }).detail?.measured).toBeNull()
		}, 60_000)

		test('regression dub-sync: balance background đo theo vocal.wav gốc (không đo TTS vocal-fitted)', async () => {
			// vocal.wav gốc to (amplitude 0.3 → ~-13 LUFS), TTS vocal-fitted nhỏ hơn nhiều
			// (amplitude 0.05 → ~-29 LUFS): giữ tỉ lệ separation gốc phải GIẢM background (~-3 dB),
			// KHÔNG boost background theo TTS vocal (+12 dB làm SFX nuốt tiếng dub)
			await seedDubInputs({ vocalAmplitude: 0.05 })
			await Bun.write(
				vocalWavPath(PROJECT_ID),
				makeSineWav({ sampleRate: 44100, channels: 2, seconds: 2, frequency: 440, amplitude: 0.3 })
			)
			await muxDubStage.run(makeCtx())
			const balLog = logs.find((l) => l.includes('mux_dub: background balance'))
			expect(balLog).toBeDefined()
			const m = balLog!.match(/background balance ([-\d.]+) dB/)
			expect(m).not.toBeNull()
			expect(Number(m![1])).toBeLessThan(0)
		}, 60_000)
	})
