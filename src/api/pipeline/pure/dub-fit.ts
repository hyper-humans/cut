// Pure fit algorithm dub_fit (pipeline-step-spec §4.10 — ticket 07): per unit
// rẻ → đắt — (1) absorb vào gap kế, (2) speed atempo round 0.05 clamp
// [1.0, maxSpeed] giữ 1.0 khi vượt ≤ tolerance, (3) truncate tail + fade 50ms
// → OVER_WINDOW khi cả maxSpeed cũng không đủ. Flags mềm — không halt. Placement:
// unit đặt tại window.start; ghép 1 pass ffmpeg filter_complex (adelay per unit
// + amix trên base silence). Pure — executor (stages/dub-fit.ts) lo ffmpeg.
import type { DubFitFlag } from '../types'

export interface FitUnitConfig {
	absorbRatio: number
	gapFloor: number
	speedTolerance: number
	maxSpeed: number
}

// Quyết fit 1 unit — input từ plan (window) + manifest (realDur) + config
export interface FitDecisionInput {
	windowStart: number
	windowEnd: number
	realDur: number
	// window.start của unit kế — null = unit cuối (bỏ qua absorb, §4.10)
	nextWindowStart: number | null
	config: FitUnitConfig
}

export interface FitDecision {
	absorbedMs: number
	speed: number // 1.0 luôn khi không cần; round bước 0.05; clamp [1.0, maxSpeed]
	// Độ dài audio mục tiêu sau xử lý: fittedDur tính toán (giây). Truncated →
	// đúng bằng available (windowDur + absorbed); fittedDur measured do executor.
	targetDur: number
	truncated: boolean
	flags: DubFitFlag[]
}

// Round bước 0.05 (Phụ lục A) — nearest grid point
function roundSpeed(raw: number): number {
	return Math.round(raw / 0.05) * 0.05
}

// ── decideUnitFit — thuật toán §4.10 ────────────────────────────────────────
// 1. Absorb: chỉ khi có unit kế VÀ realDur > windowDur; gap clamp ≥ 0 (speech
//    windows không overlap, phòng trường hợp hiếm); absorbable =
//    min(absorbRatio × gap, gap − gapFloor) clamp ≥ 0 (gap ≤ gapFloor → 0).
// 2. Speed: vượt > speedTolerance → speed = realDur/available round 0.05,
//    clamp [1.0, maxSpeed]; vượt ≤ tolerance giữ 1.0 (bleed vào silence chấp nhận).
// 3. Truncate: fittedDur vẫn vượt available + tolerance → cắt về available
//    (fade 50ms ở executor); realDur/maxSpeed > available → cả maxSpeed cũng
//    không đủ → thêm OVER_WINDOW (window quá nhỏ — báo hiệu data, mềm).
export function decideUnitFit(input: FitDecisionInput): FitDecision {
	const { windowStart, windowEnd, realDur, nextWindowStart, config } = input
	const windowDur = windowEnd - windowStart

	let absorbed = 0
	if (nextWindowStart !== null && realDur > windowDur) {
		const gap = Math.max(0, nextWindowStart - windowEnd)
		absorbed = Math.max(0, Math.min(config.absorbRatio * gap, gap - config.gapFloor))
	}
	const available = windowDur + absorbed
	const flags: DubFitFlag[] = absorbed > 0 ? ['ABSORBED'] : []

	let speed = 1.0
	if (realDur - available > config.speedTolerance) {
		// available > 0 luôn với speech windows (windowDur > 0); windowDegenerate
		// (0) → raw Infinity → clamp về maxSpeed — truncate về 0, deterministic
		speed = Math.min(config.maxSpeed, Math.max(1.0, roundSpeed(realDur / available)))
	}

	const fittedDur = realDur / speed
	let targetDur = fittedDur
	let truncated = false
	if (fittedDur - available > config.speedTolerance) {
		targetDur = available
		truncated = true
		flags.push('TRUNCATED')
		if (realDur / config.maxSpeed > available) flags.push('OVER_WINDOW')
	}

	return {
		absorbedMs: Math.round(absorbed * 1000),
		speed,
		targetDur,
		truncated,
		flags
	}
}

// ── Placement — delay ms integer cho adelay ─────────────────────────────────

export function delayMsOf(windowStart: number): number {
	return Math.round(windowStart * 1000)
}

// ── Ghép 1 pass — filter_complex golden ─────────────────────────────────────
// Inputs (do executor lắp đúng thứ tự): 0..N-1 = wav per unit (đã xử lý atempo/
// truncate nếu cần — mix chỉ adelay), input N = base silence
// anullsrc=r=<sampleRate>:cl=mono:d=<duration>. amix duration=first (base đầu
// tiên) + normalize=0 (không tự chỉnh volume — gain là việc mux_dub).

export interface MixFilterResult {
	filterComplex: string | null // null khi 0 units — mix = base silence trần
	outputLabel: string | null
	baseInputIndex: number // N (index input base silence)
}

export function buildFitMixFilter(units: Array<{ delayMs: number }>, sampleRate = 44100): MixFilterResult {
	const n = units.length
	if (n === 0) return { filterComplex: null, outputLabel: null, baseInputIndex: 0 }

	const parts: string[] = []
	units.forEach((u, i) => {
		parts.push(`[${i}:a]adelay=${u.delayMs}:all=1[d${i}]`)
	})
	const mixInputs = [`[${n}:a]`, ...units.map((_, i) => `[d${i}]`)].join('')
	parts.push(`${mixInputs}amix=inputs=${n + 1}:duration=first:normalize=0[out]`)
	return { filterComplex: parts.join(';'), outputLabel: '[out]', baseInputIndex: n }
}
