// Stage dub_fit (pipeline-step-spec §4.10 — ticket 07 + dub-rhythm 02):
// dub/tts/*.wav + manifest PER LINE + dub/plan.json + metadata.json (duration
// video) → dub/vocal-fitted.wav FULL-LENGTH bằng duration video (44.1 kHz mono
// s16le) + dub/fit-report.json (placed intervals + fittedDur đo từ wav thật).
// Thuật toán chunk cascade + anchor placement nằm ở pipeline/dub-fit.ts (pure,
// test riêng — port tinh hoa creator node 10). ffmpeg qua runFfmpeg — stderr
// per line → log events, mix 1 pass filter_complex (adelay per line + amix
// base silence) có -progress. HALT CHỈ khi ffmpeg fail không sinh được
// vocal-fitted.wav; fast/truncate chỉ flag — không halt. Gain KHÔNG thuộc
// dub_fit — volumeVocal áp ở mux_dub.
import { mkdir, rm } from 'node:fs/promises'
import * as path from 'node:path'

import {
	dubTtsDir,
	dubVocalFittedPath,
	metadataPath,
	readDubPlan,
	readDubTtsManifest,
	readMetadata,
	wavDurationSeconds,
	writeDubFitReport
} from '../artifacts'
import {
	buildFitMixFilter,
	chunkifyUnits,
	delayMsOf,
	splitAndFitChunk,
	type FitChunkConfig,
	type FitUnitInput
} from '../pure/dub-fit'
import type { StageExecutor, StageContext } from '../engine'
import { ensureExit, runFfmpeg, stageError } from '../spawn'
import type { DubFitLineEntry, DubFitReport, DubFitReportEntry } from '../types'

const SAMPLE_RATE = 44100 // dub wav chuẩn (Phụ lục A)
const FADE_SECONDS = 0.05 // fade out 50 ms khi truncate (Phụ lục A)

// Temp dir cho wav per-line đã xử lý (atempo/truncate) — KHÔNG thuộc layout
// artifact §1; rm trước & sau run.
const FIT_TEMP_DIR = '.fit-tmp'

function fitConfigOf(ctx: StageContext): FitChunkConfig {
	const fit = ctx.config.dubFit // ticket 05 — project config, không phải global
	return {
		chunkGap: fit.chunkGap,
		speedTolerance: fit.speedTolerance,
		acceptSpeed: fit.acceptSpeed,
		maxSpeed: fit.maxSpeed
	}
}

// Process 1 line cần (speed > 1.0 hoặc truncate) → wav temp chuẩn mono s16le
// 44.1k; trả fittedDur đo từ wav thật. Line không cần → dùng wav gốc (realDur).
async function processLine(
	srcWav: string,
	dstWav: string,
	speed: number,
	targetDur: number | null,
	io: { publishLog: (line: string) => void; setPid: (pid: number | null) => Promise<void> }
): Promise<number> {
	const chain: string[] = []
	if (speed > 1.0) chain.push(`atempo=${speed}`)
	if (targetDur !== null) {
		chain.push(`atrim=end=${targetDur}`)
		const fadeStart = Math.max(0, targetDur - FADE_SECONDS)
		chain.push(`afade=t=out:st=${fadeStart}:d=${Math.min(FADE_SECONDS, targetDur)}`)
	}
	const res = await runFfmpeg(
		[
			'-y',
			'-i', srcWav,
			...(chain.length > 0 ? ['-filter:a', chain.join(',')] : []),
			'-ar', String(SAMPLE_RATE), '-ac', '1', '-c:a', 'pcm_s16le',
			dstWav
		],
		'fit',
		'ffmpeg (fit line)',
		{ onStderrLine: (line) => io.publishLog(line), onSpawn: (pid) => void io.setPid(pid) }
	)
	await io.setPid(null)
	ensureExit('fit', 'ffmpeg (fit line)', res, { line: path.basename(srcWav), chain })

	const fittedDur = await wavDurationSeconds(dstWav)
	if (fittedDur === null) {
		throw stageError('fit', `wav line đã xử lý hỏng — không đo được fittedDur (${path.basename(dstWav)})`, {
			stageId: 'dub_fit',
			file: path.basename(dstWav)
		})
	}
	return fittedDur
}

