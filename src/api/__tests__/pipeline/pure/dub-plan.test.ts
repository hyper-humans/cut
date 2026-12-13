// Tests pure planner dub_plan (ticket 07 — spec pipeline-step-spec §4.8):
// 1 unit per segment (text = textFinal NFC, window = speech window word đầu
// .start → word cuối .end), merge forward-only (windowDur < minUnitDur VÀ gap
// ≤ maxMergeGap → nối vào unit kế; lặp đến hết; unit ngắn gap lớn giữ nguyên),
// estDur = chars/cpsTTS chỉ để flag EST_OVER (> windowDur), FOREIGN_CHARS
// soft-check ký tự ngoài Latin mở rộng (zh-leak). Mềm — không halt.
import { describe, expect, test } from 'bun:test'

import type { SubtitleCue, SubtitleSegment, TranscriptSegment, TranscriptWord } from '@api/pipeline/types'

import { planDubUnits } from '@api/pipeline/pure/dub-plan'
import { FOREIGN_CHARS_PATTERN } from '@api/pipeline/pure/foreign-chars'

// ── Fixtures ────────────────────────────────────────────────────────────────

const wordsBetween = (start: number, end: number, count = 2): TranscriptWord[] =>
	Array.from({ length: count }, (_, i) => ({
		text: `w${i}`,
		start: start + ((end - start) * i) / count,
		end: start + ((end - start) * (i + 1)) / count,
		punctuation: '',
		confidence: 1.0
	}))

interface SegSpec {
	id: string
	textFinal: string
	start: number
	end: number
	words?: TranscriptWord[] // override — undefined: words giữa start/end; []: fallback start/end
}

const SEG_DEFAULTS = { minUnitDur: 1.0, maxMergeGap: 0.8, cpsTTS: 13 }

function fixtureOf(segs: SegSpec[], cues: Array<{ id: string; segmentId: string; text?: string; start?: number; end?: number }> = []) {
	const segments: SubtitleSegment[] = segs.map((s) => ({
		id: s.id,
		textFinal: s.textFinal,
		timeBudget: s.end - s.start
	}))
	const transcriptSegments: TranscriptSegment[] = segs.map((s) => ({
		id: s.id,
		start: s.start,
		end: s.end,
		text: s.textFinal,
		speakerId: null,
		words: s.words ?? wordsBetween(s.start, s.end)
	}))
	const cueList: SubtitleCue[] = cues.map((c, i) => ({
		id: c.id,
		segmentId: c.segmentId,
		text: c.text ?? 'x',
		lines: [c.text ?? 'x'],
		start: c.start ?? segs[i]?.start ?? 0,
		end: c.end ?? segs[i]?.end ?? 0,
		cps: 1,
		flags: []
	}))
	return { segments, cues: cueList, transcriptSegments }
}

const planOf = (
	segs: SegSpec[],
	cues?: Array<{ id: string; segmentId: string; text?: string; start?: number; end?: number }>
) => planDubUnits({ ...fixtureOf(segs, cues), config: SEG_DEFAULTS })

// ── 1 unit per segment + window từ word timestamps ──────────────────────────

describe('planDubUnits — 1 unit per segment', () => {
	test('window = speech window (word đầu .start → word cuối .end), không phải segment bounds', () => {
		const segs: SegSpec[] = [{ id: 'seg-001', textFinal: 'Xin chào', start: 0.0, end: 2.0 }]
		const firstWord = { text: 'Xin', start: 0.12, end: 0.5, punctuation: '', confidence: 1.0 }
		const lastWord = { text: 'chào', start: 1.5, end: 1.92, punctuation: '', confidence: 1.0 }
		segs[0].words = [firstWord, lastWord]
		const plan = planOf(segs)
		expect(plan.units).toHaveLength(1)
		expect(plan.units[0].window).toEqual({ start: 0.12, end: 1.92 })
	})

	test('segment không có words → fallback window [segment.start, segment.end]', () => {
		const segs: SegSpec[] = [{ id: 'seg-001', textFinal: 'Có kicker', start: 0.5, end: 2.5, words: [] }]
		const plan = planOf(segs)
		expect(plan.units[0].window).toEqual({ start: 0.5, end: 2.5 })
	})

	test('text NFC + cueIds theo segment', () => {
		const plan = planOf(
			[{ id: 'seg-001', textFinal: 'a\u0301bc', start: 0, end: 2 }], // 'ábc' decomposed
			[
				{ id: 'cue-001', segmentId: 'seg-001' },
				{ id: 'cue-002', segmentId: 'seg-001' }
			]
		)
		expect(plan.units[0].text).toBe('ábc')
		expect(plan.units[0].cueIds).toEqual(['cue-001', 'cue-002'])
		expect(plan.units[0].segmentIds).toEqual(['seg-001'])
	})
})

