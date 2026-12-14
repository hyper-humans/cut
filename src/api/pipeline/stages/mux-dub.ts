// Stage mux_dub (pipeline-step-spec §4.11 — ticket 08): 2 invocations ffmpeg.
// measure — audio-only, chỉ đọc dub/vocal-fitted.wav: loudnorm I=-16 TP=-1.5
// LRA=11 print_format=json ra null muxer → parse measured (I/TP/LRA/thresh/
// offset); giá trị invalid (file câm — -inf) → cờ fallback 1-pass dynamic.
// encode — 1 invocation: video theo combo outputs.subtitles (bật → `-c:v copy`
// từ sub.mp4, burn đúng 1 lần trong mux_sub; tắt → tự burn muted.mp4 + vi.srt
// bằng ĐÚNG encode params mux_sub); audio filter_complex: vocal aresample 48k
// → loudnorm apply linear (measured) → volume=volumeVocal SAU loudnorm (đặt
// trước thì bị loudnorm chỉnh lại thành vô nghĩa) → aresample 48k về lại (quirk
// loudnorm output cố định 192 kHz); background aresample 48k → volume= duck
// expression theo vùng unit phát (dub-quality 09: trong vùng = backgroundVolume,
// ngoài vùng = full 1.0 — tiếng la/music ở gap không còn bị attenuate; plan +
// fit-report là nguồn vùng, ramp ±50 ms chống click); amix normalize=0 →
// alimiter limit -1 dBFS level=disabled → AAC LC 192k 48k stereo +faststart.
// KHÔNG dub/mix.wav; dub.mp4 luôn burn-in mọi combo. Fail measure ok + encode
// fail → measured vào detail của errors/mux_dub.json. ffmpeg cwd = project dir
// (filename vi.srt relative — xem mux-sub.ts header).
import { rm } from 'node:fs/promises'

import {
	backgroundWavPath,
	dubMp4Path,
	dubVocalFittedPath,
	mutedMp4Path,
	readDubFitReport,
	readMetadata,
	subMp4Path,
	viSrtPath,
	vocalWavPath
} from '../artifacts'
import type { SubtitleStyle } from '../../config/global-config'
import type { StageContext, StageExecutor } from '../engine'
import { buildDuckVolumeExpr, duckRegionsOfReport, type DuckRegion } from '../pure/dub-fit'
import { ensureExit, runFfmpeg, stageError, type SpawnOptions } from '../spawn'
import { AUDIO_AAC_ARGS, buildBackdropFilterChain, buildSubtitlesVf, CONTAINER_MP4_ARGS, formatNum, VIDEO_BURN_ARGS } from './mux-sub'

// ── Mix params hằng số (Phụ lục A — hardcode, không config) ──────────────────

const LOUDNORM_I = -16 // LUFS (chuẩn online video)
const LOUDNORM_TP = -1.5 // dBTP
const LOUDNORM_LRA = 11
// alimiter limit -1 dBFS → linear amplitude 10^(-1/20); level=disabled (tắt
// auto-level gain) — limiter cuối chain, chặn peak cộng dồn
const LIMITER_LINEAR = Math.pow(10, -1 / 20)

// ── measure parse ────────────────────────────────────────────────────────────

// Measured values giữ NGUYÊN chuỗi ffmpeg in ra (passthrough vào filter) —
// tránh lệch float repr; validation qua Number().
export interface LoudnormMeasured {
	inputI: string
	inputTp: string
	inputLra: string
	inputThresh: string
	targetOffset: string
}

// Tách khối JSON loudnorm trong stderr (print_format=json in sau dòng
// [Parsed_loudnorm_0 @ ...]), validate 5 giá trị finite. File câm → input_i/
// input_tp = "-inf", target_offset = "inf" → Number NaN/Infinity → null (fallback).
export function parseLoudnormMeasurements(stderr: string): LoudnormMeasured | null {
	const match = stderr.match(/\{[^{}]*"input_i"[^{}]*\}/)
	if (!match) return null
	let raw: { input_i?: unknown; input_tp?: unknown; input_lra?: unknown; input_thresh?: unknown; target_offset?: unknown }
	try {
		raw = JSON.parse(match[0])
	} catch {
		return null
	}
	const finiteStr = (v: unknown): string | null =>
		typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? v : null
	const inputI = finiteStr(raw.input_i)
	const inputTp = finiteStr(raw.input_tp)
	const inputLra = finiteStr(raw.input_lra)
	const inputThresh = finiteStr(raw.input_thresh)
	const targetOffset = finiteStr(raw.target_offset)
	if (inputI === null || inputTp === null || inputLra === null || inputThresh === null || targetOffset === null) {
		return null
	}
	return { inputI, inputTp, inputLra, inputThresh, targetOffset }
}

