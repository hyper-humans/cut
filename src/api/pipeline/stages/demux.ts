// Stage demux (pipeline-step-spec §4.1): input.<ext> → metadata.json +
// original.wav (pcm_s16le giữ sample rate/channels nguồn) + muted.mp4 (-c:v
// copy -an; codec không mux mp4 → fallback re-encode libx264 yuv420p CRF 18).
// Phases: preflight (5 checks ffprobe-only) → probe (ghi metadata.json, giữ
// nguyên khi extract fail) → extract. Fail phase nào → throw StageToolError
// (.phase) — engine ghi errors/demux.json + HALT.
import { rm, stat, writeFile } from 'node:fs/promises'

import {
	findInputArtifact,
	metadataPath,
	mutedMp4Path,
	originalWavPath
} from '../artifacts'
import {
	ensureExit,
	runFfmpeg,
	runSpawn,
	runToolSpawn,
	stageError,
	type SpawnOptions,
	type SpawnResult
} from '../spawn'
import type { MetadataFile } from '../types'
import type { StageContext, StageExecutor } from '../engine'

// ── ffprobe JSON (minimal — chỉ fields stage đọc) ───────────────────────────

export interface FfprobeStream {
	index: number
	codec_name?: string
	codec_type?: string
	profile?: string // 'LC' (aac), 'High' (h264)… — mux_dub verify AAC LC
	width?: number
	height?: number
	pix_fmt?: string
	avg_frame_rate?: string
	r_frame_rate?: string
	sample_rate?: string
	channels?: number
	duration?: string // stream-level duration (wav/audio — dub chain tests)
	disposition?: { attached_pic?: number }
}

export interface FfprobeJson {
	streams?: FfprobeStream[]
	format?: { duration?: string }
}

// ── parseFps — fps float từ fraction ffprobe ('30000/1001' → 29.97…) ────────

export function parseFps(fraction: string | undefined): number | null {
	if (!fraction) return null
	const [num, den] = fraction.split('/')
	const n = Number(num)
	const d = den === undefined ? 1 : Number(den)
	if (!Number.isFinite(n) || !Number.isFinite(d) || n <= 0 || d <= 0) return null
	const fps = n / d
	return Number.isFinite(fps) && fps > 0 ? fps : null
}

// ── Preflight — 5 checks (spec §4.1 Thuật toán), pure để test table-driven ──
// (1) size > 0; (2) container parse được (ffprobe exit 0 + format.duration);
// (3) ≥ 1 audio stream; (4) ≥ 1 video stream; (5) 0 < duration ≤ maxDuration.

export interface PreflightInput {
	sizeBytes: number
	probe: FfprobeJson | null // null = ffprobe fail / JSON hỏng
}

export interface PreflightCheckFailure {
	check: string
	message: string
}

