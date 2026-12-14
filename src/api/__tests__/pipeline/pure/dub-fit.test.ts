// Tests pure fit algorithm dub_fit (ticket 07 + dub-rhythm 02 v2 — port creator
// node 10 + least-drift sync; config default: chunkGap 1.5 / speedTolerance 0.2 /
// acceptSpeed 1.2 / maxSpeed 1.4). Chunk theo gap → 1 speed per chunk chọn theo
// least-drift: speed = max over cặp (k,j) cumRealDur(k..j−1)/(anchor_j−anchor_k+δ)
// và mọi suffix cumRealDur(k..n)/(deadline−anchor_k), ceil grid 0.05, clamp
// [1, maxSpeed] — line bắt đầu không trễ quá δ=0.3s so cue (sub–tiếng khớp).
// Placement anchored max(prevEnd, anchor) — giữ nhịp nghỉ gốc; tràn deadline dù
// maxSpeed → truncate TỪ CUỐI + fade + OVER_WINDOW. FAST khi speed > accept.
// filter_complex golden: adelay per line + amix trên base silence (1 pass).
// buildDuckVolumeExpr: duck background theo vùng speech ở mux_dub (dub-quality
// 09) — không passthrough vocal ở dub_fit (vùng ngoài transcript có thể là
// tiếng zh ASR bỏ sót — regression 2026-12-13).
import { describe, expect, test } from 'bun:test'

import {
	buildDuckVolumeExpr,
	buildFitMixFilter,
	chunkifyUnits,
	delayMsOf,
	duckRegionsOfReport,
	fitChunk,
	splitAndFitChunk,
	type FitChunkConfig,
	type FitLineInput,
	type FitUnitInput
} from '@api/pipeline/pure/dub-fit'

const CFG: FitChunkConfig = { chunkGap: 1.5, speedTolerance: 0.2, acceptSpeed: 1.2, maxSpeed: 1.4 }

const lineOf = (unitId: string, cueId: string, anchor: number, realDur: number): FitLineInput => ({
	unitId,
	cueId,
	anchor,
	realDur
})

const unitOf = (
	unitId: string,
	windowStart: number,
	windowEnd: number,
	lines: FitLineInput[]
): FitUnitInput => ({ unitId, windowStart, windowEnd, lines })

const chunkOf = (units: FitUnitInput[], config: Partial<FitChunkConfig> = {}) =>
	fitChunk(units, { ...CFG, ...config })

describe('chunkifyUnits — boundary tại gap ≥ chunkGap (creator cut_off)', () => {
	test('gap 3.0 ≥ 1.5 → 2 chunk; gap 0.4 < 1.5 → 1 chunk', () => {
		const a = unitOf('u-001', 0, 2, [lineOf('u-001', 'cue-001', 0, 1)])
		const b = unitOf('u-002', 5, 7, [lineOf('u-002', 'cue-002', 5, 1)])
		const c = unitOf('u-003', 7.4, 9, [lineOf('u-003', 'cue-003', 7.4, 1)])
		expect(chunkifyUnits([a, b], CFG.chunkGap)).toHaveLength(2)
		expect(chunkifyUnits([a, c], CFG.chunkGap)).toHaveLength(2)
		expect(chunkifyUnits([a, unitOf('u-002', 2.4, 4, [lineOf('u-002', 'cue-002', 2.4, 1)])], CFG.chunkGap)).toHaveLength(1)
	})

	test('boundary gap đúng chunkGap → tách (điều kiện ≥)', () => {
		const a = unitOf('u-001', 0, 2, [lineOf('u-001', 'cue-001', 0, 1)])
		const b = unitOf('u-002', 3.5, 5, [lineOf('u-002', 'cue-002', 3.5, 1)]) // gap 1.5
		expect(chunkifyUnits([a, b], CFG.chunkGap)).toHaveLength(2)
	})

	test('rỗng → rỗng', () => {
		expect(chunkifyUnits([], CFG.chunkGap)).toEqual([])
	})
})