// ── filter_complex builder — golden test chốt literal ────────────────────────
// Input 1 = vocal-fitted.wav, input 2 = background.wav (đồ assembly của executor
// qua buildMuxDubArgs). Vocal: aresample 48k (44.1k nguồn) → loudnorm → volume
// → aresample 48k (loudnorm luôn xuất 192 kHz — hạ về 48k cho amix/encode).
// Fallback: loudnorm 1-pass dynamic (không measured_*, không linear).

export interface MixFilterInput {
	measured: LoudnormMeasured | null // null → fallback dynamic
	volumeVocal: number
	backgroundVolume: number
	// Gain tĩnh cân bằng background theo vocal (dub-quality 10) — dB, 0 = nguyên
	// trạng. Giữ mối quan hệ to/nhạc của separation dưới vocal −16 LUFS.
	bgBalanceGainDb: number
	// Expression duck background (dub-quality 09) — vùng unit phát ép về
	// backgroundVolume, ngoài vùng mở full 1.0 (music/SFX/tiếng la ở gap nghe
	// nguyên trạng như bản gốc). null → static volume=backgroundVolume.
	bgDuckExpr: string | null
}

export function buildMixFilterComplex(input: MixFilterInput): string {
	const target = `loudnorm=I=${LOUDNORM_I}:TP=${LOUDNORM_TP}:LRA=${LOUDNORM_LRA}`
	const m = input.measured
	const vocalLoudnorm =
		m === null
			? target
			: `${target}:measured_I=${m.inputI}:measured_TP=${m.inputTp}:measured_LRA=${m.inputLra}:measured_thresh=${m.inputThresh}:offset=${m.targetOffset}:linear=true`
	const vocal = `[1:a]aresample=48000,${vocalLoudnorm},aresample=48000,volume=${formatNum(input.volumeVocal)}[voc]`
	// Balance gain đứng TRƯỚC duck expr: gain nhân toàn track, duck chỉ vùng nói
	const bgBalance = `volume=${formatNum(input.bgBalanceGainDb)}dB,`
	const background =
		input.bgDuckExpr !== null
			? `[2:a]aresample=48000,${bgBalance}volume='${input.bgDuckExpr}':eval=frame[bg]`
			: `[2:a]aresample=48000,${bgBalance}volume=${formatNum(input.backgroundVolume)}[bg]`
	const mix = `[voc][bg]amix=inputs=2:normalize=0,alimiter=limit=${LIMITER_LINEAR}:level=disabled[aout]`
	return `${vocal};${background};${mix}`
}

// ── Args builder — golden test chốt literal cả 2 combos ──────────────────────
// srtName null = combo outputs.subtitles ON (video -c:v copy từ sub.mp4 — burn
// đã nằm trong sub.mp4); non-null = combo OFF (tự burn muted.mp4 + vi.srt bằng
// đúng VIDEO_BURN_ARGS của mux_sub).

export interface MuxDubArgsInput {
	videoSourcePath: string
	vocalPath: string
	backgroundPath: string
	srtName: string | null
	style: SubtitleStyle
	mixFilter: string
	outPath: string
}

export function buildMuxDubArgs(input: MuxDubArgsInput): string[] {
	const burn = input.srtName !== null
	// Backdrop blur bật (chỉ ở nhánh tự burn) → graph video backdrop GỘP chung
	// một filter_complex với audio mix (video chain kết thúc [vout], audio [aout]
	// — label không đụng nhau); sigma 0 → -vf cũ giữ nguyên literal.
	const backdropOn = burn && input.style.backdropBlur > 0
	return [
		'-y',
		'-i', input.videoSourcePath,
		'-i', input.vocalPath,
		'-i', input.backgroundPath,
		...(backdropOn
			? ['-filter_complex', `${buildBackdropFilterChain(input.srtName!, input.style)};${input.mixFilter}`,
				'-map', '[vout]']
			: ['-map', '0:v:0']),
		'-map', '[aout]',
		...(backdropOn
			? [...VIDEO_BURN_ARGS]
			: burn
				? ['-vf', buildSubtitlesVf(input.srtName!, input.style), ...VIDEO_BURN_ARGS]
				: []),
		...(backdropOn ? [] : ['-filter_complex', input.mixFilter]),
		...(burn ? [] : ['-c:v', 'copy']),
		...CONTAINER_MP4_ARGS,
		...AUDIO_AAC_ARGS,
		'-progress', 'pipe:1',
		input.outPath
	]
}