export function preflightFailures(
	input: PreflightInput,
	maxDuration: number
): PreflightCheckFailure[] {
	const failures: PreflightCheckFailure[] = []
	// (1) file đọc được + size > 0
	if (input.sizeBytes <= 0) {
		failures.push({ check: 'input-empty', message: `file input rỗng (size = ${input.sizeBytes})` })
	}
	// (2) container parse được
	const durationRaw = input.probe?.format?.duration
	const duration = durationRaw !== undefined ? Number(durationRaw) : Number.NaN
	if (!input.probe || !Number.isFinite(duration)) {
		failures.push({
			check: 'container-unparseable',
			message: 'container không parse được (ffprobe exit != 0 hoặc thiếu format.duration)'
		})
		return failures // không có probe JSON — checks 3–5 không đáng tin
	}
	const streams = input.probe.streams ?? []
	const audioStreams = streams.filter((s) => s.codec_type === 'audio' && s.disposition?.attached_pic !== 1)
	const videoStreams = streams.filter((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)
	// (3) ≥ 1 audio stream (bắt buộc — pipeline dịch âm thanh)
	if (audioStreams.length === 0) {
		failures.push({ check: 'no-audio-stream', message: 'không có audio stream (bắt buộc)' })
	}
	// (4) ≥ 1 video stream (audio-only reject)
	if (videoStreams.length === 0) {
		failures.push({ check: 'no-video-stream', message: 'không có video stream (audio-only bị reject)' })
	}
	// (5) 0 < duration ≤ demux.maxDuration (global config)
	if (!(duration > 0 && duration <= maxDuration)) {
		failures.push({
			check: 'duration-out-of-range',
			message: `duration ${duration}s ngoài khoảng cho phép (0, ${maxDuration}]`
		})
	}
	return failures
}

// ── buildMetadata — shape chốt cứng §4.1 từ ffprobe JSON ────────────────────
// fps float từ fraction; audio chọn 0:a:0 (audio stream đầu — deterministic)
// + streamIndex = thứ tự audio stream; video = stream video đầu (bỏ attached pic).

export function buildMetadata(
	probe: FfprobeJson,
	input: { filename: string; sizeBytes: number; container: string }
): MetadataFile | null {
	const durationRaw = probe.format?.duration
	const duration = durationRaw !== undefined ? Number(durationRaw) : Number.NaN
	const streams = probe.streams ?? []
	const video = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)
	const audioList = streams.filter((s) => s.codec_type === 'audio' && s.disposition?.attached_pic !== 1)
	const audio = audioList[0]
	if (
		!Number.isFinite(duration) ||
		!video?.codec_name ||
		video.width === undefined ||
		video.height === undefined ||
		video.pix_fmt === undefined ||
		!audio?.codec_name ||
		audio.sample_rate === undefined ||
		audio.channels === undefined
	) {
		return null
	}
	const fps = parseFps(video.avg_frame_rate) ?? parseFps(video.r_frame_rate)
	if (fps === null) return null
	return {
		input,
		duration,
		video: { codec: video.codec_name, width: video.width, height: video.height, fps, pixFmt: video.pix_fmt },
		audio: {
			codec: audio.codec_name,
			sampleRate: Number(audio.sample_rate),
			channels: audio.channels,
			streamIndex: audioList.indexOf(audio) // 0:a:<streamIndex>
		}
	}
}

// ── probeMediaJson — ffprobe -show_format -show_streams -print_format json ──

export interface ProbeMediaResult {
	json: FfprobeJson | null
	exitCode: number
}

interface SpawnIo {
	publishLog?: (line: string) => void
	setPid?: (pid: number | null) => Promise<void>
}

export async function probeMediaJson(absPath: string, io: SpawnIo = {}): Promise<ProbeMediaResult> {
	const res = await runToolSpawn('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-print_format', 'json', absPath], 'probe', 'ffprobe', {
		onStderrLine: (line) => io.publishLog?.(line),
		onSpawn: (pid) => void io.setPid?.(pid),
		captureStdout: true
	})
	await io.setPid?.(null)
	if (res.exitCode !== 0) return { json: null, exitCode: res.exitCode ?? -1 }
	try {
		return { json: JSON.parse(res.stdoutFull ?? '') as FfprobeJson, exitCode: 0 }
	} catch {
		return { json: null, exitCode: res.exitCode ?? -1 } // stdout không phải JSON
	}
}

// ── Executor ────────────────────────────────────────────────────────────────

// ffmpeg chung qua runFfmpeg (spawn.ts — prefix quiet dùng chung mọi stage);
// stderr per line → event log (taxonomy spec effort §7); exit != 0 → stage error.
async function runFfmpegIo(args: string[], phase: string, io: SpawnIo, extra: SpawnOptions = {}): Promise<SpawnResult> {
	const res = await runFfmpeg(args, phase, 'ffmpeg', {
		onStderrLine: (line) => io.publishLog?.(line),
		onSpawn: (pid) => void io.setPid?.(pid),
		...extra
	})
	await io.setPid?.(null)
	return res
}

// Spec §2.1: fail → không sinh artifact nửa vời — dọn cả hai đầu ra extract
// trước khi throw (metadata.json đã ghi ở probe thì GIỮ NGUYÊN, spec §4.1).
function withProgress(durationSeconds: number, ctx: StageContext): SpawnOptions {
	return {
		onProgress: (percent) => ctx.publishProgress(percent),
		progressDurationSeconds: durationSeconds
	}
}