export async function runDubFit(ctx: StageContext): Promise<void> {
	await ctx.setPhase('fit')

	// ── Inputs — thiếu → HALT (spec 4.8/4.10 fail semantics: input thiếu → HALT)
	const plan = await readDubPlan(ctx.projectId)
	if (!plan) {
		throw stageError('fit', 'dub/plan.json không đọc được — dub_plan phải done trước', { stageId: 'dub_fit' })
	}
	const manifest = await readDubTtsManifest(ctx.projectId)
	if (!manifest) {
		throw stageError('fit', 'dub/tts/manifest.json không đọc được — dub_tts phải done trước', { stageId: 'dub_fit' })
	}
	const metadata = await readMetadata(ctx.projectId)
	if (!metadata || typeof metadata.duration !== 'number' || metadata.duration <= 0) {
		throw stageError('fit', 'metadata.json thiếu duration video — demux phải done trước (contract §4.10)', {
			stageId: 'dub_fit'
		})
	}

	// Manifest entry theo (unitId, lineIndex) — thiếu line → dub_tts contract
	// gãy → HALT
	const entryByLine = new Map(manifest.units.map((e) => [`${e.unitId}:${e.lineIndex}`, e]))
	const config = fitConfigOf(ctx)
	const io = { publishLog: ctx.publishLog, setPid: ctx.setPid }

	// FitUnitInput per unit — realDur từ manifest đo thật; thiếu → HALT. Unit
	// không có line (fixture/edge) → bỏ qua: không audio, window thành silence.
	const fitUnits: FitUnitInput[] = plan.units
		.map((unit) => ({
			unitId: unit.unitId,
			windowStart: unit.window.start,
			windowEnd: unit.window.end,
			lines: unit.lines.map((line, lineIndex) => {
				const entry = entryByLine.get(`${unit.unitId}:${lineIndex}`)
				if (!entry) {
					throw stageError(
						'fit',
						`manifest thiếu line ${unit.unitId}#${lineIndex + 1} — dub_tts phải liệt kê đủ mọi line của mọi unit trong plan`,
						{ stageId: 'dub_fit', unitId: unit.unitId, lineIndex }
					)
				}
				return { unitId: unit.unitId, cueId: entry.cueId, anchor: line.window.start, realDur: entry.realDur }
			})
		}))
		.filter((unit) => unit.lines.length > 0)

	// ── Chunks → cascade — 1 speed per chunk; line không cần process dùng thẳng
	// wav tts làm input mix (rẻ → đắt)
	const tempDir = path.join(ctx.projectDir, FIT_TEMP_DIR)
	await rm(tempDir, { recursive: true, force: true })
	const mixFiles: Array<{ delayMs: number; path: string }> = []
	const reportEntries: DubFitReportEntry[] = []

	// Placed line per unit — dựng entry report sau khi chunk xong
	const linesByUnit = new Map<string, DubFitLineEntry[]>()

		try {
			const chunks = chunkifyUnits(fitUnits, config.chunkGap).flatMap((chunk) => splitAndFitChunk(chunk, config))
			for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
				const { units: chunkUnits, result } = chunks[chunkIndex]
				ctx.publishLog(
					`dub_fit: chunk ${chunkIndex + 1}/${chunks.length} speed=${result.speed}${result.fast ? ' (FAST > accept)' : ''}${result.flags.includes('TRUNCATED') ? ' truncated-tail' : ''}`
				)

				for (const placed of result.lines) {
					const unit = plan.units.find((u) => u.unitId === placed.unitId)!
					const lineIndex = unit.lines.findIndex((l) => l.cueId === placed.cueId)
					const entry = entryByLine.get(`${placed.unitId}:${lineIndex}`)!
					const srcWav = path.join(dubTtsDir(ctx.projectId), entry.file)

					let fittedDur: number
					let mixPath: string
					if (result.speed > 1.0 || placed.truncated) {
						await mkdir(tempDir, { recursive: true })
						mixPath = path.join(tempDir, `${placed.unitId}-${lineIndex + 1}.wav`)
						fittedDur = await processLine(srcWav, mixPath, result.speed, placed.truncated ? placed.fittedDur : null, io)
					} else {
						mixPath = srcWav // fit bằng chính realDur — mix chỉ adelay
						fittedDur = entry.realDur // đã đo từ wav thật ở dub_tts
					}
					mixFiles.push({ delayMs: delayMsOf(placed.start), path: mixPath })
					const lineEntry: DubFitLineEntry = {
						cueId: placed.cueId,
						start: placed.start,
						end: placed.start + fittedDur,
						realDur: entry.realDur,
						fittedDur,
						truncated: placed.truncated,
						driftOver: placed.driftOver
					}
					const unitLines = linesByUnit.get(placed.unitId) ?? []
					unitLines.push(lineEntry)
					linesByUnit.set(placed.unitId, unitLines)
				}

			// Report entry per unit của chunk — speed/fast là quyết định chunk;
			// flags: FAST chung chunk + TRUNCATED/DRIFT (unit nào có line dính) +
			// OVER_WINDOW (chunk-level — gán mọi unit của chunk)
			for (const unit of chunkUnits) {
				const unitLines = linesByUnit.get(unit.unitId) ?? []
				const flags = new Set(result.flags)
				if (!unitLines.some((l) => l.truncated)) flags.delete('TRUNCATED')
				if (!unitLines.some((l) => l.driftOver)) flags.delete('DRIFT')
				reportEntries.push({
					unitId: unit.unitId,
					chunkIndex,
					speed: result.speed,
					fast: result.fast,
					flags: [...flags],
					lines: unitLines
				})
			}
		}

		// ── Mix 1 pass — adelay per line + amix trên base silence; output
		// full-length = duration video (base anullsrc d=<duration>, duration=first)
		const outPath = dubVocalFittedPath(ctx.projectId)
		const mix = buildFitMixFilter(mixFiles, SAMPLE_RATE)
		const args: string[] = ['-y']
		for (const f of mixFiles) args.push('-i', f.path)
		args.push('-f', 'lavfi', '-i', `anullsrc=r=${SAMPLE_RATE}:cl=mono:d=${metadata.duration}`)
		if (mix.filterComplex && mix.outputLabel) {
			args.push('-filter_complex', mix.filterComplex, '-map', mix.outputLabel)
		} else {
			args.push('-map', `${mix.baseInputIndex}:a`)
		}
		args.push('-ar', String(SAMPLE_RATE), '-ac', '1', '-c:a', 'pcm_s16le', '-progress', 'pipe:1', outPath)

		const res = await runFfmpeg(args, 'fit', 'ffmpeg (mix dub)', {
			onStderrLine: (line) => io.publishLog(line),
			onSpawn: (pid) => void ctx.setPid(pid),
			onProgress: (percent) => ctx.publishProgress(percent),
			progressDurationSeconds: metadata.duration
		})
		await ctx.setPid(null)
		ensureExit('fit', 'ffmpeg (mix dub)', res, { units: plan.units.length, lines: mixFiles.length, duration: metadata.duration })

		// HALT duy nhất của stage: ffmpeg "ok" nhưng không sinh file đo được
		const totalDur = await wavDurationSeconds(outPath)
		if (totalDur === null) {
			throw stageError('fit', 'ffmpeg không sinh được dub/vocal-fitted.wav đọc được', { stageId: 'dub_fit' })
		}

		// ── fit-report — placed intervals + fittedDur đo từ wav thật (§4.10 chốt)
		const report: DubFitReport = { units: reportEntries }
		await writeDubFitReport(ctx.projectId, report)
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {})
	}
}

export const dubFitStage: StageExecutor = {
	run: (ctx: StageContext) => runDubFit(ctx)
}
