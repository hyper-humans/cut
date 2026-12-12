// Stage separate (pipeline-step-spec §4.2): original.wav → demucs two-stems
// (uvx demucs --two-stems=vocals, model htdemucs từ global config) → rename
// stems vocal.wav / background.wav, normalize ffmpeg 44.1 kHz stereo s16le
// bất kể nguồn/tool (demucs xuất float — luôn normalize, idempotent). Phases:
// load → infer → normalize. Device auto-detect cuda→mps→cpu (config
// separate.device = escape hatch). v1 KHÔNG progress % (spec cấm — chỉ log
// lines demucs + phase events). Luôn chạy cho mọi project.
import { readdir, rm, stat } from 'node:fs/promises'
import * as path from 'node:path'

import { backgroundWavPath, originalWavPath, vocalWavPath } from '../artifacts'
import { ensureExit, runFfmpeg, runToolSpawn, stageError } from '../spawn'
import type { StageContext, StageExecutor } from '../engine'

// Chunked inference — ticket 02: production guide file dài CPU có thể hang,
// dùng flag `--segment` của demucs (giây/segment — bounds memory). Hằng số
// thuật toán hardcode (nguyên tắc 12 pipeline-step-spec), không config.
// 7 (int — flag chỉ nhận int) ≤ trained segment của htdemucs (Transformer,
// max 7.8s): demucs TỪ CHỐI segment lớn hơn max trained — đã verify thật.
export const SEGMENT_SECONDS = 7

// Thư mục tạm cho stems demucs trong project dir — KHÔNG thuộc layout artifact
// §1, rm trước & sau run (fail lẫn thành công).
const DEMUCS_TEMP_DIR = '.demucs'

// ── Device auto-detect (spec §0 nguyên tắc 11 + §4.2) ───────────────────────
// cuda: nvidia-smi có trên PATH + exit 0; mps: macOS; còn lại cpu.
// Config `separate.device` !== 'auto' → dùng nguyên (escape hatch force).

export interface DeviceProbe {
	platform: string
	hasCuda: () => Promise<boolean>
}

export async function resolveDevice(configured: string, probe: DeviceProbe): Promise<'cuda' | 'mps' | 'cpu'> {
	if (configured === 'cuda' || configured === 'mps' || configured === 'cpu') return configured
	if (await probe.hasCuda()) return 'cuda'
	if (probe.platform === 'darwin') return 'mps'
	return 'cpu'
}

// nvidia-smi có trên PATH + exit 0 (driver sống) — spawn thật, timeout ngắn
export async function detectCuda(): Promise<boolean> {
	if (!Bun.which('nvidia-smi')) return false
	try {
		const res = await runToolSpawn('nvidia-smi', [], 'load', 'nvidia-smi', { timeoutMs: 10_000 })
		return res.exitCode === 0
	} catch {
		return false // timeout/không spawn được → coi như không có CUDA
	}
}

// ── Normalize — ffmpeg chuẩn hoá stem thành 44.1 kHz stereo s16le ───────────

export interface SpawnIo {
	publishLog?: (line: string) => void
	setPid?: (pid: number | null) => Promise<void>
}

export async function normalizeStem(srcWav: string, dstWav: string, io: SpawnIo = {}): Promise<void> {
	const res = await runFfmpeg(
		['-y', '-i', srcWav, '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', dstWav],
		'normalize',
		'ffmpeg (normalize)',
		{
			onStderrLine: (line) => io.publishLog?.(line),
			onSpawn: (pid) => void io.setPid?.(pid)
		}
	)
	await io.setPid?.(null)
	ensureExit('normalize', 'ffmpeg (normalize)', res, { source: srcWav })
}

// ── Executor ────────────────────────────────────────────────────────────────

