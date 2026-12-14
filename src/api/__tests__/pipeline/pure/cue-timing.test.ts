// Tests timing v2 (build-subtitles-refactor 05 + 06 — spec word-anchored +
// chống đè toàn cục, .scratch/build-subtitles-refactor/issues/
// 05-timing-word-anchored-spec.md): contract TOÀN CỤC — danh sách cue theo thứ
// tự segments translation.json (KHÔNG sort), start = word anchor (KHÔNG
// lead-in), end = min(base, ceiling) với ceiling gồm startCueKếToànCục − gap,
// gap 2 frames. CPS_VIOLATION ngưỡng cpsFlagThreshold (tách budget/flag —
// ticket 06); vi phạm do clamp KHÔNG flag (user chốt). Kỳ vọng số là literal
// tính tay theo công thức spec. Golden chạy trên data THẬT project 08a61737
// (fixture + textFinal lab ticket 04).
import { describe, expect, test } from 'bun:test'

import { assignCueTiming, computeCps } from '@api/pipeline/pure/cue-timing'
import { CUE_FLAGS } from '@api/pipeline/types'
import { charLen, normalizeText } from '@api/pipeline/pure/line-split'
import {
	chunkZhSegment,
	mergeShortChunks,
	mechanicalSplitChunk,
} from '@api/pipeline/pure/zh-chunk'

import { FRAG_MERGED_MAX_CHARS } from '@api/pipeline/pure/zh-chunk'
import { REAL_SEGMENTS, REAL_TEXT_FINALS } from '@api/__tests__/pipeline/pure/zh-chunk-fixture.test-helper'

// Constraints timing — đúng DEFAULT_GLOBAL_CONFIG vi sau ticket 06
const CONSTRAINTS = {
	cpsFlagThreshold: 20,
	minCueDuration: 0.833,
	maxCueDuration: 7,
	extensionMin: 0.5,
	extensionMax: 2,
}

const timing = (
	windows: Array<{ start: number; end: number }>,
	chars: number[],
	opts: {
		fps?: number
		videoDuration?: number
		constraints?: typeof CONSTRAINTS
	} = {}
) =>
	assignCueTiming(
		windows.map((window, i) => ({ window, chars: chars[i] })),
		{ fps: opts.fps ?? 25, videoDuration: opts.videoDuration ?? 3600 },
		opts.constraints ?? CONSTRAINTS
	)

describe('computeCps', () => {
	test('chars / duration; duration ≤ 0 → guard 0.001s (JSON-safe, không Infinity)', () => {
		expect(computeCps(40, 10, 14)).toBeCloseTo(10, 6) // 40 / 4
		expect(Number.isFinite(computeCps(40, 5, 5))).toBe(true)
	})
})

describe('assignCueTiming v2 — công thức A hold (mỗi vế 1 case)', () => {
	test('1 cue (không cue kế → bỏ vế nextStart): end = max(speechEnd + extMin, start + minDur)', () => {
		const out = timing([{ start: 10, end: 14 }], [40])
		expect(out).toHaveLength(1)
		expect(out[0].start).toBe(10) // word anchor — KHÔNG lead-in
		expect(out[0].end).toBe(14.5) // max(14.5, 10.833); ceiling min(16, 17, ∞, 3600)
		expect(out[0].cps).toBeCloseTo(40 / 4.5, 6)
		expect(out[0].flags).toEqual([])
	})

	test('speech liền sát → end = nextStart − gap (gap 2 frames fps 25 = 0.08) — hết đè by construction', () => {
		const out = timing([{ start: 10, end: 14 }, { start: 14, end: 20 }], [40, 40])
		expect(out[0].end).toBeCloseTo(13.92, 9) // ceiling nextStart − gap bite
		expect(out[1].end).toBe(20.5) // max(20.5, 14.833); ceiling min(22, 21, ∞, 3600)
	})

	test('gap theo fps khác (fps 50 → gap 0.04)', () => {
		const out = timing([{ start: 10, end: 14 }, { start: 14, end: 20 }], [40, 40], { fps: 50 })
		expect(out[0].end).toBeCloseTo(13.96, 9)
	})

	test('pause nhỏ (< extMin + gap) → fill gần hết pause: end = nextStart − gap', () => {
		const out = timing([{ start: 10, end: 14 }, { start: 14.3, end: 20 }], [40, 40])
		expect(out[0].end).toBeCloseTo(14.22, 9) // 14.3 − 0.08 (base 14.5 thua ceiling)
	})

	test('pause lớn → hold ĐÚNG extMin rồi tắt — KHÔNG linger theo extensionMax (B thua lab)', () => {
		const out = timing([{ start: 10, end: 14 }, { start: 20, end: 24 }], [40, 40])
		expect(out[0].end).toBe(14.5) // speechEnd + 0.5 — không phải 14 + 2 = 16
	})

	test('minCueDuration thắng khi window quá ngắn', () => {
		const out = timing([{ start: 2, end: 2.1 }], [10])
		expect(out[0].end).toBeCloseTo(2.833, 9) // max(2.6, 2.833); ceiling min(4.1, 9, ∞, 3600)
	})
})