describe('fitChunk — fit tự nhiên (không đụng tool)', () => {
	test('realDur ≤ span → speed 1, anchored, không flag, line tại anchor', () => {
		const r = chunkOf([unitOf('u-001', 0, 5, [lineOf('u-001', 'cue-001', 0, 4)])])
		expect(r.speed).toBe(1)
		expect(r.fast).toBe(false)
		expect(r.flags).toEqual([])
		expect(r.lines[0]).toMatchObject({ cueId: 'cue-001', start: 0, end: 4, fittedDur: 4, truncated: false })
	})

	test('tràn ≤ speedTolerance → giữ 1.0 (deadline = windowEnd cuối + tolerance)', () => {
		// span 3, deadline 3.2; realDur 3.15 ≤ 3.2 → không đụng speed
		const r = chunkOf([unitOf('u-001', 0, 3, [lineOf('u-001', 'cue-001', 0, 3.15)])])
		expect(r.speed).toBe(1)
		expect(r.flags).toEqual([])
	})

	test('anchor clamp: line trước tràn qua anchor line sau → line sau start = prevEnd (không overlap)', () => {
		// line1 0→1.2 đè anchor 1.0 của line2 → line2 start 1.2; tổng end 1.7 ≤ 2.2 → speed 1
		const r = chunkOf([
			unitOf('u-001', 0, 1, [lineOf('u-001', 'cue-001', 0, 1.2)]),
			unitOf('u-002', 1, 2, [lineOf('u-002', 'cue-002', 1.0, 0.5)])
		])
		expect(r.speed).toBe(1)
		expect(r.lines[1].start).toBe(1.2) // clamp — không đè line1
		expect(r.lines[1].end).toBeCloseTo(1.7, 10)
		expect(r.flags).toEqual([])
	})

	test('anchor giữ nhịp nghỉ gốc: line sau có anchor trễ → start tại anchor (pause nguyên)', () => {
		const r = chunkOf([
			unitOf('u-001', 0, 1, [lineOf('u-001', 'cue-001', 0, 1.1)]),
			unitOf('u-002', 1.5, 2.5, [lineOf('u-002', 'cue-002', 1.5, 1.1)])
		])
		expect(r.speed).toBe(1)
		expect(r.lines[0].end).toBeCloseTo(1.1, 10)
		expect(r.lines[1].start).toBe(1.5) // nghỉ 0.4s giữ nguyên
	})
})

