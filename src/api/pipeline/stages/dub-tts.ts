// Stage dub_tts (pipeline-step-spec §4.9 — ticket 07 + dub-rhythm 01):
// dub/plan.json + voice → dub/tts/{unitId}-{lineNo}-{hash8}.wav (mono s16le
// 44.1 kHz) + manifest.json PER LINE — 1 cue = 1 lần synth (creator
// TtsTask.lines: prosody reset per câu, per-line realDur cho dub_fit cascade).
// Tool: local Piper qua pipertts npm — in-process ONNX (onnxruntime-node),
// session warm, KHÔNG spawn per call, KHÔNG Python. Per-line cache = chính
// filename hash8(text|voice|model): file tồn tại → skip (không cả load
// session). Sequential — không concurrency; per-line retry tối đa 3 attempt →
// line vẫn hỏng → stage failed (throw phase 'synthesize' — engine HALT +
// errors file). Line text rỗng sau trim → silence 0.1s (không gọi Piper).
// TTS luôn speed 1.0 — tốc độ chỉ qua dub_fit atempo (§4.10).
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import * as path from 'node:path'

import {
	dubTtsDir,
	readDubPlan,
	wavDurationSeconds,
	writeDubTtsManifest
} from '../artifacts'
import {
	PIPER_SYNTH_PARAMS,
	lineWavFileName,
	piperDataDir,
	piperModelsDir,
	silenceWavBytes,
	trimWavEdgeSilence
} from '../pure/dub-tts'
import type { StageExecutor, StageContext } from '../engine'
import { ensureExit, runFfmpeg, stageError } from '../spawn'
import type { DubTtsManifest, DubTtsManifestEntry } from '../types'

// ── Phonemizer guard — ép CLI thay native espeak bridge ─────────────────────
// Bridge của pipertts 1.3.0 gọi espeak_TextToPhonemesWithTerminator (API
// espeak-ng mới mà Homebrew espeak-ng 1.52 lẫn prebuild linux-x64 của package
// đều KHÔNG export) → dlsym fail → C fallback chỉ trả clause ĐẦU TIÊN: unit có
// dấu phẩy chỉ được đọc mệnh đề trước phẩy đầu, phần còn lại drop lặng lẽ
// (lồng tiếng "chỉ còn vài tiếng"). CLI phonemizer (spawn espeak-ng) phonemize
// đủ mọi clause. ??= tôn trọng override chủ động; loader đọc env ĐÚNG MỘT lần
// lúc getEspeakBridge() đầu rồi cache — phải set trước import pipertts.
process.env.PIPER_ESPEAK_BRIDGE ??= '0'

// ── Session seam — fake trong tests, Piper thật trong production ────────────

export interface PiperSynthSession {
	// Model path resolved (audit log) — manifest KHÔNG dùng (deterministic voice id)
	modelPath: string
	// Synth 1 line → wav bytes ở native sample rate Piper (22050 Hz vi medium)
	synth(text: string): Promise<Buffer>
}

export interface DubTtsDeps {
	// Load đúng 1 lần/run khi có line cần synth (session warm — không per call)
	createSynth(voice: string): Promise<PiperSynthSession>
}

// voice ↔ model 1:1 (§4.9: 1 speaker/model — đổi voice = chọn model id khác).
// Model identity dùng cho hash8 + manifest = voice id — deterministic trước
// load, không phụ thuộc modelsDir absolute path của máy.
export function dubModelKey(voice: string): string {
	return voice
}

// Production deps — dynamic import để pipeline module graph không kéo
// onnxruntime-node khi không chạy dub_tts (native addon load nặng).
async function resolvePiperSession(voice: string): Promise<PiperSynthSession> {
	const { PiperNativeTTS } = await import('pipertts')
	const modelsDir = piperModelsDir()
	const nativeDataDir = piperDataDir()
	await mkdir(modelsDir, { recursive: true })
	await mkdir(nativeDataDir, { recursive: true })
	// Voice forms (pipertts accepts): catalog id/alias, `hub:<slug>`,
	// piperhub.org URL, bare slug; custom voice = đường dẫn `.onnx` → modelPath.
	const tts =
		voice.endsWith('.onnx') || voice.endsWith('.onnx.json')
			? await PiperNativeTTS.load({ modelPath: voice, modelsDir, nativeDataDir })
			: await PiperNativeTTS.load({ model: voice, modelsDir, nativeDataDir })
	return {
		modelPath: tts.getModelPath(),
		synth: async (text) => {
			// normalizeAudio: false — giữ nguyên mức Piper raw; loudnorm mux_dub lo
			// loudness (peak-normalize per unit sẽ làm lệch tương đối giữa units)
			const result = await tts.synthesize(text, {
				...PIPER_SYNTH_PARAMS,
				outputFormat: 'wav',
				normalizeAudio: false
			})
			return Buffer.from(result.audio)
		}
	}
}

