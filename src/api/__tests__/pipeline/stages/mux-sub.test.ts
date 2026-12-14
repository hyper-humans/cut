// Tests mux_sub (ticket 08 — spec pipeline-step-spec §4.7): pure builders
// (buildForceStyle / buildSubtitlesVf / buildMuxSubArgs) golden literal — nguồn
// truth: Phụ lục A (libx264 CRF 18 preset medium yuv420p +faststart; AAC LC
// 192k 48kHz stereo) + styling cứng (alignment 2, shadow 0). Executor chạy
// FFMPEG THẬT trên fixture lavfi nhỏ: burn-in libass + audio AAC 48k stereo,
// progress -progress, cleanup partial khi fail (không artifact nửa vời).
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_GLOBAL_CONFIG, resolveProjectConfig, type ResolvedProjectConfig, type SubtitleStyle } from '@api/config/global-config'
import { metadataPath, mutedMp4Path, originalWavPath, subMp4Path, viSrtPath } from '@api/pipeline/artifacts'
import { runSpawn } from '@api/pipeline/spawn'
import { probeMediaJson } from '@api/pipeline/stages/demux'
import { buildBackdropBoxStyle, buildBackdropFilterChain, buildForceStyle, buildMuxSubArgs, buildSubtitlesVf, muxSubStage } from '@api/pipeline/stages/mux-sub'
import type { StageContext } from '@api/pipeline/engine'
import type { MetadataFile } from '@api/pipeline/types'

// ── Fixtures ─────────────────────────────────────────────────────────────────

const STYLE: SubtitleStyle = { ...DEFAULT_GLOBAL_CONFIG.subtitles.style }

// vi.srt fixture — CRLF đúng serializer (serialize_vi_srt UTF-8 + CRLF)
const SRT_CONTENT = '1\r\n00:00:00,000 --> 00:00:00,900\r\nXin chào thế giới\r\n\r\n2\r\n00:00:01,000 --> 00:00:01,900\r\nDòng hai\r\n'

const PROJECT_ID = '55555555-5555-5555-8555-555555555555'

// Fixture resolve thật (ticket 05 — sections đầy đủ từ CODE defaults)
const CONFIG: ResolvedProjectConfig = {
	...resolveProjectConfig(DEFAULT_GLOBAL_CONFIG, { config: null }),
	voice: 'test-voice'
}

const METADATA: MetadataFile = {
	input: { filename: 'input.mp4', sizeBytes: 1, container: 'mp4' },
	duration: 2,
	video: { codec: 'h264', width: 128, height: 96, fps: 25, pixFmt: 'yuv420p' },
	audio: { codec: 'aac', sampleRate: 44100, channels: 2, streamIndex: 0 }
}

let tempDir = ''
let phases: string[]
let logs: string[]
let progress: number[]

beforeEach(async () => {
	tempDir = await mkdtemp(path.join('/tmp', 'hypercut-muxsub-'))
	process.env.PROJECTS_DIR = tempDir
	await mkdir(path.join(tempDir, PROJECT_ID), { recursive: true })
	phases = []
	logs = []
	progress = []
})

afterEach(async () => {
	delete process.env.PROJECTS_DIR
	await rm(tempDir, { recursive: true, force: true })
})

function makeCtx(): StageContext {
	return {
		projectId: PROJECT_ID,
		stageId: 'mux_sub',
		projectDir: path.join(tempDir, PROJECT_ID),
		global: structuredClone(DEFAULT_GLOBAL_CONFIG),
		config: CONFIG,
		publishLog: (l) => logs.push(l),
		publishProgress: (p) => progress.push(p),
		setPhase: async (p) => {
			phases.push(p)
		},
		setPid: async () => {}
	}
}

// Fixture thật qua lavfi — muted.mp4 (video-only h264) + original.wav (44.1k
// stereo s16le), literal tham số sinh như demux test precedent.
async function genFixture(relPath: string, args: string[]): Promise<void> {
	const res = await runSpawn('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-y', ...args, path.join(tempDir, PROJECT_ID, relPath)])
	if (res.exitCode !== 0) throw new Error(`fixture ${relPath} gen fail: ${res.stderrTail.join('\n')}`)
}