// ── lines — 1 cue = 1 line đọc (dub-rhythm 01) ───────────────────────────────

describe('planDubUnits — lines per cue (dub-rhythm 01)', () => {
	test('lines = cues của segment: text NFC, window = cue timing, thứ tự cue', () => {
		const plan = planOf(
			[{ id: 'seg-001', textFinal: 'cau mot cau hai', start: 0, end: 3 }],
			[
				{ id: 'cue-001', segmentId: 'seg-001', text: 'c\u00e2u m\u1ed9t', start: 0, end: 1.4 },
				{ id: 'cue-002', segmentId: 'seg-001', text: 'cau hai', start: 1.5, end: 3 }
			]
		)
		expect(plan.units[0].lines).toEqual([
			{ cueId: 'cue-001', text: 'câu một', window: { start: 0, end: 1.4 } }, // NFC từ \u00e2/\u1ed9
			{ cueId: 'cue-002', text: 'cau hai', window: { start: 1.5, end: 3 } }
		])
		expect(plan.units[0].cueIds).toEqual(['cue-001', 'cue-002'])
	})

	test('cue text decomposed → line text NFC (không raw giữ lại)', () => {
		const plan = planOf(
			[{ id: 'seg-001', textFinal: 'ábc', start: 0, end: 2 }],
			[{ id: 'cue-001', segmentId: 'seg-001', text: 'a\u0301bc', start: 0, end: 2 }]
		)
		expect(plan.units[0].lines[0].text).toBe('ábc')
	})

	test('merge unit → lines nối theo thứ tự', () => {
		const plan = planOf(
			[
				{ id: 'seg-001', textFinal: 'qua', start: 0.0, end: 0.6 },
				{ id: 'seg-002', textFinal: 'đây', start: 0.9, end: 1.5 }
			],
			[
				{ id: 'cue-001', segmentId: 'seg-001', text: 'qua', start: 0, end: 0.6 },
				{ id: 'cue-002', segmentId: 'seg-002', text: 'đây', start: 0.9, end: 1.5 }
			]
		)
		expect(plan.units[0].lines.map((l) => l.cueId)).toEqual(['cue-001', 'cue-002'])
		expect(plan.units[0].lines.map((l) => l.text)).toEqual(['qua', 'đây'])
	})

	test('segment không có cue → lines rỗng (unit bỏ qua ở dub_fit)', () => {
		const plan = planOf([{ id: 'seg-001', textFinal: 'không cue', start: 0, end: 2 }])
		expect(plan.units[0].lines).toEqual([])
	})
})

// ── Merge forward-only (minUnitDur 1.0, maxMergeGap 0.8) ─────────────────────