describe('assignCueTiming v2 — ceiling + clamp không flag', () => {
	test('clamp maxCueDuration: window dài → end = start + 7', () => {
		const out = timing([{ start: 0, end: 20 }], [84])
		expect(out[0].end).toBe(7) // base 20.5 → ceiling min(22, 7, ∞, 3600)
		expect(out[0].flags).toEqual([])
	})

	test('clamp videoDuration: end về duration video — không flag OUTSIDE_DURATION', () => {
		const out = timing([{ start: 98, end: 99 }], [10], { videoDuration: 99.3 })
		// base 99.5 → ceiling min(101, 105, ∞, 99.3); cps 10/1.3 < 20
		expect(out[0].end).toBe(99.3)
		expect(out[0].flags).toEqual([])
	})

	test('cue ngắn sau clamp KHÔNG flag (user chốt — case thật cuối video)', () => {
		const out = timing([{ start: 59.59, end: 59.98 }], [6], { videoDuration: 60 })
		// base 60.48 → ceiling videoDuration 60 → dur 0.41 < minCueDuration — nhận
		expect(out[0].end).toBe(60)
		expect(out[0].end - out[0].start).toBeLessThan(CONSTRAINTS.minCueDuration)
		expect(out[0].flags).toEqual([])
	})

	test('OVERLAPS_NEXT_CUE defensive: construction sạch không thể fire', () => {
		const out = timing(
			[{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 3 }],
			[50, 50, 50]
		)
		for (const cue of out) expect(cue.flags).not.toContain('OVERLAPS_NEXT_CUE')
	})
})

