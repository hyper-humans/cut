// Tests timing + flags (ticket 06 — spec pipeline-step-spec §4.6 + Phụ lục A):
// multi-cue chia window PROPORTIONAL theo số ký tự; start cue = mốc proportional
// trong window segment; cues trong segment end = start cue kế − gap (gap 2
// frames, fps từ metadata.json); cue cuối segment end = max(speechEnd +
// extensionMin, start + minCueDuration); ceiling end = min(start + maxCueDuration,
// speechEnd + extensionMax, cue kế − gap, videoDuration). Vi phạm do clamp KHÔNG
// flag; flags chỉ cho anomaly không tự sửa: CPS_VIOLATION | OVERLAPS_NEXT_CUE |
// ORDER_REVERSED | OUTSIDE_DURATION (enum chốt cứng). cps per cue; mọi phép đếm
// trên NFC. Kỳ vọng số là literal tính tay theo công thức spec.
import { describe, expect, test } from 'bun:test'

import { assignCueTiming, computeCps } from '@api/pipeline/pure/cue-timing'
import { CUE_FLAGS } from '@api/pipeline/types'

const CONSTRAINTS = { cps: 17, minCueDuration: 0.625, maxCueDuration: 7, extensionMin: 0.5, extensionMax: 2 }

const timing = (
	cueChars: number[],
	opts: {
		speechStart: number
		speechEnd: number
		fps?: number
		videoDuration?: number
		constraints?: typeof CONSTRAINTS
	}
) =>
	assignCueTiming(cueChars, { start: opts.speechStart, end: opts.speechEnd }, {
		fps: opts.fps ?? 25,
		videoDuration: opts.videoDuration ?? 3600
	}, opts.constraints ?? CONSTRAINTS)

describe('computeCps', () => {
	test('chars / duration; duration ≤ 0 → guard 0.001s (JSON-safe, không Infinity)', () => {
		expect(computeCps(40, 10, 14)).toBeCloseTo(10, 6) // 40 / 4
		expect(Number.isFinite(computeCps(40, 5, 5))).toBe(true)
	})
})

describe('assignCueTiming — mốc proportional trong window + gap 2 frames', () => {
	test('1 cue: start = speechStart; end = max(speechEnd + extMin, start + minDur) — không flag', () => {
		const out = timing([40], { speechStart: 10, speechEnd: 14 })
		expect(out).toHaveLength(1)
		expect(out[0].start).toBe(10)
		expect(out[0].end).toBe(14.5) // max(14.5, 10.625); ceiling min(14.5, 17, 16, 3600)
		expect(out[0].cps).toBeCloseTo(40 / 4.5, 6)
		expect(out[0].flags).toEqual([])
	})

	test('2 cues proportional theo ký tự 30/40 (window 5s, fps 25 → gap 0.08)', () => {
		const out = timing([30, 10], { speechStart: 0, speechEnd: 5 })
		expect(out[0].start).toBe(0)
		expect(out[1].start).toBeCloseTo(3.75, 9) // mốc proportional: 5 × 30/40
		expect(out[0].end).toBeCloseTo(3.67, 9) // start cue kế − gap 0.08
		expect(out[1].end).toBe(5.5) // max(5 + 0.5, 3.75 + 0.625); ceiling min(5.5, 10.75, 7, 3600)
		expect(out[0].cps).toBeCloseTo(30 / 3.67, 6)
		expect(out[1].cps).toBeCloseTo(10 / 1.75, 6)
		expect(out[0].flags).toEqual([])
		expect(out[1].flags).toEqual([])
	})

	test('gap = 2 frames theo fps khác (fps 50 → gap 0.04)', () => {
		const out = timing([30, 10], { speechStart: 0, speechEnd: 5, fps: 50 })
		expect(out[0].end).toBeCloseTo(3.71, 9) // 3.75 − 0.04
		expect(out[1].start).toBeCloseTo(3.75, 9)
	})

	test('4 cues window 1s: starts proportional, không overlap', () => {
		const out = timing([5, 5, 5, 5], { speechStart: 0, speechEnd: 1 })
		for (let i = 0; i < 4; i++) expect(out[i].start).toBeCloseTo(i * 0.25, 9)
		expect(out[0].end).toBeCloseTo(0.17, 9)
		expect(out[1].end).toBeCloseTo(0.42, 9)
		expect(out[2].end).toBeCloseTo(0.67, 9)
		expect(out[3].end).toBeCloseTo(1.5, 9) // max(1.5, 0.75 + 0.625)
		for (let i = 0; i < 3; i++) expect(out[i].end).toBeLessThan(out[i + 1].start)
	})

	test('text rỗng (total chars 0) → chia đều window, không chia 0', () => {
		const out = timing([0, 0], { speechStart: 0, speechEnd: 4 })
		expect(out[1].start).toBeCloseTo(2, 9)
		expect(out[0].end).toBeCloseTo(1.92, 9)
	})
})