describe('planDubUnits — merge forward-only', () => {
	test('unit ngắn + gap ≤ maxMergeGap → nối vào unit kế: text space, ids nối, window min→max', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'qua', start: 0.0, end: 0.6 },
			{ id: 'seg-002', textFinal: 'đây', start: 0.9, end: 1.5 } // gap 0.3 ≤ 0.8
		])
		expect(plan.units).toHaveLength(1)
		const u = plan.units[0]
		expect(u.segmentIds).toEqual(['seg-001', 'seg-002'])
		expect(u.text).toBe('qua đây')
		expect(u.window).toEqual({ start: 0.0, end: 1.5 })
	})

	test('gap > maxMergeGap → không merge, unit ngắn giữ nguyên', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'qua', start: 0.0, end: 0.6 },
			{ id: 'seg-002', textFinal: 'một câu dài hơn hẳn', start: 1.5, end: 3.0 } // gap 0.9 > 0.8
		])
		expect(plan.units).toHaveLength(2)
		expect(plan.units[0].segmentIds).toEqual(['seg-001'])
		expect(plan.units[0].window).toEqual({ start: 0.0, end: 0.6 })
	})

	test('boundary windowDur == minUnitDur → KHÔNG merge (điều kiện strict <)', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'đủ dài', start: 0.0, end: 1.0 }, // windowDur == 1.0
			{ id: 'seg-002', textFinal: 'tiếp', start: 1.3, end: 2.0 }
		])
		expect(plan.units).toHaveLength(2)
	})

	test('boundary gap == maxMergeGap → merge (điều kiện ≤)', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'ngắn', start: 0.0, end: 0.5 },
			{ id: 'seg-002', textFinal: 'tiếp', start: 1.3, end: 2.0 } // gap đúng 0.8
		])
		expect(plan.units).toHaveLength(1)
		expect(plan.units[0].segmentIds).toEqual(['seg-001', 'seg-002'])
	})

	test('forward-only: unit ngắn trước gộp vào unit kế, unit sau đó không gộp ngược', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'ngắn', start: 0.0, end: 0.5 },
			{ id: 'seg-002', textFinal: 'câu giữa dài hơn mức tối thiểu', start: 0.7, end: 3.0 },
			{ id: 'seg-003', textFinal: 'câu cuối', start: 3.2, end: 4.2 }
		])
		expect(plan.units).toHaveLength(2)
		expect(plan.units[0].segmentIds).toEqual(['seg-001', 'seg-002'])
		expect(plan.units[0].window).toEqual({ start: 0.0, end: 3.0 })
		expect(plan.units[1].segmentIds).toEqual(['seg-003'])
	})

	test('chuỗi unit ngắn gap nhỏ → merge đến hết thành 1 unit', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'a', start: 0.0, end: 0.4 },
			{ id: 'seg-002', textFinal: 'b', start: 0.5, end: 0.8 }, // gap 0.1
			{ id: 'seg-003', textFinal: 'c', start: 1.0, end: 1.2 } // gap 0.2
		])
		expect(plan.units).toHaveLength(1)
		expect(plan.units[0].segmentIds).toEqual(['seg-001', 'seg-002', 'seg-003'])
		expect(plan.units[0].window).toEqual({ start: 0.0, end: 1.2 })
	})

	test('unit CUỐI ngắn không có unit kế → giữ nguyên (không merge)', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'câu đầu đủ dài', start: 0.0, end: 3.0 },
			{ id: 'seg-002', textFinal: 'ngắn cuối', start: 3.1, end: 3.5 }
		])
		expect(plan.units).toHaveLength(2)
		expect(plan.units[1].segmentIds).toEqual(['seg-002'])
	})

	test('merged unit vẫn ngắn → tiếp tục merge với unit kế nữa (lặp đến hết)', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'a', start: 0.0, end: 0.4 },
			{ id: 'seg-002', textFinal: 'b', start: 0.6, end: 0.9 }, // merged 0→0.9 vẫn ngắn
			{ id: 'seg-003', textFinal: 'câu kết dài', start: 1.1, end: 2.4 } // gap 0.2 ≤ 0.8
		])
		expect(plan.units).toHaveLength(1)
		expect(plan.units[0].segmentIds).toEqual(['seg-001', 'seg-002', 'seg-003'])
	})

	test('cueIds nối theo thứ tự khi merge', () => {
		const plan = planOf(
			[
				{ id: 'seg-001', textFinal: 'qua', start: 0.0, end: 0.6 },
				{ id: 'seg-002', textFinal: 'đây', start: 0.9, end: 1.5 }
			],
			[
				{ id: 'cue-001', segmentId: 'seg-001' },
				{ id: 'cue-002', segmentId: 'seg-002' }
			]
		)
		expect(plan.units[0].cueIds).toEqual(['cue-001', 'cue-002'])
	})

	test('unitId đánh số lại sau merge: u-001… liên tục', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'ngắn', start: 0.0, end: 0.5 },
			{ id: 'seg-002', textFinal: 'tiếp', start: 0.7, end: 2.0 },
			{ id: 'seg-003', textFinal: 'riêng', start: 5.0, end: 6.5 }
		])
		expect(plan.units.map((u) => u.unitId)).toEqual(['u-001', 'u-002'])
	})
})

