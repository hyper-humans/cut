// Timing + flags cho cues (ticket 06 — spec pipeline-step-spec §4.6 + Phụ lục A).
// Write-to-fit — KHÔNG forced alignment trong v1: timing neo hoàn toàn vào
// window speech gốc (zh word timestamps), LLM viết text vi vừa budget.
//
// start cue = mốc proportional TRONG window segment theo số ký tự đã đọc
// (cumChars/total — mọi start nằm trong [speechStart, speechEnd]);
// cues trong segment: end = start cue kế − gap (gap = 2 frames, fps từ
// metadata.json); cue cuối segment: end = max(speechEnd + extensionMin,
// start + minCueDuration); ceiling mọi cue: end = min(start + maxCueDuration,
// speechEnd + extensionMax, cue kế bắt đầu − gap, videoDuration).
//
// Vi phạm do clamp KHÔNG flag — clamp là hành vi tự sửa; flags chỉ cho anomaly
// KHÔNG tự sửa (chồng/đảo/ngoài duration video), enum chốt cứng:
// CPS_VIOLATION | OVERLAPS_NEXT_CUE | ORDER_REVERSED | OUTSIDE_DURATION.
// cps per cue informational cho subs gate UI. Guard duration > 0 (JSON-safe —
// không Infinity). Mọi phép đếm trên text NFC (caller truyền charLen NFC).
import type { CueFlag, TranscriptSegment } from '../types'

export interface SpeechWindow {
	start: number
	end: number
}

// ── Speech window — nguồn timing dùng chung build_subtitles + dub_plan ──────

// Speech window từ word timestamps (nguồn timing duy nhất — nguyên tắc 10):
// word đầu .start → word cuối .end. Segment không có words[] → fallback
// segment.start/end (defensive — normalize của transcribe luôn giữ words).
export function speechWindow(segment: TranscriptSegment): SpeechWindow {
	const words = segment.words ?? []
	if (words.length === 0) return { start: segment.start, end: segment.end }
	return { start: words[0].start, end: words[words.length - 1].end }
}

export interface TimingMeta {
	fps: number
	videoDuration: number
}

export interface TimingConstraints {
	cps: number
	minCueDuration: number
	maxCueDuration: number
	extensionMin: number
	extensionMax: number
}

export interface TimedCue {
	start: number
	end: number
	cps: number
	flags: CueFlag[]
}

const EPS = 1e-9
const CPS_DURATION_GUARD = 0.001 // seconds — duration ≤ 0 → cps hữu hạn, không Infinity

export function computeCps(chars: number, start: number, end: number): number {
	return chars / Math.max(end - start, CPS_DURATION_GUARD)
}

// ── Timing ──────────────────────────────────────────────────────────────────

export function assignCueTiming(
	cueChars: number[],
	window: SpeechWindow,
	meta: TimingMeta,
	constraints: TimingConstraints
): TimedCue[] {
	const n = cueChars.length
	if (n === 0) return []
	if (!(meta.fps > 0) || !Number.isFinite(meta.fps)) {
		throw new Error(`fps không hợp lệ trong metadata.json: ${meta.fps} — timing cần gap 2 frames`)
	}
	const gap = 2 / meta.fps
	const windowDur = Math.max(0, window.end - window.start)
	const total = cueChars.reduce((a, b) => a + b, 0)

	// Starts — mốc proportional trong window theo cumChars/total (total 0 → đều)
	const starts: number[] = new Array(n)
	let cum = 0
	for (let i = 0; i < n; i++) {
		const share = total > 0 ? cum / total : i / n
		starts[i] = window.start + windowDur * share
		cum += cueChars[i]
	}

	const cues: TimedCue[] = []
	for (let i = 0; i < n; i++) {
		const isLast = i === n - 1
		// end cơ sở: cue kế − gap / cue cuối theo công thức spec
		let end = isLast
			? Math.max(window.end + constraints.extensionMin, starts[i] + constraints.minCueDuration)
			: starts[i + 1] - gap
		// Ceiling 4 vế (clamp = tự sửa — không flag)
		end = Math.min(end, starts[i] + constraints.maxCueDuration, window.end + constraints.extensionMax, meta.videoDuration)

		const cps = computeCps(cueChars[i], starts[i], end)
		// Flags — anomaly còn lại sau construction, theo thứ tự enum chốt cứng
		const flags: CueFlag[] = []
		if (cps > constraints.cps + EPS) flags.push('CPS_VIOLATION')
		if (!isLast && end > starts[i + 1] + EPS) flags.push('OVERLAPS_NEXT_CUE')
		if (end < starts[i] - EPS) flags.push('ORDER_REVERSED')
		if (end > meta.videoDuration + EPS || starts[i] > meta.videoDuration + EPS) flags.push('OUTSIDE_DURATION')

		cues.push({ start: starts[i], end, cps, flags })
	}
	return cues
}