async function seedInputs(): Promise<void> {
	await genFixture('muted.mp4', ['-f', 'lavfi', '-i', 'testsrc=duration=2:size=128x96:rate=25', '-c:v', 'libx264', '-crf', '30', '-pix_fmt', 'yuv420p', '-an'])
	await genFixture('original.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2', '-ac', '2', '-c:a', 'pcm_s16le'])
	await Bun.write(viSrtPath(PROJECT_ID), SRT_CONTENT)
	await Bun.write(metadataPath(PROJECT_ID), JSON.stringify(METADATA))
}

// ── buildForceStyle — golden (§4.7 thuật toán force_style) ───────────────────

describe('buildForceStyle — golden', () => {
	test('font rỗng → KHÔNG có key FontName (libass chọn system font)', () => {
		const s = buildForceStyle(STYLE) // default fontName ''
		expect(s.startsWith('FontName=')).toBe(false)
		expect(s).toBe(
			'FontSize=17,Outline=1,Blur=1,MarginL=4,MarginR=4,MarginV=4,Alignment=2,Shadow=0,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000'
		)
	})

	test('font non-empty → FontName đầu tiên', () => {
		const s = buildForceStyle({ ...STYLE, fontName: 'DejaVu Sans' })
		expect(s).toBe(
			'FontName=DejaVu Sans,FontSize=17,Outline=1,Blur=1,MarginL=4,MarginR=4,MarginV=4,Alignment=2,Shadow=0,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000'
		)
	})

	test('alignment 2 + shadow 0 cứng — luôn có, không đọc từ config', () => {
		const s = buildForceStyle({ ...STYLE, fontName: 'X' })
		expect(s).toContain('Alignment=2')
		expect(s).toContain('Shadow=0')
	})

	test('giá trị style custom đi thẳng vào (MarginH→L/R, MarginV, màu)', () => {
		const s = buildForceStyle({ ...STYLE, marginH: 7, marginV: 45, primaryColour: '&H0000FF00', outlineColour: '&H00123456' })
		expect(s).toContain('MarginL=7')
		expect(s).toContain('MarginR=7')
		expect(s).toContain('MarginV=45')
		expect(s).toContain('PrimaryColour=&H0000FF00')
		expect(s).toContain('OutlineColour=&H00123456')
	})

	test("escape giá trị FontName chứa ký tự filter đặc biệt (\\ và ')", () => {
		const s = buildForceStyle({ ...STYLE, fontName: "My'Font\\X" })
		expect(s).toContain("FontName=My\\'Font\\\\X,")
	})
})

// ── buildSubtitlesVf — giá trị -vf hoàn chỉnh ────────────────────────────────

describe('buildSubtitlesVf — golden', () => {
	test('subtitles=<file>:force_style=<quoted>', () => {
		expect(buildSubtitlesVf('vi.srt', STYLE)).toBe(
			"subtitles=vi.srt:force_style='FontSize=17,Outline=1,Blur=1,MarginL=4,MarginR=4,MarginV=4,Alignment=2,Shadow=0,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000'"
		)
	})

	test('font non-empty vào cùng chuỗi quoted', () => {
		expect(buildSubtitlesVf('vi.srt', { ...STYLE, fontName: 'Arial' })).toBe(
			"subtitles=vi.srt:force_style='FontName=Arial,FontSize=17,Outline=1,Blur=1,MarginL=4,MarginR=4,MarginV=4,Alignment=2,Shadow=0,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000'"
		)
	})
})

// ── buildMuxSubArgs — encode params hằng số Phụ lục A ────────────────────────