// ── estDur + flags ───────────────────────────────────────────────────────────

describe('planDubUnits — estDur + flags', () => {
	test('estDur = chars / cpsTTS (NFC chars); > windowDur → EST_OVER', () => {
		// 28 NFC chars / 13 = 2.1538… > 2.0
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'Xin chào các bạn nhé các bạn', start: 0.0, end: 2.0 }
		])
		expect(plan.units[0].estDur).toBeCloseTo(28 / 13, 10)
		expect(plan.units[0].flags).toEqual(['EST_OVER'])
	})

	test('estDur == windowDur → KHÔNG flag (điều kiện strict >)', () => {
		// 26 chars / 13 = 2.0 == windowDur 2.0
		const plan = planOf([{ id: 'seg-001', textFinal: 'Hôm nay trời đẹp quá bạn ạ', start: 0.0, end: 2.0 }])
		expect(plan.units[0].text).toHaveLength(26)
		expect(plan.units[0].estDur).toBeCloseTo(2.0, 10)
		expect(plan.units[0].flags).toEqual([])
	})

	test('estDur tính trên text SAU merge', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'qua', start: 0.0, end: 0.6 },
			{ id: 'seg-002', textFinal: 'đây', start: 0.9, end: 1.5 }
		])
		// 'qua đây' = 7 chars / 13 ≈ 0.538 ≤ 1.5 → không flag
		expect(plan.units[0].estDur).toBeCloseTo(7 / 13, 10)
		expect(plan.units[0].flags).toEqual([])
	})

	test('cpsTTS khác → estDur thay đổi (13 là default vi, lookup là việc executor)', () => {
		const plan = planDubUnits({
			...fixtureOf([{ id: 'seg-001', textFinal: 'abcd', start: 0, end: 0.3 }]),
			config: { minUnitDur: 1.0, maxMergeGap: 0.8, cpsTTS: 8 }
		})
		expect(plan.units[0].estDur).toBeCloseTo(4 / 8, 10)
	})

	test('FOREIGN_CHARS khi text chứa CJK (zh-leak) — mềm, gộp chung flags', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: '你好 world', start: 0.0, end: 3.0 } // 9 chars / 13 ≤ 3 → chỉ flag FOREIGN
		])
		expect(plan.units[0].flags).toEqual(['FOREIGN_CHARS'])
	})

	test('FOREIGN_CHARS: kana + hangul + CJK punctuation đều dính; tiếng Việt Latin mở rộng sạch', () => {
		expect(FOREIGN_CHARS_PATTERN.test('你好')).toBe(true)
		expect(FOREIGN_CHARS_PATTERN.test('テスト')).toBe(true)
		expect(FOREIGN_CHARS_PATTERN.test('한국어')).toBe(true)
		expect(FOREIGN_CHARS_PATTERN.test('，。')).toBe(true)
		expect(FOREIGN_CHARS_PATTERN.test('Xin chào, hẹn gặp lại!')).toBe(false)
		expect(FOREIGN_CHARS_PATTERN.test('đường lắp đặt系統')).toBe(true)
	})

	test('cả 2 flags cùng lúc: EST_OVER + FOREIGN_CHARS', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: '你好 bạn ơi nhiều chữ quá', start: 0.0, end: 1.0 } // 20 chars / 13 ≈ 1.54 > 1.0
		])
		expect(plan.units[0].flags).toEqual(['EST_OVER', 'FOREIGN_CHARS'])
	})
})

// ── Edge cases ───────────────────────────────────────────────────────────────

describe('planDubUnits — edge cases', () => {
	test('segments rỗng → plan 0 units (không lỗi)', () => {
		const plan = planOf([])
		expect(plan.units).toEqual([])
	})

	test('window wordtimestamps lệch thứ tự segment (overlap) → gap âm vẫn merge (≤ maxMergeGap)', () => {
		const plan = planOf([
			{ id: 'seg-001', textFinal: 'qua', start: 0.0, end: 0.6 },
			{ id: 'seg-002', textFinal: 'đây', start: 0.5, end: 1.5 } // overlap — gap âm
		])
		expect(plan.units).toHaveLength(1)
		expect(plan.units[0].window).toEqual({ start: 0.0, end: 1.5 })
	})
})
