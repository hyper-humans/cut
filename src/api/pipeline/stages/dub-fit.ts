// Stage dub_fit (pipeline-step-spec §4.10 — ticket 07): dub/tts/*.wav +
// manifest + dub/plan.json + metadata.json (duration video) → dub/
// vocal-fitted.wav FULL-LENGTH bằng duration video (44.1 kHz mono s16le) +
// dub/fit-report.json (fittedDur đo từ wav thật). Decisions per unit (rẻ →
// đắt: absorb → speed → truncate) nằm ở pipeline/dub-fit.ts (pure, test
// riêng). ffmpeg qua runFfmpeg — stderr per line → log events, mix 1 pass
// filter_complex (adelay per unit + amix base silence) có -progress.
// HALT CHỈ khi ffmpeg fail không sinh được vocal-fitted.wav; truncate/absorb
// chỉ flag — không halt. Gain KHÔNG thuộc dub_fit — volumeVocal áp ở mux_dub.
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
import { buildFitMixFilter, decideUnitFit, delayMsOf, type FitDecision, type FitUnitConfig } from '../pure/dub-fit'
import type { StageExecutor, StageContext } from '../engine'
import { ensureExit, runFfmpeg, stageError } from '../spawn'
import type { DubFitReport, DubFitReportEntry } from '../types'

const SAMPLE_RATE = 44100 // dub wav chuẩn (Phụ lục A)
const FADE_SECONDS = 0.05 // fade out 50 ms khi truncate (Phụ lục A)

// Temp dir cho wav per-unit đã xử lý (atempo/truncate) — KHÔNG thuộc layout
// artifact §1; rm trước & sau run.
const FIT_TEMP_DIR = '.fit-tmp'

function fitConfigOf(ctx: StageContext): FitUnitConfig {
	const fit = ctx.config.dubFit // ticket 05 — project config, không phải global
	return { absorbRatio: fit.absorbRatio, gapFloor: fit.gapFloor, speedTolerance: fit.speedTolerance, maxSpeed: fit.maxSpeed }
}

// Process 1 unit cần (speed > 1.0 hoặc truncate) → wav temp chuẩn mono s16le
// 44.1k; trả fittedDur đo từ wav thật. Unit không cần → dùng wav gốc (realDur).
async function processUnit(
	srcWav: string,
	dstWav: string,
	decision: FitDecision,
	io: { publishLog: (line: string) => void; setPid: (pid: number | null) => Promise<void> }
): Promise<number> {
	const chain: string[] = []
	if (decision.speed > 1.0) chain.push(`atempo=${decision.speed}`)
	if (decision.truncated) {
		chain.push(`atrim=end=${decision.targetDur}`)
		const fadeStart = Math.max(0, decision.targetDur - FADE_SECONDS)
		chain.push(`afade=t=out:st=${fadeStart}:d=${Math.min(FADE_SECONDS, decision.targetDur)}`)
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
		'ffmpeg (fit unit)',
		{ onStderrLine: (line) => io.publishLog(line), onSpawn: (pid) => void io.setPid(pid) }
	)
	await io.setPid(null)
	ensureExit('fit', 'ffmpeg (fit unit)', res, { unit: path.basename(srcWav), chain })

	const fittedDur = await wavDurationSeconds(dstWav)
	if (fittedDur === null) {
		throw stageError('fit', `wav unit đã xử lý hỏng — không đo được fittedDur (${path.basename(dstWav)})`, {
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

	// Manifest entry theo unit — thiếu unit → dub_tts contract gãy → HALT
	const entryByUnit = new Map(manifest.units.map((e) => [e.unitId, e]))
	const config = fitConfigOf(ctx)
	const io = { publishLog: ctx.publishLog, setPid: ctx.setPid }

	// ── Decisions + process per unit (rẻ → đắt; unit không cần process dùng
	// thẳng wav tts làm input mix)
	const tempDir = path.join(ctx.projectDir, FIT_TEMP_DIR)
	await rm(tempDir, { recursive: true, force: true })
	const mixFiles: Array<{ delayMs: number; path: string }> = []
	const reportEntries: DubFitReportEntry[] = []

	try {
		for (let i = 0; i < plan.units.length; i++) {
			const unit = plan.units[i]
			const entry = entryByUnit.get(unit.unitId)
			if (!entry) {
				throw stageError('fit', `manifest thiếu unit ${unit.unitId} — dub_tts phải liệt kê đủ mọi unit trong plan`, {
					stageId: 'dub_fit',
					unitId: unit.unitId
				})
			}
			const next = plan.units[i + 1] ?? null
			const decision = decideUnitFit({
				windowStart: unit.window.start,
				windowEnd: unit.window.end,
				realDur: entry.realDur,
				nextWindowStart: next ? next.window.start : null,
				config
			})

			const srcWav = path.join(dubTtsDir(ctx.projectId), entry.file)
			let fittedDur: number
			let mixPath: string
			if (decision.speed > 1.0 || decision.truncated) {
				await mkdir(tempDir, { recursive: true })
				mixPath = path.join(tempDir, `${unit.unitId}.wav`)
				fittedDur = await processUnit(srcWav, mixPath, decision, io)
			} else {
				mixPath = srcWav // fit bằng chính realDur — mix chỉ adelay
				fittedDur = entry.realDur // đã đo từ wav thật ở dub_tts
			}
			mixFiles.push({ delayMs: delayMsOf(unit.window.start), path: mixPath })
			reportEntries.push({
				unitId: unit.unitId,
				realDur: entry.realDur,
				fittedDur,
				absorbedMs: decision.absorbedMs,
				speed: decision.speed,
				truncated: decision.truncated,
				flags: decision.flags
			})
		}

		// ── Mix 1 pass — adelay per unit + amix trên base silence; output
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
		ensureExit('fit', 'ffmpeg (mix dub)', res, { units: plan.units.length, duration: metadata.duration })

		// HALT duy nhất của stage: ffmpeg "ok" nhưng không sinh file đo được
		const totalDur = await wavDurationSeconds(outPath)
		if (totalDur === null) {
			throw stageError('fit', 'ffmpeg không sinh được dub/vocal-fitted.wav đọc được', { stageId: 'dub_fit' })
		}

		// ── fit-report — fittedDur đo từ wav thật (§4.10 chốt)
		const report: DubFitReport = { units: reportEntries }
		await writeDubFitReport(ctx.projectId, report)
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {})
	}
}

export const dubFitStage: StageExecutor = {
	run: (ctx: StageContext) => runDubFit(ctx)
}
