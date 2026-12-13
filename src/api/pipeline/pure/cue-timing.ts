// Timing + flags cho cues (build-subtitles-refactor 05 — spec word-anchored +
// chống đè toàn cục, chốt trong .scratch/build-subtitles-refactor/issues/
// 05-timing-word-anchored-spec.md; chọn công thức bằng lab `timing-lab.ts` trên
// data thật — phương án "A hold" thắng B fillCap vì không linger sub trên scene
// mới, và thắng v1 proportional vì không đè chéo segment).
//
// Contract v2: `assignCueTiming(inputs, meta, constraints)` nhận danh sách cue
// TOÀN CỤC theo thứ tự segments trong translation.json (KHÔNG sort — thứ tự
// đảo là anomaly, ORDER_REVERSED lộ ra, không sửa im lặng). 1 chunk = 1 cue =
// 1 input; `window` = word anchor chunker biết trước (zh word timestamps);
// `chars` = charLen NFC của textFinal. Fallback segment thiếu words[]: chunker
// sinh window proportional theo ký tự trong segment window (spec 03 điểm 1) →
// cùng công thức, không nhánh riêng.
//
// Công thức per cue i (uniform, thay 2 nhánh mid/last của v1):
//
//   start     = window.start                          // word anchor — KHÔNG lead-in
//   speechEnd = window.end
//   base      = max(speechEnd + extensionMin, start + minCueDuration)
//   ceiling   = min(speechEnd + extensionMax, start + maxCueDuration,
//                   startCueKếToànCục − gap, videoDuration)  // bỏ vế khi hết cue kế
//   end       = min(base, ceiling)                    // clamp thắng khi xung đột
//   gap       = 2 / fps                               // metadata.json
//
// Ba behavior từ công thức: speech liền sát → end = nextStart − gap (cue out 2
// frames trước cue kế in — chuẩn Netflix, hết đè BY CONSTRUCTION kể cả khác
// segment); pause nhỏ (< extensionMin + gap) → fill gần hết pause; pause lớn →
// hold đúng extensionMin rồi tắt — KHÔNG linger theo extensionMax (BBC: không
// giữ quá ~1.5s sau speech, không kéo sang scene mới). Vế `start +
// maxCueDuration` sống thật: chunk dài 6.5–7s + hold 0.5s vượt 7s → clamp.
//
// Flags (enum 4 giữ nguyên — shape subtitles.json + gate UI đóng băng), theo
// thứ tự enum chốt cứng CUE_FLAGS:
//   CPS_VIOLATION     — per cue trên DURATION HIỂN THỊ THẬT end − start (gồm
//                       −gap clipping và hold); ngưỡng = cpsFlagThreshold
//                       (config — tách khỏi budget cps, ticket 06), KHÔNG còn
//                       budget cps làm ngưỡng flag.
//   OVERLAPS_NEXT_CUE — defensive assertion: dưới construction không thể fire
//                       (end ≤ nextStart − gap luôn); giữ cho bug nội bộ /
//                       nguồn timing tương lai (VD import sub ngoài).
//   ORDER_REVERSED    — detector word timestamps non-monotonic (ASR garbage
//                       làm ceiling < start). 0 trên data sạch.
//   OUTSIDE_DURATION  — thu hẹp: end đã bị ceiling bởi videoDuration nên chỉ
//                       còn start > videoDuration fire được; giữ cả 2 vế check
//                       làm defensive.
// Vi phạm do clamp KHÔNG flag (user chốt): cue dưới minCueDuration sau clamp →
// nhận. cps per cue informational cho subs gate UI. Guard duration > 0 (JSON-
// safe — không Infinity). Mọi phép đếm trên text NFC (caller truyền charLen).
import type { CueFlag, TranscriptSegment } from '../types'

// ── Speech window — nguồn timing dùng chung build_subtitles + dub_plan ──────

export interface SpeechWindow {
	start: number
	end: number
}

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

// TimingConstraints — flag ngưỡng TÁCH KHỎI budget: `cpsFlagThreshold` quyết
// CPS_VIOLATION (ticket 06); budget `cps` không còn vai trò ở timing (caller
// truyền SubtitleConstraint trực tiếp — fields thừa bỏ qua, structural typing).
export interface TimingConstraints {
	cpsFlagThreshold: number
	minCueDuration: number
	maxCueDuration: number
	extensionMin: number
	extensionMax: number
}

// 1 cue đầu vào toàn cục — window word-anchor của chunk + số ký tự NFC của
// textFinal (stage tính bằng charLen trước khi gọi)
export interface CueTimingInput {
	window: SpeechWindow
	chars: number
}

export interface TimedCue {
	start: number
	end: number
	cps: number
	flags: CueFlag[]
}

const EPS = 1e-9
const CPS_DURATION_GUARD = 0.001 // seconds — duration ≤ 0 → cps hữu hạn, không Infinity
const GAP_FRAMES = 2 // cue out 2 frames trước cue kế in — chuẩn Netflix

export function computeCps(chars: number, start: number, end: number): number {
	return chars / Math.max(end - start, CPS_DURATION_GUARD)
}

// ── Timing v2 — word-anchored + clamp toàn cục ──────────────────────────────

export function assignCueTiming(
	inputs: readonly CueTimingInput[],
	meta: TimingMeta,
	constraints: TimingConstraints
): TimedCue[] {
	if (!(meta.fps > 0) || !Number.isFinite(meta.fps)) {
		throw new Error(`fps không hợp lệ trong metadata.json: ${meta.fps} — timing cần gap 2 frames`)
	}
	const gap = GAP_FRAMES / meta.fps
	const cues: TimedCue[] = []
	for (let i = 0; i < inputs.length; i++) {
		const { window, chars } = inputs[i]
		const start = window.start // word anchor — KHÔNG lead-in
		const speechEnd = window.end
		const base = Math.max(speechEnd + constraints.extensionMin, start + constraints.minCueDuration)
		// Clamp toàn cục: startCueKếToànCục tính kể cả khác segment — cue kế là
		// input kế trong danh sách (thứ tự translation.json, KHÔNG sort)
		const nextStart = i + 1 < inputs.length ? inputs[i + 1].window.start : Number.POSITIVE_INFINITY
		const ceiling = Math.min(
			speechEnd + constraints.extensionMax,
			start + constraints.maxCueDuration,
			nextStart - gap,
			meta.videoDuration
		)
		const end = Math.min(base, ceiling)

		const cps = computeCps(chars, start, end)
		// Flags — anomaly còn lại sau construction, theo thứ tự enum chốt cứng
		const flags: CueFlag[] = []
		if (cps > constraints.cpsFlagThreshold + EPS) flags.push('CPS_VIOLATION')
		if (i + 1 < inputs.length && end > inputs[i + 1].window.start + EPS) flags.push('OVERLAPS_NEXT_CUE')
		if (end < start - EPS) flags.push('ORDER_REVERSED')
		if (end > meta.videoDuration + EPS || start > meta.videoDuration + EPS) flags.push('OUTSIDE_DURATION')

		cues.push({ start, end, cps, flags })
	}
	return cues
}