describe('fitChunk — speed (least-drift + deadline, ceil grid 0.05)', () => {
	test('deadline cần 1.2 (== accept) → không FAST', () => {
		// span 2, deadline 2.2; realDur 2.6 → 2.6/2.2 = 1.182 → ceil grid 1.2
		const r = chunkOf([unitOf('u-001', 0, 2, [lineOf('u-001', 'cue-001', 0, 2.6)])])
		expect(r.speed).toBe(1.2)
		expect(r.fast).toBe(false)
		expect(r.flags).toEqual([])
	})

	test('deadline cần > accept → FAST (creator grade 1 — warn mềm)', () => {
		// realDur 3.0, deadline 2.2 → 3.0/2.2 = 1.364 → ceil 1.4 (≤ maxSpeed)
		const r = chunkOf([unitOf('u-001', 0, 2, [lineOf('u-001', 'cue-001', 0, 3.0)])])
		expect(r.speed).toBe(1.4)
		expect(r.fast).toBe(true)
		expect(r.flags).toEqual(['FAST'])
	})

	test('DRIFT: line giữa chunk trôi quá δ=0.3s ở speed 1.0 → speed đẩy vừa đủ giữ sync', () => {
		// shape thật chunk 0 project 08a6: line1 1.49s vs slot [0.32, 1.36] —
		// drift boundary (k=0, j=1): 1.49/(1.36−0.32+0.3) = 1.112 → ceil 1.15;
		// deadline thoải mái (window dài) → speed quyết bởi DRIFT
		const r = chunkOf(
			[
				unitOf('u-001', 0.32, 2.5, [lineOf('u-001', 'cue-001', 0.32, 1.49)]),
				unitOf('u-002', 2.5, 10.0, [
					lineOf('u-002', 'cue-002', 1.36, 2.74),
					lineOf('u-002', 'cue-003', 3.88, 2.55)
				])
			],
			{ speedTolerance: 0.2 }
		)
		expect(r.speed).toBe(1.15)
		expect(r.fast).toBe(false)
		expect(r.flags).toEqual([])
		// đặt lại: line2 bắt đầu trễ tối đa δ so với anchor 1.36
		expect(r.lines[1].start).toBeLessThanOrEqual(1.36 + 0.3 + 0.001)
		// line3 cũng trong ngưỡng drift
		expect(r.lines[2].start).toBeLessThanOrEqual(3.88 + 0.3 + 0.001)
	})

	test('syncNeed vô hạn (cặp cue kề slot quá nhỏ) → cap tại acceptSpeed, flag DRIFT (không FAST không truncate)', () => {
		// 2 line kề: gap anchor 0.74s nhưng speech 2.6s/line — sync need
		// 2.6/(0.74+0.3) = 2.5 bất khả thi → cap acceptSpeed 1.2 (v2.1 regression:
		// chunk 2 project 08a6 từng bị đẩy 1.4 FAST + truncate dù chỉ cần ~1.05
		// để fit); deadline roomy (room 7.71, tổng speech 5.2 → fitNeed 0.67).
		// dub-sync: drift residual (+1.43s) phải ĐƯỢC BÁO qua flag DRIFT thay vì
		// fit-report trơn trơn flags [] (blind spot cũ).
		const r = chunkOf([
			unitOf('u-001', 52.47, 55.4, [lineOf('u-001', 'cue-001', 52.47, 2.6)]),
			unitOf('u-002', 55.4, 59.98, [lineOf('u-002', 'cue-002', 53.21, 2.6)])
		])
		expect(r.speed).toBe(1.2)
		expect(r.fast).toBe(false)
		expect(r.flags).toEqual(['DRIFT'])
		expect(r.lines[0].driftOver).toBe(false)
		expect(r.lines[1].driftOver).toBe(true)
		expect(r.lines[1].start).toBeCloseTo(52.47 + 2.6 / 1.2, 6) // xếp hàng sau line 1 — slot bất khả thi
	})

	test('drift trong ngưỡng δ ở speed 1.0 → không đẩy speed (line trễ 0.2s chấp nhận được)', () => {
		// line1 1.2s vs anchor line2 1.0 → line2 trễ 0.2s ≤ δ; deadline thoải mái
		const r = chunkOf([
			unitOf('u-001', 0, 1.2, [lineOf('u-001', 'cue-001', 0, 1.2)]),
			unitOf('u-002', 1.2, 6, [lineOf('u-002', 'cue-002', 1.0, 1.0)])
		])
		expect(r.speed).toBe(1)
		expect(r.flags).toEqual([])
		expect(r.lines[1].start).toBeCloseTo(1.2, 10) // clamp sau line1 — trễ 0.2s
	})

	test('pause gốc lớn giữ nguyên — tràn đuôi được shift-left ≤ δ vào lặng trước, phần còn lại cắt', () => {
		// line2 anchor 1.6 (pause 0.6s — DRIFT budget thoải mái), deadline 2.2:
		// fit 2.0/2.2 = 0.909 → speed 1.0; end 2.6 tràn 0.4 → shift-left suffix
		// tối đa earliness δ = 0.3 (line2 1.3→2.3), còn 0.1 → cắt keep 0.9
		const r = chunkOf([
			unitOf('u-001', 0, 1, [lineOf('u-001', 'cue-001', 0, 1.0)]),
			unitOf('u-002', 1.2, 2, [lineOf('u-002', 'cue-002', 1.6, 1.0)])
		])
		expect(r.speed).toBe(1)
		expect(r.fast).toBe(false)
		expect(r.lines[1].start).toBeCloseTo(1.3, 10) // sớm hơn anchor 0.3 = δ — mở full lặng
		expect(r.lines[1].truncated).toBe(true)
		expect(r.lines[1].fittedDur).toBeCloseTo(0.9, 10)
		expect(r.lines[1].end).toBeCloseTo(2.2, 10)
		expect(r.flags).toEqual(['TRUNCATED'])
	})

	test('1 speed cho CẢ chunk — lines nhanh chậm thống nhất (creator _process_chunk)', () => {
		// 2 lines 1.3+1.3, deadline 2.2: deadline k=0 → 2.6/2.2 = 1.182 → ceil 1.2
		const r = chunkOf([
			unitOf('u-001', 0, 1, [lineOf('u-001', 'cue-001', 0, 1.3)]),
			unitOf('u-002', 1, 2, [lineOf('u-002', 'cue-002', 1, 1.3)])
		])
		expect(r.speed).toBe(1.2)
		expect(r.fast).toBe(false)
		// cả 2 line fittedDur = realDur / speed chung
		expect(r.lines[0].fittedDur).toBeCloseTo(1.3 / 1.2, 10)
		expect(r.lines[1].fittedDur).toBeCloseTo(1.3 / 1.2, 10)
	})
})