describe('assignCueTiming v2 — flags anomaly + ngưỡng cpsFlagThreshold', () => {
	test('cps 17–20 KHÔNG flag (budget cps 17 không còn là ngưỡng — ticket 06)', () => {
		// 47 chars / 2.4s = 19.58 cps — vượt budget 17, dưới ngưỡng flag 20
		const out = timing([{ start: 0, end: 1.9 }], [47])
		expect(out[0].end).toBeCloseTo(2.4, 9) // max(2.4, 0.833)
		expect(out[0].cps).toBeGreaterThan(17)
		expect(out[0].cps).toBeLessThan(20)
		expect(out[0].flags).toEqual([])
	})

	test('cps > cpsFlagThreshold → CPS_VIOLATION (per cue, duration hiển thị thật)', () => {
		// 50 chars / 2.4s = 20.83 cps
		const out = timing([{ start: 0, end: 1.9 }], [50])
		expect(out[0].end).toBeCloseTo(2.4, 9)
		expect(out[0].cps).toBeCloseTo(50 / 2.4, 6)
		expect(out[0].flags).toEqual(['CPS_VIOLATION'])
	})

	test('ORDER_REVERSED: window kế NHỎ hơn (word timestamps non-monotonic — ASR garbage)', () => {
		const out = timing([{ start: 10, end: 12 }, { start: 5, end: 8 }], [40, 40])
		// cue 0: ceiling nextStart − gap = 4.92 < start 10 → end < start; duration
		// âm → guard 0.001 → cps 40000 > 20 (CPS_VIOLATION cũng đúng — thứ tự enum)
		expect(out[0].end).toBeCloseTo(4.92, 9)
		expect(out[0].flags).toEqual(['CPS_VIOLATION', 'ORDER_REVERSED'])
	})

	test('OUTSIDE_DURATION: window ngoài duration video (degenerate — 3 anomaly cùng lúc)', () => {
		const out = timing([{ start: 120, end: 122 }], [40], { videoDuration: 100 })
		// ceiling videoDuration 100 → end < start; start > duration; cps huge
		expect(out[0].end).toBe(100)
		expect(out[0].flags).toEqual(['CPS_VIOLATION', 'ORDER_REVERSED', 'OUTSIDE_DURATION'])
	})

	test('fps không hợp lệ → throw (gap 2 frames cần fps)', () => {
		expect(() =>
			assignCueTiming([{ window: { start: 0, end: 1 }, chars: 10 }], { fps: 0, videoDuration: 60 }, CONSTRAINTS)
		).toThrow('fps')
	})

	test('flags luôn là subset có thứ tự của enum chốt cứng', () => {
		expect(CUE_FLAGS).toEqual(['CPS_VIOLATION', 'OVERLAPS_NEXT_CUE', 'ORDER_REVERSED', 'OUTSIDE_DURATION'])
		const out = timing([{ start: 120, end: 122 }], [40], { videoDuration: 100 })
		for (const cue of out) for (const flag of cue.flags) expect(CUE_FLAGS).toContain(flag)
	})
})

// ── Golden — data thật project 08a61737 (fps 30, videoDuration 60) ──────────