describe('assignCueTiming — ceiling 4 vế + clamp không flag', () => {
	test('ceiling maxCueDuration: cue kéo dài quá 7s bị clamp về start + 7 — không flag', () => {
		const out = timing([84], { speechStart: 0, speechEnd: 20 })
		expect(out[0].start).toBe(0)
		expect(out[0].end).toBe(7) // raw max(20.5, 0.625) = 20.5 → min(20.5, 7, 22, 3600)
		expect(out[0].cps).toBeCloseTo(12, 6)
		expect(out[0].flags).toEqual([])
	})

	test('ceiling maxCueDuration ở cue cuối segment nhiều cue (start sớm, raw = speechEnd + 0.5)', () => {
		const out = timing([1, 1], { speechStart: 0, speechEnd: 30 })
		expect(out[1].start).toBeCloseTo(15, 9)
		expect(out[1].end).toBeCloseTo(22, 9) // raw max(30.5, 15.625) = 30.5 → min(30.5, 22, 32, 3600)
		expect(out[1].flags).toEqual([])
	})

	test('ceiling extensionMax: minCueDuration lớn đẩy raw quá speechEnd + 2 → clamp', () => {
		const out = timing([10], {
			speechStart: 0,
			speechEnd: 1,
			constraints: { cps: 17, minCueDuration: 3, maxCueDuration: 7, extensionMin: 0.5, extensionMax: 2 }
		})
		expect(out[0].end).toBe(3) // raw max(1.5, 3) = 3 → min(3, 7, 1 + 2, 3600)
		expect(out[0].flags).toEqual([])
	})

	test('ceiling videoDuration: end clamp về duration video — không flag OUTSIDE_DURATION', () => {
		const out = timing([10], { speechStart: 98, speechEnd: 99, videoDuration: 99.3 })
		// raw max(99.5, 98.625) = 99.5 → min(99.5, 105, 101, 99.3); cps 10/1.3 < 17
		expect(out[0].end).toBe(99.3)
		expect(out[0].flags).toEqual([])
	})

	test('minCueDuration thắng khi window quá ngắn', () => {
		const out = timing([10], { speechStart: 2, speechEnd: 2.1 })
		expect(out[0].end).toBeCloseTo(2.625, 9) // max(2.6, 2.625); ceiling min(2.625, 9, 4.1, 3600)
	})
})

describe('assignCueTiming — flags anomaly không tự sửa', () => {
	test('CPS_VIOLATION: text tràn budget → cps > constraints.cps', () => {
		const out = timing([100], { speechStart: 0, speechEnd: 2 })
		expect(out[0].end).toBe(2.5)
		expect(out[0].cps).toBeCloseTo(40, 6) // 100 / 2.5 > 17
		expect(out[0].flags).toEqual(['CPS_VIOLATION'])
	})

	test('ORDER_REVERSED + OUTSIDE_DURATION: window speech ngoài duration video (degenerate)', () => {
		const out = timing([40], { speechStart: 10, speechEnd: 12, videoDuration: 5 })
		// raw max(12.5, 10.625) = 12.5 → ceiling videoDuration 5 → end < start, start > duration;
		// duration âm → guard 0.001 → cps 40000 → CPS_VIOLATION cũng đúng (3 anomaly cùng lúc)
		expect(out[0].end).toBe(5)
		expect(out[0].start).toBe(10)
		expect(out[0].flags).toEqual(['CPS_VIOLATION', 'ORDER_REVERSED', 'OUTSIDE_DURATION'])
	})

	test('cps guard duration dương nhỏ → cps hữu hạn (không Infinity ra JSON)', () => {
		const out = timing([40], { speechStart: 10, speechEnd: 12, videoDuration: 5 })
		expect(Number.isFinite(out[0].cps)).toBe(true)
	})

	test('flags luôn là subset có thứ tự của enum chốt cứng', () => {
		expect(CUE_FLAGS).toEqual(['CPS_VIOLATION', 'OVERLAPS_NEXT_CUE', 'ORDER_REVERSED', 'OUTSIDE_DURATION'])
		const out = timing([100, 100, 100], { speechStart: 0, speechEnd: 2 })
		for (const cue of out) {
			for (const flag of cue.flags) expect(CUE_FLAGS).toContain(flag)
		}
	})
})