describe('fitChunk — truncate từ cuối + OVER_WINDOW (creator Step5)', () => {
	test('cả maxSpeed cũng không đủ → truncate TỪ CUỐI + OVER_WINDOW', () => {
		// realDur 3.4, deadline 2.2 → need 1.545 → cap maxSpeed 1.4 → fitted 2.429
		// > 2.2 → cắt tail: keep = 2.2; OVER_WINDOW (3.4/1.4 = 2.43 > room 2.2)
		const r = chunkOf([unitOf('u-001', 0, 2, [lineOf('u-001', 'cue-001', 0, 3.4)])])
		expect(r.speed).toBe(1.4)
		expect(r.fast).toBe(true)
		expect(r.flags).toEqual(['FAST', 'TRUNCATED', 'OVER_WINDOW'])
		expect(r.lines[0].truncated).toBe(true)
		expect(r.lines[0].fittedDur).toBeCloseTo(2.2, 10)
		expect(r.lines[0].end).toBeCloseTo(2.2, 10)
	})

	test('truncate TỪ CUỐI: line đầu vừa → nguyên; chỉ line cuối bị cắt', () => {
		// 2 lines 1.6+1.6=3.2, deadline 2.2 → need 3.2/2.2 = 1.455 → cap 1.4:
		// line1 0→1.143 nguyên; line2 1.143→2.286 tràn → cắt về 2.2−1.143 = 1.057
		const r = chunkOf([
			unitOf('u-001', 0, 1, [lineOf('u-001', 'cue-001', 0, 1.6)]),
			unitOf('u-002', 1, 2, [lineOf('u-002', 'cue-002', 1, 1.6)])
		])
		expect(r.speed).toBe(1.4)
		expect(r.lines[0].truncated).toBe(false)
		expect(r.lines[0].end).toBeCloseTo(1.6 / 1.4, 6)
		expect(r.lines[1].truncated).toBe(true)
		expect(r.lines[1].fittedDur).toBeCloseTo(2.2 - 1.6 / 1.4, 6)
		expect(r.lines[1].end).toBeCloseTo(2.2, 6)
	})

	test('line bắt đầu SAU deadline → keep ≤ 0 → silence 10ms (merge không vỡ)', () => {
		// 3 lines 1.5+3.07+0.5 (tổng 5.07), deadline = 2.5+0.2 = 2.7 → need
		// 3.07/(2−1+0.3) = 2.36 → cap 1.4: line1 1.0714; line2 tràn → cắt về 1.6286;
		// line3 start min(3.2643, 2.7) = 2.7 → keep 0 → floor 0.01
		const r = chunkOf([
			unitOf('u-001', 0, 1, [lineOf('u-001', 'cue-001', 0, 1.5)]),
			unitOf('u-002', 1, 2, [lineOf('u-002', 'cue-002', 1, 3.07)]),
			unitOf('u-003', 2, 2.5, [lineOf('u-003', 'cue-003', 2, 0.5)])
		])
		expect(r.lines[0].truncated).toBe(false)
		expect(r.lines[1].truncated).toBe(true)
		expect(r.lines[1].fittedDur).toBeCloseTo(2.7 - 1.5 / 1.4, 6)
		expect(r.lines[2].truncated).toBe(true)
		expect(r.lines[2].fittedDur).toBeCloseTo(0.01, 10)
	})

	test('fitNeed từ contiguous budget — cap maxSpeed, shift-left δ rồi cắt phần thừa', () => {
		// tol 0 → deadline 2.0; fit 2.5/2.0 = 1.25 → ceil 1.25 (≤ max) FAST;
		// line2 [1.95, 3.15] tràn 1.15 → shift-left δ 0.3 (1.65→2.85), còn 0.85
		// → cắt keep = 2.0−1.65 = 0.35
		const r = chunkOf(
			[
				unitOf('u-001', 0, 1, [lineOf('u-001', 'cue-001', 0, 1.0)]),
				unitOf('u-002', 1.9, 2.0, [lineOf('u-002', 'cue-002', 1.95, 1.5)])
			],
			{ speedTolerance: 0 }
		)
		expect(r.speed).toBe(1.25)
		expect(r.fast).toBe(true)
		expect(r.lines[1].start).toBeCloseTo(1.65, 10)
		expect(r.lines[1].truncated).toBe(true)
		expect(r.lines[1].fittedDur).toBeCloseTo(0.35, 10)
		expect(r.flags).toEqual(['FAST', 'TRUNCATED']) // 2.5/1.4 = 1.79 ≤ room 2.0 → không OVER_WINDOW
	})

	test('shift-left absorb TRỌN VẸN khi lặng trước đuôi đủ (không cắt, không FAST)', () => {
		// tổng speech 2.0 ≤ room 2.2 → fit 1.0; line2 [1.6, 2.6] tràn 0.4 ≤
		// absorbable (gap 0.6 − δ 0.3 = 0.3… cần 0.4 > 0.3 → shift 0.3 + cắt 0.1)
		// — case absorb TRỌN cần tràn ≤ δ: line2 dur 0.9 → tràn 0.3 = δ → shift
		// đủ, không cắt
		const r = chunkOf([
			unitOf('u-001', 0, 1, [lineOf('u-001', 'cue-001', 0, 1.0)]),
			unitOf('u-002', 1.2, 2, [lineOf('u-002', 'cue-002', 1.6, 0.9)])
		])
		expect(r.speed).toBe(1)
		expect(r.lines[1].start).toBeCloseTo(1.3, 10) // sớm đúng δ
		expect(r.lines[1].end).toBeCloseTo(2.2, 10)
		expect(r.lines[1].truncated).toBe(false)
		expect(r.flags).toEqual([])
	})
})