export const separateStage: StageExecutor = {
	run: async (ctx: StageContext) => {
		const io: SpawnIo = { publishLog: ctx.publishLog, setPid: ctx.setPid }

		// ── Phase load — input present + resolve device ────────────────────────
		await ctx.setPhase('load')
		const originalPath = originalWavPath(ctx.projectId)
		try {
			const s = await stat(originalPath)
			if (!s.isFile() || s.size === 0) throw new Error('original.wav rỗng')
		} catch {
			throw stageError('load', 'original.wav không đọc được — demux phải done trước', { stageId: 'separate' })
		}
		// Ticket 05: model/device từ ctx.config (project row materialized)
		const device = await resolveDevice(ctx.config.separate.device, {
			platform: process.platform,
			hasCuda: detectCuda
		})
		ctx.publishLog(`separate: device=${device} model=${ctx.config.separate.model}`)

		// ── Phase infer — uvx demucs two-stems ─────────────────────────────────
		await ctx.setPhase('infer')
		const demucsDir = path.join(ctx.projectDir, DEMUCS_TEMP_DIR)
		await rm(demucsDir, { recursive: true, force: true }) // re-run ghi đè sạch
		try {
			const res = await runToolSpawn(
				'uvx',
				[
					// demucs 4.1.0 khai báo numpy CHỈ cho darwin-x86_64 — arm64/linux
					// thiếu → `import numpy` crash ở demucs.transformer. `uvx --with
					// numpy` hoàn thiện ephemeral env (vẫn uvx, không venv tay).
					'--with',
					'numpy',
					'demucs',
					'--two-stems=vocals',
					'-n',
					ctx.config.separate.model,
					'--device',
					device,
					'--segment',
					String(SEGMENT_SECONDS), // chunked inference — file dài CPU không hang
					'--out',
					demucsDir,
					originalPath
				],
				'infer',
				'uvx demucs',
				{
					// demucs stdout + stderr per line → log events (taxonomy §7 —
					// stdout per spec; stderr cũng log vì demucs/tqdm ghi stderr)
					onStdoutLine: (line) => ctx.publishLog(line),
					onStderrLine: (line) => ctx.publishLog(line),
					onSpawn: (pid) => void ctx.setPid(pid)
					// không timeout — inference vài phút/giờ tuỳ máy; sweep kill khi restart
				}
			)
			await ctx.setPid(null)
			ensureExit('infer', 'uvx demucs', res, { model: ctx.config.separate.model, device })

			// Stems demucs: <out>/<model>/<track>/vocals.wav + no_vocals.wav
			// (track = tên file input không extension — original.wav → 'original')
			const stemDir = path.join(demucsDir, ctx.config.separate.model, 'original')
			const vocalsPath = path.join(stemDir, 'vocals.wav')
			const noVocalsPath = path.join(stemDir, 'no_vocals.wav')
			for (const stem of [vocalsPath, noVocalsPath]) {
				try {
					await stat(stem)
				} catch {
					const entries = await readdir(stemDir).catch(() => [] as string[])
					throw stageError('infer', `demucs không sinh stem ${path.basename(stem)}`, {
						model: ctx.config.separate.model,
						stemDir,
						found: entries
					})
				}
			}

			// ── Phase normalize — luôn chuẩn hoá, idempotent (§4.2 chốt cứng) ────
			await ctx.setPhase('normalize')
			const vocalOut = vocalWavPath(ctx.projectId)
			const backgroundOut = backgroundWavPath(ctx.projectId)
			try {
				await normalizeStem(vocalsPath, vocalOut, io)
				await normalizeStem(noVocalsPath, backgroundOut, io)
			} catch (error) {
				// Không artifact nửa vời (§2.1) — stems ghi ra project root bị dọn
				await rm(vocalOut, { force: true }).catch(() => {})
				await rm(backgroundOut, { force: true }).catch(() => {})
				throw error
			}
		} finally {
			// Temp demucs không thuộc layout artifact — dọn cả khi fail
			await rm(demucsDir, { recursive: true, force: true }).catch(() => {})
		}
	}
}