describe('buildMuxSubArgs — golden encode params', () => {
	test('backdropBlur 0 → path -vf cũ nguyên literal: 2 input + map + vf + libx264 CRF18 medium yuv420p + faststart + AAC LC 192k 48k stereo + -progress', () => {
		const args = buildMuxSubArgs({
			mutedPath: '/p/muted.mp4',
			wavPath: '/p/original.wav',
			srtName: 'vi.srt',
			style: { ...STYLE, backdropBlur: 0 },
			outPath: '/p/sub.mp4'
		})
		expect(args).toEqual([
			'-y',
			'-i', '/p/muted.mp4',
			'-i', '/p/original.wav',
			'-map', '0:v:0',
			'-map', '1:a:0',
			'-vf',
			"subtitles=vi.srt:force_style='FontSize=17,Outline=1,Blur=1,MarginL=4,MarginR=4,MarginV=4,Alignment=2,Shadow=0,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000'",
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
			'/p/sub.mp4'
		])
	})
})

// ── Backdrop blur — builders (mask BorderStyle=4 + maskedmerge) ──────────────

describe('buildBackdropBoxStyle — golden', () => {
	test('hộp trắng opaque BorderStyle=4, cùng FontSize/MarginV/Alignment với text, Outline = padding', () => {
		expect(buildBackdropBoxStyle(STYLE)).toBe(
			'FontSize=17,Outline=8,BorderStyle=4,Shadow=0,Alignment=2,MarginL=4,MarginR=4,MarginV=4,PrimaryColour=&H00FFFFFF,OutlineColour=&H00FFFFFF,BackColour=&H00FFFFFF'
		)
	})

	test('font non-empty vào đầu chuỗi (cùng escape với text pass)', () => {
		expect(buildBackdropBoxStyle({ ...STYLE, fontName: 'Arial' }).startsWith('FontName=Arial,FontSize=17')).toBe(true)
	})
})

describe('buildBackdropFilterChain — golden', () => {
	test('graph 3 nhánh: split → gblur + mask (đen + subs hộp trắng → threshold → feather) → maskedmerge + subs text', () => {
		expect(buildBackdropFilterChain('vi.srt', STYLE)).toBe(
			"[0:v]split=3[bdb1][bdb2][bdb3];" +
			"[bdb1]gblur=sigma=12[bdbblur];" +
			"[bdb2]drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill," +
			"subtitles=vi.srt:force_style='FontSize=17,Outline=8,BorderStyle=4,Shadow=0,Alignment=2,MarginL=4,MarginR=4,MarginV=4,PrimaryColour=&H00FFFFFF,OutlineColour=&H00FFFFFF,BackColour=&H00FFFFFF'," +
			"extractplanes=y,lut='if(gt(val,128),255,0)',boxblur=8[bdbmask];" +
			"[bdb3][bdbblur][bdbmask]maskedmerge," +
			"subtitles=vi.srt:force_style='FontSize=17,Outline=1,Blur=1,MarginL=4,MarginR=4,MarginV=4,Alignment=2,Shadow=0,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000'[vout]"
		)
	})
})

describe('buildMuxSubArgs — backdrop blur bật → filter_complex', () => {
	test('sigma > 0: 2 input + filter_complex + map [vout] + libx264 CRF18 medium yuv420p + faststart + AAC (không -vf)', () => {
		const args = buildMuxSubArgs({
			mutedPath: '/p/muted.mp4',
			wavPath: '/p/original.wav',
			srtName: 'vi.srt',
			style: STYLE, // backdropBlur 12 (default)
			outPath: '/p/sub.mp4'
		})
		expect(args).toEqual([
			'-y',
			'-i', '/p/muted.mp4',
			'-i', '/p/original.wav',
			'-filter_complex', buildBackdropFilterChain('vi.srt', STYLE),
			'-map', '[vout]',
			'-map', '1:a:0',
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
			'/p/sub.mp4'
		])
	})
})

// ── Executor — ffmpeg thật trên fixture lavfi ────────────────────────────────