export const demuxStage: StageExecutor = {
	run: async (ctx: StageContext) => {
		const io: SpawnIo = { publishLog: ctx.publishLog, setPid: ctx.setPid }

		// ── Phase preflight ────────────────────────────────────────────────────
		await ctx.setPhase('preflight')
		const input = await findInputArtifact(ctx.projectId)
		if (!input) {
			throw stageError('preflight', 'input.<ext> không tìm thấy trong project dir', { stageId: 'demux' })
		}
		let sizeBytes: number
		try {
			sizeBytes = (await stat(input.path)).size
		} catch {
			throw stageError('preflight', `input ${input.name} không đọc được (stat fail)`, { stageId: 'demux' })
		}
		const probe = await probeMediaJson(input.path, io)
		const failures = preflightFailures({ sizeBytes, probe: probe.json }, ctx.config.demux.maxDuration)
		if (failures.length > 0) {
			const first = failures[0]
			throw stageError('preflight', `pre-flight fail: ${first.message}`, {
				checks: failures
			})
		}

		// ── Phase probe — ghi metadata.json (giữ nguyên khi extract fail) ──────
		await ctx.setPhase('probe')
		const meta = buildMetadata(probe.json!, {
			filename: input.name,
			sizeBytes,
			container: input.ext.replace(/^\./, '') // 'input.mp4' → 'mp4'
		})
		if (!meta) {
			throw stageError('probe', 'metadata không dựng được từ ffprobe JSON (thiếu fps/duration/stream)', {
				probe: probe.json
			})
		}
		await writeFile(metadataPath(ctx.projectId), JSON.stringify(meta, null, 2))

		// ── Phase extract — original.wav + muted.mp4 ──────────────────────────
		await ctx.setPhase('extract')
		const wavPath = originalWavPath(ctx.projectId)
		const mutedPath = mutedMp4Path(ctx.projectId)
		try {
			// original.wav: pcm_s16le giữ sample rate + channels nguồn (không
			// resample/downmix; 24-bit/float → s16). Audio chọn 0:a:0 deterministic.
			// `-progress pipe:1` → wrapper parse → publishProgress % (taxonomy §7).
			const wav = await runFfmpegIo(
				[
					'-y',
					'-i',
					input.path,
					'-map',
					'0:a:0',
					'-vn',
					'-c:a',
					'pcm_s16le',
					'-progress',
					'pipe:1',
					wavPath
				],
				'extract',
				io,
				withProgress(meta.duration, ctx)
			)
			ensureExit('extract', 'ffmpeg (original.wav)', wav, { output: 'original.wav' })

			// muted.mp4: -c:v copy -an. Copy fail (codec không mux mp4 — hiếm,
			// VD ProRes) → fallback re-encode libx264 yuv420p CRF 18 (Phụ lục A).
			const copy = await runFfmpegIo(
				['-y', '-i', input.path, '-map', '0:v:0', '-c:v', 'copy', '-an', mutedPath],
				'extract',
				io
			)
			if (copy.exitCode !== 0) {
				ctx.publishLog(
					`demux: -c:v copy fail (exit ${copy.exitCode}) — fallback re-encode libx264 yuv420p CRF 18`
				)
				const reencode = await runFfmpegIo(
					[
						'-y',
						'-i',
						input.path,
						'-map',
						'0:v:0',
						'-c:v',
						'libx264',
						'-crf',
						'18',
						'-pix_fmt',
						'yuv420p',
						'-an',
						'-progress',
						'pipe:1',
						mutedPath
					],
					'extract',
					io,
					withProgress(meta.duration, ctx)
				)
				ensureExit('extract', 'ffmpeg (muted.mp4 fallback)', reencode, { output: 'muted.mp4', copyExitCode: copy.exitCode, copyStderrTail: copy.stderrTail })
			}
		} catch (error) {
			// Không artifact nửa vời: dọn cả hai đầu ra extract (metadata.json giữ)
			await rm(originalWavPath(ctx.projectId), { force: true }).catch(() => {})
			await rm(mutedMp4Path(ctx.projectId), { force: true }).catch(() => {})
			throw error
		}
	}
}