// ── Background duck expr (dub-quality 09 + dub-rhythm 03/05) — vùng speech
// thật từ fit-report, GỘP PER CHUNK ──────────────────────────────────────────
// Region = [firstLineStart, lastLineEnd] per CHUNK (fit-report chunkIndex) —
// không phải per line: pause 0.15–0.3s giữa các line trong chunk chỉ là hơi thở,
// background phồng lên rồi bị duck lại từng câu là pumping (user feedback
// dub-rhythm: background lúc to lúc nhỏ). Trong chunk duck liền mạch; GIỮA
// các chunk (gap thật ≥ chunkGap) background mở full nguyên trạng. Report =
// nguồn DUY NHẤT; không đọc được → HALT, rỗng → không duck (static hợp lệ).

async function backgroundDuckExprOf(ctx: StageContext): Promise<string | null> {
	const report = await readDubFitReport(ctx.projectId)
	if (!report) {
		throw stageError('encode', 'dub/fit-report.json không đọc được — dub_fit phải done trước', { stageId: 'mux_dub' })
	}
	// Gộp sub-chunk tái cắt cho sync cách nhau < chunkGap thành 1 region duck
	// liền mạch — chỉ mở background full ở khoảng nghỉ thật ≥ chunkGap
	const regions = duckRegionsOfReport(report.units, ctx.config.dubFit.chunkGap)
	return buildDuckVolumeExpr(regions, ctx.config.backgroundVolume)
}

// ── Background balance (dub-quality 10 + dub-sync fix) ───────────────────────
// Đo integrated LUFS của vocal.wav GỐC (demucs stem — KHÔNG đo TTS vocal-fitted
// vốn thường nhỏ hơn vocal gốc 4–5 dB → boost ngược làm SFX nuốt tiếng dub) và
// background.wav; tính gain = LOUDNORM_I − vocal gốc rồi áp tĩnh lên background
// để giữ nguyên tỉ lệ giọng/nhạc của separation dưới vocal −16 LUFS.
const BALANCE_GAIN_LIMIT_DB = 12 // clamp ±12 dB — measured bất thường vẫn an toàn

export function balanceGainDbOf(vocalInputI: string | null, bgInputI: string | null): number {
	if (vocalInputI === null || bgInputI === null) return 0
	const raw = LOUDNORM_I - Number(vocalInputI)
	const clamped = Math.min(BALANCE_GAIN_LIMIT_DB, Math.max(-BALANCE_GAIN_LIMIT_DB, raw))
	return Math.round(clamped * 1000) / 1000
}

// Measure integrated LUFS 1 stem (vocal.wav / background.wav) — thiếu/rác/fail
// → null (balance gain 0, hành vi cũ). Không HALT: balance chỉ tối ưu.
async function measureStemInputI(ctx: StageContext, path: string, label: string): Promise<string | null> {
	if (!(await Bun.file(path).exists())) return null
	try {
		const res = await runFfmpeg(
			[
				'-y',
				'-i', path,
				'-af', `loudnorm=I=${LOUDNORM_I}:TP=${LOUDNORM_TP}:LRA=${LOUDNORM_LRA}:print_format=json`,
				'-f', 'null', '-'
			],
			'measure',
			`ffmpeg (mux_dub measure ${label})`,
			{ onStderrLine: (line) => ctx.publishLog(line), captureStderr: true }
		)
		return parseLoudnormMeasurements(res.stderrFull ?? '')?.inputI ?? null
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		ctx.publishLog(`mux_dub: ${label} measure fail — balance gain 0 (${message})`)
		return null
	}
}

// ── Executor ─────────────────────────────────────────────────────────────────