describe('duckRegionsOfReport — gộp region per chunk (dub-rhythm 05, chống pumping)', () => {
	const reportUnit = (chunkIndex: number, lines: Array<{ start: number; end: number }>) => ({
		chunkIndex,
		lines: lines.map((l) => ({ cueId: 'c', start: l.start, end: l.end, realDur: 1, fittedDur: 1, truncated: false, driftOver: false }))
	})

	test('2 unit cùng chunk, lines có pause nhỏ giữa → 1 region liền [firstStart, lastEnd]', () => {
		const regions = duckRegionsOfReport([
			reportUnit(0, [{ start: 0.3, end: 1.2 }, { start: 1.5, end: 2.5 }]),
			reportUnit(0, [{ start: 2.8, end: 4.0 }])
		])
		expect(regions).toEqual([{ start: 0.3, end: 4.0 }])
	})

	test('khác chunkIndex → tách region (gap thật giữa chunk mở full)', () => {
		const regions = duckRegionsOfReport([
			reportUnit(0, [{ start: 0.3, end: 1.2 }]),
			reportUnit(1, [{ start: 5.0, end: 6.0 }])
		])
		expect(regions).toEqual([
			{ start: 0.3, end: 1.2 },
			{ start: 5.0, end: 6.0 }
		])
	})

		test('unit không line bỏ qua; rỗng → rỗng', () => {
			expect(duckRegionsOfReport([{ chunkIndex: 0, lines: [] }])).toEqual([])
			expect(duckRegionsOfReport([])).toEqual([])
		})

		test('mergeGap > 0: sub-chunk cách nhau < mergeGap gộp thành 1 region (không pumping), gap ≥ mergeGap giữ tách', () => {
			const regions = duckRegionsOfReport(
				[
					reportUnit(0, [{ start: 0.3, end: 1.2 }]),
					reportUnit(1, [{ start: 1.4, end: 3.0 }]), // gap 0.2s < 1.5s → gộp
					reportUnit(2, [{ start: 5.0, end: 6.0 }]) // gap 2.0s ≥ 1.5s → tách
				],
				1.5
			)
			expect(regions).toEqual([
				{ start: 0.3, end: 3.0 },
				{ start: 5.0, end: 6.0 }
			])
		})
	})

	describe('splitAndFitChunk — tái cắt chunk liên tục khi drift vượt δ (dub-sync regression)', () => {
		test('chunk ổn định (không drift > δ ở ≤ acceptSpeed) → giữ nguyên 1 chunk', () => {
			const units = [
				unitOf('u-001', 0, 2, [lineOf('u-001', 'cue-001', 0, 1.8)]),
				unitOf('u-002', 2.2, 4.2, [lineOf('u-002', 'cue-002', 2.2, 1.9)])
			]
			const sub = splitAndFitChunk(units, CFG)
			expect(sub).toHaveLength(1)
			expect(sub[0].result.speed).toBe(1)
		})

		test('chunk dài không có gap 1.5s (calm + burst dày + calm) → cô lập burst, giảm drift và KHÔNG ép calm lên 1.2, không overlap', () => {
			// Mô phỏng tối thiểu lỗi b7f26f1f: 5 unit liền nhau (gap 0.1s < chunkGap 1.5):
			// u-001, u-002 thoáng (~0.9x); u-003, u-004 dày đặc (~1.36x → ở 1.2x snowball
			// drift +0.55s > 0.3s sang u-005); u-005 thoáng trở lại. fitChunk đơn lẻ ép cả
			// 5 unit lên 1.2x và để drift tràn sang u-005.
			const units = [
				unitOf('u-001', 0, 3.0, [lineOf('u-001', 'c1', 0, 2.7)]),
				unitOf('u-002', 3.1, 6.1, [lineOf('u-002', 'c2', 3.1, 2.7)]),
				unitOf('u-003', 6.2, 8.2, [lineOf('u-003', 'c3', 6.2, 2.85)]),
				unitOf('u-004', 8.3, 10.3, [lineOf('u-004', 'c4', 8.3, 2.85)]),
				unitOf('u-005', 10.4, 14.4, [lineOf('u-005', 'c5', 10.4, 3.2)])
			]
			const sub = splitAndFitChunk(units, CFG)
			expect(sub.length).toBeGreaterThan(1)
			// Calm prefix không bị kéo lên 1.2 vô nghĩa
			expect(sub[0].result.speed).toBeLessThan(1.2)
			// Toàn bộ lines: không overlap giữa các sub-chunk và drift giảm mạnh (≤ 0.3s)
			const allLines = sub.flatMap((s) => s.result.lines)
			const anchors = units.flatMap((u) => u.lines.map((l) => l.anchor))
			expect(allLines).toHaveLength(5)
			for (let i = 1; i < allLines.length; i++) {
				expect(allLines[i].start).toBeGreaterThanOrEqual(allLines[i - 1].end - 1e-6)
			}
			for (let i = 0; i < allLines.length; i++) {
				expect(allLines[i].start - anchors[i]).toBeLessThanOrEqual(0.3 + 1e-6)
			}
		})

	test('1 unit duy nhất tràn drift → trả về 1 chunk, không đệ quy vô hạn', () => {
		const units = [
			unitOf('u-001', 0, 3, [
				lineOf('u-001', 'c1', 0, 1.5),
				lineOf('u-001', 'c2', 0.5, 1.5)
			])
		]
		const sub = splitAndFitChunk(units, CFG)
		expect(sub).toHaveLength(1)
		expect(sub[0].units).toHaveLength(1)
	})

	test('regression dub-sync: drift residual sau mọi repair → flag DRIFT + driftOver per line (không im lặng)', () => {
		// syncNeed vô hạn (slot bất khả thi) — cap acceptSpeed 1.2: line 2 xếp hàng
		// sau line 1 → drift +1.43s > δ=0.3. Trước dub-sync fit-report TRÔN TRƠN
		// (flags []) dù drift — blind spot. Bây giờ phải flag DRIFT + driftOver.
		const r = chunkOf([
			unitOf('u-001', 52.47, 55.4, [lineOf('u-001', 'cue-001', 52.47, 2.6)]),
			unitOf('u-002', 55.4, 59.98, [lineOf('u-002', 'cue-002', 53.21, 2.6)])
		])
		expect(r.speed).toBe(1.2)
		expect(r.flags).toContain('DRIFT')
		expect(r.lines[0].driftOver).toBe(false) // line đầu tại anchor
		expect(r.lines[1].driftOver).toBe(true)
		expect(r.lines[1].start - 53.21).toBeGreaterThan(0.3)

		// chunk sạch (drift ≤ δ mọi line) → KHÔNG flag DRIFT
		const clean = chunkOf([
			unitOf('u-001', 0, 1, [lineOf('u-001', 'cue-001', 0, 1.1)]),
			unitOf('u-002', 1.5, 2.5, [lineOf('u-002', 'cue-002', 1.5, 1.1)])
		])
		expect(clean.flags).not.toContain('DRIFT')
		expect(clean.lines.every((l) => !l.driftOver)).toBe(true)
	})
	})

