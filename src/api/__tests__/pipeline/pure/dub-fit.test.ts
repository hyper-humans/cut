// Tests pure fit algorithm dub_fit (ticket 07 — spec pipeline-step-spec §4.10,
// config default: absorbRatio 0.6 / gapFloor 1.2 / speedTolerance 0.2 /
// maxSpeed 1.4). Per unit rẻ → đắt: absorb vào gap kế → speed (round 0.05,
// clamp [1.0, maxSpeed], tolerance giữ 1.0) → truncate (fade 50ms) →
// OVER_WINDOW. Flags mềm. Placement delayMs = round(window.start × 1000).
// filter_complex golden: adelay per unit + amix trên base silence (1 pass).
import { describe, expect, test } from 'bun:test'

import { buildFitMixFilter, decideUnitFit, delayMsOf, type FitUnitConfig } from '@api/pipeline/pure/dub-fit'

const CFG: FitUnitConfig = { absorbRatio: 0.6, gapFloor: 1.2, speedTolerance: 0.2, maxSpeed: 1.4 }

// fit(): unit đặt tại windowStart windowEnd, realDur manifest, nextWindowStart
// null = unit cuối (bỏ qua absorb)
const fit = (o: {
	windowStart: number
	windowEnd: number
	realDur: number
	nextWindowStart?: number | null
	config?: Partial<FitUnitConfig>
}) =>
	decideUnitFit({
		windowStart: o.windowStart,
		windowEnd: o.windowEnd,
		realDur: o.realDur,
		nextWindowStart: o.nextWindowStart ?? null,
		config: { ...CFG, ...o.config }
	})

describe('decideUnitFit — fit ngay (không đụng tool)', () => {
	test('realDur ≤ windowDur → speed 1, không flag, fittedDur = realDur', () => {
		const d = fit({ windowStart: 0, windowEnd: 5, realDur: 4 })
		expect(d).toEqual({ absorbedMs: 0, speed: 1, targetDur: 4, truncated: false, flags: [] })
	})

	test('vượt ≤ speedTolerance → giữ 1.0 (tolerance zone, không truncate)', () => {
		const d = fit({ windowStart: 0, windowEnd: 3, realDur: 3.15 }) // unit cuối — không absorb
		expect(d.speed).toBe(1)
		expect(d.truncated).toBe(false)
		expect(d.flags).toEqual([])
		expect(d.targetDur).toBeCloseTo(3.15, 10)
	})
})

describe('decideUnitFit — absorb vào gap kế', () => {
	test('gap > gapFloor → absorbable = min(ratio×gap, gap−gapFloor) đủ chứa → ABSORBED, speed 1', () => {
		// window 2, gap 4.0 → absorbable = min(2.4, 2.8) = 2.4; realDur 4.0 → available 4.4 → fits
		const d = fit({ windowStart: 0, windowEnd: 2, realDur: 4.0, nextWindowStart: 6.0 })
		expect(d.absorbedMs).toBe(2400)
		expect(d.flags).toEqual(['ABSORBED'])
		expect(d.speed).toBe(1)
		expect(d.truncated).toBe(false)
	})

	test('absorb bị gap−gapFloor chặn: gap đúng 2.0 → min(1.2, 0.8) = 0.8', () => {
		// available 2.8 ≥ realDur 2.4 → đủ, không speed
		const d = fit({ windowStart: 0, windowEnd: 2, realDur: 2.4, nextWindowStart: 4.0 })
		expect(d.absorbedMs).toBe(800)
		expect(d.flags).toEqual(['ABSORBED'])
		expect(d.speed).toBe(1)
	})

	test('gap chỉ hơi trên gapFloor → absorbable = gap−gapFloor (bị chặn, không phải ratio×gap)', () => {
		// window 1, realDur 1.05, gap 1.3 → absorbable = min(0.78, 0.1) = 0.1
		const d = fit({ windowStart: 0, windowEnd: 1, realDur: 1.05, nextWindowStart: 2.3 })
		expect(d.absorbedMs).toBe(100)
		expect(d.flags).toEqual(['ABSORBED'])
		expect(d.speed).toBe(1) // available 1.1 ≥ 1.05 → fits
	})

	test('gap < gapFloor (1.1) → absorbable âm → clamp 0, không ABSORBED', () => {
		// window 1, realDur 1.1, gap 1.1 → min(0.66, −0.1) → 0; overrun 0.1 ≤ tol
		const d = fit({ windowStart: 0, windowEnd: 1, realDur: 1.1, nextWindowStart: 2.1 })
		expect(d.absorbedMs).toBe(0)
		expect(d.flags).toEqual([])
		expect(d.speed).toBe(1)
	})

	test('gap < gapFloor → không absorb; overlap (gap âm) → clamp 0', () => {
		const d = fit({ windowStart: 0, windowEnd: 1, realDur: 1.1, nextWindowStart: 0.8 }) // overlap
		expect(d.absorbedMs).toBe(0)
		expect(d.flags).toEqual([])
	})

	test('unit CUỐI (nextWindowStart null) không absorb dù vượt window', () => {
		const d = fit({ windowStart: 0, windowEnd: 0.9, realDur: 1.0 })
		expect(d.absorbedMs).toBe(0)
		expect(d.flags).toEqual([])
		expect(d.speed).toBe(1) // overrun 0.1 ≤ tolerance
	})

	test('absorbMs ms rounding: gap 2.555 → min(1.533, 1.355) = 1.355 → 1355 ms', () => {
		const d = fit({ windowStart: 0, windowEnd: 1, realDur: 1.05, nextWindowStart: 3.555 })
		expect(d.absorbedMs).toBe(1355)
	})
})