export const muxDubStage: StageExecutor = {
	run: async (ctx: StageContext) => {
		// ── Phase measure — audio-only, chỉ đọc dub/vocal-fitted.wav (§4.11) ────
		await ctx.setPhase('measure')
		const fittedPath = dubVocalFittedPath(ctx.projectId)
		if (!(await Bun.file(fittedPath).exists())) {
			throw stageError('measure', 'dub/vocal-fitted.wav không tìm thấy — dub_fit phải done trước', {
				stageId: 'mux_dub',
				missing: 'dub/vocal-fitted.wav'
			})
		}
		const measureRes = await runFfmpeg(
			[
				'-y',
				'-i', fittedPath,
				'-af', `loudnorm=I=${LOUDNORM_I}:TP=${LOUDNORM_TP}:LRA=${LOUDNORM_LRA}:print_format=json`,
				'-f', 'null', '-'
			],
			'measure',
			'ffmpeg (mux_dub measure)',
			{
				onStderrLine: (line) => ctx.publishLog(line),
				onSpawn: (pid) => void ctx.setPid(pid),
				captureStderr: true // khối JSON print_format=json nằm giữa stderr — tail 20 dòng có thể cắt
			}
		)
		await ctx.setPid(null)
		ensureExit('measure', 'ffmpeg (mux_dub measure)', measureRes, { input: 'dub/vocal-fitted.wav' })

		const measured = parseLoudnormMeasurements(measureRes.stderrFull ?? '')
		const fallback = measured === null
		if (fallback) ctx.publishLog('mux_dub: loudnorm measured invalid (file câm?) — fallback 1-pass dynamic')

		// Balance gain cho background — đo vocal.wav gốc + background.wav để giữ tỉ
		// lệ separation gốc dưới vocal −16 LUFS (không dùng measured TTS vocal-fitted)
		const origVocalInputI = await measureStemInputI(ctx, vocalWavPath(ctx.projectId), 'vocal')
		const bgInputI = await measureStemInputI(ctx, backgroundWavPath(ctx.projectId), 'background')
		const balanceGainDb = balanceGainDbOf(origVocalInputI, bgInputI)
		if (balanceGainDb !== 0) {
			ctx.publishLog(
				`mux_dub: background balance ${balanceGainDb} dB — vocal gốc ${origVocalInputI} → ${LOUDNORM_I} LUFS, bg ${bgInputI} LUFS giữ tỉ lệ nguồn`
			)
		}

		// ── Phase encode — video nguồn theo combo + filter_complex audio ───────
		await ctx.setPhase('encode')
		const subtitlesOn = ctx.config.outputs.subtitles
		const videoSourcePath = subtitlesOn ? subMp4Path(ctx.projectId) : mutedMp4Path(ctx.projectId)
		const backgroundPath = backgroundWavPath(ctx.projectId)
		const srtPath = viSrtPath(ctx.projectId)
		const outPath = dubMp4Path(ctx.projectId)
		for (const [label, p, required] of [
			['video nguồn (sub.mp4/muted.mp4)', videoSourcePath, true],
			['background.wav', backgroundPath, true],
			['vi.srt', srtPath, !subtitlesOn] // combo OFF tự burn — cần vi.srt; combo ON burn đã trong sub.mp4
		] as const) {
			if (required && !(await Bun.file(p).exists())) {
				throw stageError('encode', `${label} không tìm thấy trong project dir — stage trước phải done trước`, {
					stageId: 'mux_dub',
					missing: label,
					outputsSubtitles: subtitlesOn
				})
			}
		}

		const mix = buildMixFilterComplex({
			measured,
			volumeVocal: ctx.config.volumeVocal,
			backgroundVolume: ctx.config.backgroundVolume,
			bgBalanceGainDb: balanceGainDb,
			bgDuckExpr: await backgroundDuckExprOf(ctx)
		})
		const args = buildMuxDubArgs({
			videoSourcePath,
			vocalPath: fittedPath,
			backgroundPath,
			srtName: subtitlesOn ? null : 'vi.srt',
			style: ctx.config.subtitles.style, // ticket 05 — project config
			mixFilter: mix,
			outPath
		})
		// metadata.json duration cho % progress — vắng/thiếu → 0 (chỉ emit 100 ở end)
		const metadata = await readMetadata(ctx.projectId)
		const duration = metadata && typeof metadata.duration === 'number' && metadata.duration > 0 ? metadata.duration : 0

		const opts: SpawnOptions = {
			cwd: ctx.projectDir,
			onStderrLine: (line) => ctx.publishLog(line),
			onSpawn: (pid) => void ctx.setPid(pid),
			onProgress: (percent) => ctx.publishProgress(percent),
			progressDurationSeconds: duration
		}
		try {
			const res = await runFfmpeg(args, 'encode', 'ffmpeg (mux_dub encode)', opts)
			await ctx.setPid(null)
			// Fail measure ok + encode fail → measured values vào detail (§4.11)
			ensureExit('encode', 'ffmpeg (mux_dub encode)', res, {
				output: 'dub.mp4',
				fallback,
				measured,
				volumeVocal: ctx.config.volumeVocal,
				backgroundVolume: ctx.config.backgroundVolume,
				backgroundBalanceGainDb: balanceGainDb
			})
		} catch (error) {
			await ctx.setPid(null)
			// Không artifact nửa vời (§2.1)
			await rm(outPath, { force: true }).catch(() => {})
			throw error
		}
	}
}