describe('delayMsOf + buildFitMixFilter — golden string', () => {
	test('delayMs = round(start × 1000)', () => {
		expect(delayMsOf(0.12)).toBe(120)
		expect(delayMsOf(0)).toBe(0)
		expect(delayMsOf(1.5)).toBe(1500)
		expect(delayMsOf(2.3456)).toBe(2346)
	})

	test('filter_complex golden: 2 lines → adelay per line + amix base duration=first normalize=0', () => {
		const { filterComplex, outputLabel } = buildFitMixFilter([{ delayMs: 120 }, { delayMs: 3500 }])
		expect(filterComplex).toBe(
			'[0:a]adelay=120:all=1[d0];[1:a]adelay=3500:all=1[d1];' +
				'[2:a][d0][d1]amix=inputs=3:duration=first:normalize=0[out]'
		)
		expect(outputLabel).toBe('[out]')
	})

	test('1 line → 1 adelay + amix với base', () => {
		const { filterComplex } = buildFitMixFilter([{ delayMs: 0 }])
		expect(filterComplex).toBe('[0:a]adelay=0:all=1[d0];[1:a][d0]amix=inputs=2:duration=first:normalize=0[out]')
	})

	test('0 lines → filterComplex null (mix = base silence trần)', () => {
		const { filterComplex, outputLabel } = buildFitMixFilter([])
		expect(filterComplex).toBeNull()
		expect(outputLabel).toBeNull()
	})
})