describe('mux_sub executor (ffmpeg thật)', () => {
	test('happy path: 1 invocation → sub.mp4 h264 yuv420p + AAC LC 48k stereo, đúng duration, progress → 100', async () => {
		await seedInputs()
		await muxSubStage.run(makeCtx())

		expect(phases).toEqual(['encode'])

		const probe = await probeMediaJson(subMp4Path(PROJECT_ID))
		expect(probe.exitCode).toBe(0)
		const streams = probe.json?.streams ?? []
		expect(streams).toHaveLength(2)
		expect(streams[0]).toMatchObject({ codec_name: 'h264', codec_type: 'video', width: 128, height: 96, pix_fmt: 'yuv420p' })
		// giữ fps nguồn (25 — literal fixture)
		expect(streams[0]?.avg_frame_rate).toBe('25/1')
		// AAC LC 48 kHz stereo (resample từ original.wav 44.1k)
		expect(streams[1]).toMatchObject({ codec_name: 'aac', codec_type: 'audio', sample_rate: '48000', channels: 2 })
		const duration = parseFloat(probe.json?.format?.duration ?? '0')
		expect(duration).toBeCloseTo(2, 0)

		// +faststart: moov trước mdat trong byte stream
		const head = Buffer.from(await Bun.file(subMp4Path(PROJECT_ID)).slice(0, 64 * 1024).arrayBuffer())
		const moov = head.indexOf('moov')
		const mdat = head.indexOf('mdat')
		expect(moov).toBeGreaterThan(0)
		if (mdat > 0) expect(moov).toBeLessThan(mdat)

		// progress -progress pipe:1 → integer, kết thúc 100; stderr ffmpeg → log
		expect(progress.length).toBeGreaterThanOrEqual(1)
		expect(progress[progress.length - 1]).toBe(100)
		for (const p of progress) expect(Number.isInteger(p)).toBe(true)
		expect(logs.length).toBeGreaterThan(0)
	}, 60_000)

	test('burn-in thật: frame giữa cue có phụ đề render (khác frame tương ứng muted.mp4)', async () => {
		await seedInputs()
		await muxSubStage.run(makeCtx())
		// extract frame @0.5s từ sub.mp4 và từ muted.mp4 — khác nhau (text ở dưới)
		const png = (src: string) =>
			runSpawn('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-ss', '0.5', '-i', src, '-map', '0:v:0', '-frames:v', '1', '-c:v', 'png', src.replace('.mp4', '.png')])
		await png(subMp4Path(PROJECT_ID))
		await png(mutedMp4Path(PROJECT_ID))
		const subPng = await Bun.file(subMp4Path(PROJECT_ID).replace('.mp4', '.png')).arrayBuffer()
		const mutedPng = await Bun.file(mutedMp4Path(PROJECT_ID).replace('.mp4', '.png')).arrayBuffer()
		expect(Buffer.from(subPng).equals(Buffer.from(mutedPng))).toBe(false)
	}, 60_000)

	test('muted.mp4 thiếu → throw phase encode', async () => {
		await genFixture('original.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2', '-ac', '2', '-c:a', 'pcm_s16le'])
		await Bun.write(viSrtPath(PROJECT_ID), SRT_CONTENT)
		expect(muxSubStage.run(makeCtx())).rejects.toMatchObject({ phase: 'encode' })
	})

	test('vi.srt thiếu → throw phase encode', async () => {
		await genFixture('muted.mp4', ['-f', 'lavfi', '-i', 'testsrc=duration=2:size=128x96:rate=25', '-c:v', 'libx264', '-crf', '30', '-pix_fmt', 'yuv420p', '-an'])
		await genFixture('original.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2', '-ac', '2', '-c:a', 'pcm_s16le'])
		expect(muxSubStage.run(makeCtx())).rejects.toMatchObject({ phase: 'encode' })
	})

	test('ffmpeg fail (original.wav rác) → throw phase encode + cleanup sub.mp4 partial', async () => {
		await genFixture('muted.mp4', ['-f', 'lavfi', '-i', 'testsrc=duration=2:size=128x96:rate=25', '-c:v', 'libx264', '-crf', '30', '-pix_fmt', 'yuv420p', '-an'])
		await Bun.write(originalWavPath(PROJECT_ID), 'this-is-not-a-wav')
		await Bun.write(viSrtPath(PROJECT_ID), SRT_CONTENT)

		await expect(muxSubStage.run(makeCtx())).rejects.toMatchObject({ phase: 'encode' })
		// không artifact nửa vời (§2.1) — engine sẽ không thấy done
		expect(await Bun.file(subMp4Path(PROJECT_ID)).exists()).toBe(false)
	}, 60_000)
})