export const piperDeps: DubTtsDeps = { createSynth: resolvePiperSession }

const MAX_ATTEMPTS = 3 // per-line retry tối đa 3 attempt (Phụ lục A retry counts)

// Temp dir trong dub/tts — buffer synth trước ffmpeg normalize; rm trước & sau
// run. KHÔNG thuộc layout artifact §1.
const TTS_TEMP_DIR = '.tmp'

// 1 target synth = 1 line của 1 unit (dub-rhythm 01)
interface LineTarget {
	unitId: string
	lineIndex: number // 0-based trong unit.lines
	cueId: string
	text: string // đã trim — rỗng → silence, không gọi Piper
	file: string
	absPath: string
}

export async function runDubTts(ctx: StageContext, deps: DubTtsDeps = piperDeps): Promise<void> {
	await ctx.setPhase('synthesize')

	const plan = await readDubPlan(ctx.projectId)
	if (!plan) {
		throw stageError('synthesize', 'dub/plan.json không đọc được — dub_plan phải done trước', { stageId: 'dub_tts' })
	}
	const voice = ctx.config.voice
	if (!voice) {
		throw stageError('synthesize', 'voice rỗng — project config voice hoặc tts.defaultVoice phải có', {
			stageId: 'dub_tts'
		})
	}

	const units = plan.units
	const ttsDir = dubTtsDir(ctx.projectId)
	await mkdir(ttsDir, { recursive: true })
	await rm(path.join(ttsDir, TTS_TEMP_DIR), { recursive: true, force: true })

	const model = dubModelKey(voice)
	// Per-line target — hash8(text|voice|model) + unitId/lineNo = chính filename cache
	const targets: LineTarget[] = units.flatMap((unit) =>
		unit.lines.map((line, lineIndex) => {
			const text = line.text.trim()
			const file = lineWavFileName(unit.unitId, lineIndex, text, voice, model)
			return { unitId: unit.unitId, lineIndex, cueId: line.cueId, text, file, absPath: path.join(ttsDir, file) }
		})
	)

	// Cache lookup TRƯỚC khi đụng Piper — all cached → không load session.
	// Line text rỗng → silence tại chỗ (không cache miss, không synth).
	const cached = new Set<string>()
	for (const t of targets) {
		if (t.text === '') continue
		try {
			const s = await stat(t.absPath)
			if (s.isFile() && s.size > 0) cached.add(t.file)
		} catch {
			// miss — synth bên dưới
		}
	}
	const pending = targets.filter((t) => t.text !== '' && !cached.has(t.file))

	const tmpDir = path.join(ttsDir, TTS_TEMP_DIR)
	let session: PiperSynthSession | null = null
	try {
		if (pending.length > 0) {
			session = await deps.createSynth(voice)
			ctx.publishLog(`dub_tts: voice=${voice} model=${session.modelPath} cần synth ${pending.length}/${targets.length} line`)
		}

		let done = 0
		for (const t of targets) {
			done++
			const tag = `${t.unitId}#${t.lineIndex + 1} [${done}/${targets.length}]`
			if (t.text === '') {
				// Line rỗng → silence 0.1s (creator: TTS với ≤1 ký tự dễ bug) — ghi
				// trực tiếp chuẩn 44.1k mono s16, bỏ qua synth + normalize
				await Bun.write(t.absPath, silenceWavBytes())
				ctx.publishLog(`dub_tts: ${tag} text rỗng → silence (${t.file})`)
				ctx.publishProgress(Math.round((done / targets.length) * 100))
				continue
			}
			if (cached.has(t.file)) {
				ctx.publishLog(`dub_tts: ${tag} cached (${t.file})`)
				ctx.publishProgress(Math.round((done / targets.length) * 100))
				continue
			}

			// ── Retry per line — tối đa 3 attempt, sequential ────────────────────
			let audio: Buffer | null = null
			let lastError = ''
			for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
				try {
					audio = await session!.synth(t.text)
					break
				} catch (error) {
					lastError = error instanceof Error ? error.message : String(error)
				}
			}
			if (!audio) {
				throw stageError(
					'synthesize',
					`line ${t.unitId}#${t.lineIndex + 1} synth hỏng sau ${MAX_ATTEMPTS} attempt: ${lastError}`,
					{ stageId: 'dub_tts', unitId: t.unitId, lineIndex: t.lineIndex, attempts: MAX_ATTEMPTS, lastError }
				)
			}

			// ── Normalize mono s16le 44.1 kHz (Piper xuất 22050 Hz) qua ffmpeg ──
			const tmpWav = path.join(tmpDir, `${t.unitId}-${t.lineIndex + 1}.wav`)
			await mkdir(tmpDir, { recursive: true })
			await Bun.write(tmpWav, audio)
			const res = await runFfmpeg(
				['-y', '-i', tmpWav, '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', t.absPath],
				'synthesize',
				'ffmpeg (normalize dub)',
				{ onSpawn: (pid) => void ctx.setPid(pid) }
			)
				await ctx.setPid(null)
				ensureExit('synthesize', 'ffmpeg (normalize dub)', res, { unitId: t.unitId, lineIndex: t.lineIndex })

				// Cắt silence đầu/đuôi Piper bake sẵn (~200ms/biên) trước khi đo realDur
				const normalized = Buffer.from(await Bun.file(t.absPath).arrayBuffer())
				const trimmed = trimWavEdgeSilence(normalized)
				if (trimmed !== normalized) await Bun.write(t.absPath, trimmed)

				const realDur = await wavDurationSeconds(t.absPath)
			ctx.publishLog(
				`dub_tts: ${tag} synth ok realDur=${realDur !== null ? `${realDur.toFixed(2)}s` : '?'} (${t.file})`
			)
			ctx.publishProgress(Math.round((done / targets.length) * 100))
		}

		// ── Manifest PER LINE — realDur đo từ wav thật (decode WAV header);
		// entries dựng từ targets (== mọi line của mọi plan unit) nên hoàn chỉnh
		// theo cấu trúc; wav nào hỏng (không decode được) → HALT
		const entries: DubTtsManifestEntry[] = []
		for (const t of targets) {
			const realDur = await wavDurationSeconds(t.absPath)
			if (realDur === null) {
				throw stageError('synthesize', `wav line ${t.unitId}#${t.lineIndex + 1} hỏng — không đo được realDur (${t.file})`, {
					stageId: 'dub_tts',
					unitId: t.unitId,
					lineIndex: t.lineIndex,
					file: t.file
				})
			}
			entries.push({ unitId: t.unitId, lineIndex: t.lineIndex, cueId: t.cueId, file: t.file, realDur, voice, model })
		}
		const manifest: DubTtsManifest = { units: entries }
		await writeDubTtsManifest(ctx.projectId, manifest)

		// ── Orphan cleanup — dir == artifact layout (wav orphan từ key cũ khi đổi
		// voice/text dọn sạch; re-run ghi đè in-place, không tích rác)
		const keep = new Set<string>(['manifest.json', ...manifest.units.map((e) => e.file)])
		for (const entry of await readdir(ttsDir)) {
			if (keep.has(entry) || entry === TTS_TEMP_DIR) continue
			await rm(path.join(ttsDir, entry), { recursive: true, force: true })
		}
	} finally {
		await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
	}
}

// Executor — deps parameter là test seam (engine gọi run(ctx) không deps →
// Piper thật; tests inject fake synth không đụng model/network)
export const dubTtsStage: StageExecutor & { run(ctx: StageContext, deps?: DubTtsDeps): Promise<void> } = {
	run: (ctx: StageContext, deps?: DubTtsDeps) => runDubTts(ctx, deps)
}