describe('golden timing — 11 segments thật + textFinal lab (08a61737)', () => {
	const FPS = 30
	const VIDEO_DURATION = 60
	const GAP = 2 / FPS

	// Chunk pipeline như stage (không LLM — overCapNoPunct resolve mechanical,
	// cùng lab ticket 04 → textFinals khớp chunks theo thứ tự)
	const inputs: Array<{ window: { start: number; end: number }; chars: number; segmentId: string; text: string }> = []
	for (const seg of REAL_SEGMENTS) {
		let chunks = mergeShortChunks(chunkZhSegment(seg, { maxCueDuration: 7, minCueDuration: 0.833, cps: 20 }), {
			maxCueDuration: 7,
			minCueDuration: 0.833,
			cps: 20,
		})
		// mirror stage (dub-quality 10): flagged ≤ FRAG_MERGED_MAX_CHARS skip resolve
		chunks = chunks.flatMap((c) =>
			c.overCapNoPunct && charLen(c.text) > FRAG_MERGED_MAX_CHARS
				? mechanicalSplitChunk(c, seg.words ?? [], { maxCueDuration: 7, minCueDuration: 0.833, cps: 20 })
				: [c]
		)
		const texts = REAL_TEXT_FINALS[seg.id]
		expect(texts).toHaveLength(chunks.length) // lab textFinals khớp chunk layout
		chunks.forEach((c, i) => {
			const nfc = normalizeText(texts[i])
			inputs.push({ window: c.window, chars: charLen(nfc), segmentId: seg.id, text: nfc })
		})
	}
	const timed = assignCueTiming(
		inputs.map(({ window, chars }) => ({ window, chars })),
		{ fps: FPS, videoDuration: VIDEO_DURATION },
		CONSTRAINTS
	)

	test('20 cues toàn cục theo thứ tự translation.json (không sort)', () => {
		expect(timed).toHaveLength(20)
		for (let i = 1; i < inputs.length; i++) {
			// word anchor: start cue = start word đầu chunk — giữ nguyên thứ tự
			expect(timed[i].start).toBeCloseTo(inputs[i].window.start, 9)
		}
	})

	test('0 đè chéo segment — end ≤ start cue kế toàn cục (bug gốc 8 đè → 0)', () => {
		for (let i = 1; i < inputs.length; i++) {
			expect(timed[i - 1].end).toBeLessThanOrEqual(timed[i].start)
			if (inputs[i].segmentId !== inputs[i - 1].segmentId) {
				// ranh giới segment: cue out ≥ gap trước cue kế in (kể cả liền sát)
				expect(timed[i - 1].end).toBeLessThanOrEqual(timed[i].start - GAP + 1e-9)
			}
		}
	})

	test('0 OVERLAPS / ORDER_REVERSED / OUTSIDE_DURATION trên data sạch', () => {
		for (const cue of timed) {
			expect(cue.flags).not.toContain('OVERLAPS_NEXT_CUE')
			expect(cue.flags).not.toContain('ORDER_REVERSED')
			expect(cue.flags).not.toContain('OUTSIDE_DURATION')
		}
	})

	test('CPS flags chỉ cue thật dày đặc (cps thực > 20); vùng 17–20 không flag', () => {
		const flagged = timed.filter((c) => c.flags.includes('CPS_VIOLATION'))
		expect(flagged).toHaveLength(2) // dub-quality 10: fragment merge khử 1 flag lab 04 (cps 2 cue gộp = trung bình trọng số)
		timed.forEach((cue, i) => {
			const realCps = inputs[i].chars / Math.max(cue.end - cue.start, 0.001)
			if (cue.flags.includes('CPS_VIOLATION')) expect(realCps).toBeGreaterThan(20)
			else expect(realCps).toBeLessThanOrEqual(20)
		})
		// structural kinh điển (lab 04 — budget 21 < thuật ngữ 33): flag là THẬT
		const dense = timed.filter((c) => c.flags.includes('CPS_VIOLATION'))
		expect(dense.some((c) => c.end - c.start > 0)).toBe(true)
	})

	test('cue ngắn sau clamp KHÔNG flag — fragment "nhưng…" 0.41s đã GỘP vào cue trước (dub-quality 10)', () => {
		// cũ: cue cuối "nhưng…" 0.41s (user chốt chấp nhận) — fragment merge giờ
		// nối tail "却始终……" vào "大片漆黑组织…" → cue cuối kéo dài tới videoDuration
		const last = timed.length - 1
		expect(inputs[last].text).toBe('mảng đen vẫn ngọ nguậy, nhưng…')
		expect(timed[last].start).toBeCloseTo(57.51, 2)
		expect(timed[last].end).toBe(60)
		expect(timed[last].flags).toEqual([])
		// 1 cue dưới minCueDuration sau clamp (fill pause) — không flag
		let underMin = 0
		for (const cue of timed) if (cue.end - cue.start < CONSTRAINTS.minCueDuration - 1e-9) underMin++
		expect(underMin).toBe(1)
		for (const cue of timed) {
			if (cue.end - cue.start < CONSTRAINTS.minCueDuration - 1e-9) {
				expect(cue.flags.filter((f) => f !== 'CPS_VIOLATION')).toEqual([])
			}
		}
	})

	test('pause lớn hold đúng extMin — ranh giới seg-003→004→005 (gap 0.72s / 8.47s)', () => {
		// seg-003 chunk cuối (cue #6): next start cách lớn → hold speechEnd + 0.5
		const idxSeg4 = inputs.findIndex((c) => c.segmentId === 'seg-004')
		expect(timed[idxSeg4 - 1].end).toBeCloseTo(inputs[idxSeg4 - 1].window.end + 0.5, 9) // gap 0.72s — hold
		expect(timed[idxSeg4].end).toBeCloseTo(inputs[idxSeg4].window.end + 0.5, 9) // gap 8.47s — hold
		// seg-004→005: KHÔNG linger tới extensionMax (cue B treo 3.56s trên scene mới đã chết)
		expect(timed[idxSeg4].end).toBeLessThan(inputs[idxSeg4].window.end + 2)
	})
})