describe('decideUnitFit — speed (round 0.05, clamp, tolerance)', () => {
	test('speed = realDur/available round bước 0.05, giữ trong [1.0, maxSpeed]', () => {
		// window 2, realDur 2.6, unit cuối → raw 1.3 → speed 1.3 → fitted 2.0 → fits đúng
		const d = fit({ windowStart: 0, windowEnd: 2, realDur: 2.6 })
		expect(d.speed).toBe(1.3)
		expect(d.targetDur).toBeCloseTo(2.0, 10)
		expect(d.flags).toEqual([])
	})

	test('round xuống grid gần nhất có thể để fitted vượt nhẹ — vẫn ≤ tolerance thì không cắt', () => {
		// window 2, realDur 2.68 → raw 1.34 → round 1.35 → fitted 1.985... fits
		const d = fit({ windowStart: 0, windowEnd: 2, realDur: 2.68 })
		expect(d.speed).toBe(1.35)
		expect(d.targetDur).toBeCloseTo(2.68 / 1.35, 10)
		expect(d.flags).toEqual([])
	})

	test('clamp maxSpeed: raw 1.55 → 1.4; fitted vẫn vượt > tolerance → TRUNCATED + OVER_WINDOW', () => {
		// window 2, realDur 3.1 → raw 1.55 → clamp 1.4 → fitted 2.2143 → vượt 0.2143 > 0.2
		const d = fit({ windowStart: 0, windowEnd: 2, realDur: 3.1 })
		expect(d.speed).toBe(1.4)
		expect(d.truncated).toBe(true)
		expect(d.targetDur).toBeCloseTo(2.0, 10)
		expect(d.flags).toEqual(['TRUNCATED', 'OVER_WINDOW']) // realDur/1.4 = 2.214 > 2 → cả maxSpeed cũng không đủ
	})

	test('TRUNCATED không kèm OVER_WINDOW khi speed 1.0 vẫn đủ về lý thuyết (cắt đuôi nhỏ)', () => {
		// window 20, realDur 20.498 → raw 1.0249 → round 1.0 (dưới midpoint 1.025)
		// → fitted 20.498 vượt 0.498 > 0.2 → cắt; realDur/maxSpeed = 14.64 ≤ 20
		const d = fit({ windowStart: 0, windowEnd: 20, realDur: 20.498 })
		expect(d.speed).toBe(1)
		expect(d.truncated).toBe(true)
		expect(d.targetDur).toBeCloseTo(20, 10)
		expect(d.flags).toEqual(['TRUNCATED'])
	})

	test('ABSORBED + speed + TRUNCATED cùng lúc (absorb không đủ chứa)', () => {
		// window 1, gap 2.0 → absorb 0.8 → available 1.8; realDur 3.0 → raw 1.667
		// → clamp 1.4 → fitted 2.143 > 1.8 + 0.2 → cắt về 1.8; maxSpeed cũng thiếu
		const d = fit({ windowStart: 0, windowEnd: 1, realDur: 3.0, nextWindowStart: 3.0 })
		expect(d.absorbedMs).toBe(800)
		expect(d.speed).toBe(1.4)
		expect(d.truncated).toBe(true)
		expect(d.targetDur).toBeCloseTo(1.8, 10)
		expect(d.flags).toEqual(['ABSORBED', 'TRUNCATED', 'OVER_WINDOW'])
	})
})

describe('delayMsOf + buildFitMixFilter — golden string', () => {
	test('delayMs = round(window.start × 1000)', () => {
		expect(delayMsOf(0.12)).toBe(120)
		expect(delayMsOf(0)).toBe(0)
		expect(delayMsOf(1.5)).toBe(1500)
		expect(delayMsOf(2.3456)).toBe(2346)
	})

	test('filter_complex golden: 2 units → adelay per unit + amix base duration=first normalize=0', () => {
		const { filterComplex, outputLabel } = buildFitMixFilter([{ delayMs: 120 }, { delayMs: 3500 }])
		expect(filterComplex).toBe(
			'[0:a]adelay=120:all=1[d0];[1:a]adelay=3500:all=1[d1];' +
				'[2:a][d0][d1]amix=inputs=3:duration=first:normalize=0[out]'
		)
		expect(outputLabel).toBe('[out]')
	})

	test('1 unit → 1 adelay + amix với base', () => {
		const { filterComplex } = buildFitMixFilter([{ delayMs: 0 }])
		expect(filterComplex).toBe('[0:a]adelay=0:all=1[d0];[1:a][d0]amix=inputs=2:duration=first:normalize=0[out]')
	})

	test('0 units → filterComplex null (mix = base silence trần)', () => {
		const { filterComplex, outputLabel } = buildFitMixFilter([])
		expect(filterComplex).toBeNull()
		expect(outputLabel).toBeNull()
	})
})