describe('buildDuckVolumeExpr — duck background theo vùng speech (mux_dub, dub-quality 09)', () => {
	test('0 vùng / vùng rỗng → null (caller bỏ filter volume)', () => {
		expect(buildDuckVolumeExpr([], 0.25)).toBeNull()
		expect(buildDuckVolumeExpr([{ start: 1, end: 1 }], 0.25)).toBeNull()
	})

	test('1 vùng, ramp mặc định ±0.05s — hình thang tuyến tính quanh biên', () => {
		expect(buildDuckVolumeExpr([{ start: 1, end: 2 }], 0.25)).toBe(
			`1-(1-0.25)*min(1,clip((t-0.95)/0.05,0,1)*clip((2.05-t)/0.05,0,1))`
		)
	})

	test('duckedLevel clamp [0,1] — >1 không bao giờ thành boost trong vùng nói', () => {
		expect(buildDuckVolumeExpr([{ start: 1, end: 2 }], 1.5)).toBe(
			`1-(1-1)*min(1,clip((t-0.95)/0.05,0,1)*clip((2.05-t)/0.05,0,1))`
		)
		expect(buildDuckVolumeExpr([{ start: 1, end: 2 }], -0.5)).toBe(
			`1-(1-0)*min(1,clip((t-0.95)/0.05,0,1)*clip((2.05-t)/0.05,0,1))`
		)
	})

	test('ramp 0 → biên cứng between; hằng âm nằm trong ngoặc (t-(-0.05) mới parse được)', () => {
		expect(buildDuckVolumeExpr([{ start: 0.12, end: 1.62 }], 0, 0)).toBe(
			`1-(1-0)*min(1,between(t,0.12,1.62))`
		)
		expect(buildDuckVolumeExpr([{ start: 0, end: 0.3 }], 0)).toBe(
			`1-(1-0)*min(1,clip((t-(-0.05))/0.05,0,1)*clip((0.35-t)/0.05,0,1))`
		)
	})

	test('vùng chồng nhau → sum clip 1 (duck đầy đủ), không NaN', () => {
		expect(
			buildDuckVolumeExpr(
				[
					{ start: 0, end: 1 },
					{ start: 0.9, end: 2 }
				],
				0.5
			)
		).toBe(
			`1-(1-0.5)*min(1,clip((t-(-0.05))/0.05,0,1)*clip((1.05-t)/0.05,0,1)+clip((t-0.85)/0.05,0,1)*clip((2.05-t)/0.05,0,1))`
		)
	})
})
