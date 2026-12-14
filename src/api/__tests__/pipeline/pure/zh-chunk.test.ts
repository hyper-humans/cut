// Tests pure chunker split-first (tickets build-subtitles-refactor 08 + 07 —
// spec ticket 03): greedy punct tiers + caps kép (duration ≤ maxCueDuration,
// chars ≤ MAX_ZH_CHARS_PER_CUE 19 — tuned từ 18 bằng golden test này: 18
// chặn mất cắt comma 19 chars của seg-006), merge chunk ngắn (tiny forward,
// chunk cuối backward, punct-only backward + fragment merge theo chars —
// dub-quality 10: chunk ≤ 8 chars nối neighbor tới 22), LLM split bằng word
// indices, mechanical fallback proportional word-boundary, pullback punct khi
// duration-bound giữa segment. Golden test chạy trên data THẬT project
// 08a61737 (zh-chunk-fixture.test-helper — 11 segments, 173 words).
//
// Re-tune 07 (ticket 06): minCueDuration 0.625 → 0.833 — golden re-derive bằng
// test: layout chunk GIỮ NGUYÊN (25 cues resolved, cùng texts — pullback/merge
// không đổi vì các mảnh đều ≥ 0.833s); khác biệt duy nhất: `霎时间，` (0.72s,
// seg-006) giờ là tiny UNMERGEABLE (forward merge 4+19=23 chars > cap 19) —
// cue giữ nguyên, timing extension (clamp toàn cục ticket 05) cứu.
// Re-tune 07b (pivot quality-first): cps fixture 17 → 20 + CHAR_BUDGET_FACTOR
// 1.0 (bỏ đệm 0.9) — chỉ đổi charBudgetVi, layout chunk không phụ thuộc cps.
import { describe, expect, test } from 'bun:test'

import type { ChunkConstraints, ZhChunk } from '@api/pipeline/pure/zh-chunk'
import {
	CHAR_BUDGET_FACTOR,
	FRAG_MERGED_MAX_CHARS,
	MAX_ZH_CHARS_PER_CUE,
	applyLlmSplit,
	chunkZhSegment,
	mergeShortChunks,
	mechanicalSplitChunk,
	synthesizeWords,
} from '@api/pipeline/pure/zh-chunk'
import { charLen } from '@api/pipeline/pure/line-split'
import type { TranscriptSegment, TranscriptWord } from '@api/pipeline/types'

import { REAL_SEGMENTS } from '@api/__tests__/pipeline/pure/zh-chunk-fixture.test-helper'

// ── Fixtures ────────────────────────────────────────────────────────────────

const CONS: ChunkConstraints = { maxCueDuration: 7, minCueDuration: 0.833, cps: 20 }

interface WordSpec {
	t: string
	s: number // start
	e: number // end
	p?: string // punctuation bám sau word
}

const zhWords = (specs: WordSpec[]): TranscriptWord[] =>
	specs.map(({ t, s, e, p }) => ({ text: t, start: s, end: e, punctuation: p ?? '', confidence: 1 }))

// Words đơn ký tự đều nhau — nhanh (0.05s/word) cho case chars-cap, chậm cho
// case duration-cap. text ghép lại == segment.text (canonical invariant).
const unitWords = (text: string, { step = 0.05 } = {}): { words: TranscriptWord[]; text: string } => {
	const chars = [...text]
	const words: TranscriptWord[] = []
	let i = 0
	for (const ch of chars) {
		if ('。！？…，；、：'.includes(ch)) {
			words[words.length - 1]!.punctuation = ch
			continue
		}
		words.push({ text: ch, start: i * step, end: (i + 1) * step, punctuation: '', confidence: 1 })
		i++
	}
	return { words, text: chars.join('') }
}

const segOf = (id: string, words: TranscriptWord[], text: string): TranscriptSegment => ({
	id,
	start: words[0]?.start ?? 0,
	end: words[words.length - 1]?.end ?? 0,
	text,
	speakerId: null,
	words,
})

const chunk = (words: TranscriptWord[], text: string, cons = CONS) =>
	mergeShortChunks(chunkZhSegment(segOf('seg-t', words, text), cons), cons)

// ── Invariants chung — mọi layout đều phải giữ ──────────────────────────────

function expectInvariants(chunks: ZhChunk[], words: TranscriptWord[], cons = CONS): void {
	expect(chunks.length).toBeGreaterThan(0)
	const canonical = words.map((w) => w.text + (w.punctuation ?? '')).join('')
	expect(chunks.map((c) => c.text).join('')).toBe(canonical)
	let prev = -1
	for (const c of chunks) {
		expect(c.wordRange[0]).toBe(prev + 1) // liên tiếp, phủ kín
		prev = c.wordRange[1]
		const dur = c.window.end - c.window.start
		expect(dur).toBeLessThanOrEqual(cons.maxCueDuration + 1e-9)
		const chars = [...c.text].length
		// Fragment slack (dub-quality 10): merge mảnh cho phép chunk không flag
		// tới FRAG_MERGED_MAX_CHARS; vượt ngưỡng đó chỉ có thể là overCapNoPunct
		// chưa resolve
		if (chars > FRAG_MERGED_MAX_CHARS) expect(c.overCapNoPunct).toBe(true)
		expect(c.window.start).toBe(words[c.wordRange[0]].start)
		expect(c.window.end).toBe(words[c.wordRange[1]].end)
		const expectedBudget = Math.floor(cons.cps * dur * CHAR_BUDGET_FACTOR)
		expect(c.charBudgetVi).toBe(expectedBudget)
	}
	expect(prev).toBe(words.length - 1)
}

// ── Chunker cơ bản ──────────────────────────────────────────────────────────

describe('chunkZhSegment — caps + greedy', () => {
	test('segment vừa caps → 1 chunk, không flag', () => {
		const { words, text } = unitWords('杀意归一。') // 5 chars
		const chunks = chunk(words, text)
		expect(chunks.length).toBe(1)
		expect(chunks[0]!.overCapNoPunct).toBe(false)
		expect(chunks[0]!.text).toBe('杀意归一。')
		expectInvariants(chunks, words)
	})

	test('over-cap chars → đóng tại punct gần nhất mà chunk đầu ≤ cap', () => {
		// 10 chars + ，+ 10 chars + 。= 22 chars (punct tính) → cut sau comma (11 chars)
		const { words, text } = unitWords('一二三四五六七八九十，一二三四五六七八九十。')
		const chunks = chunk(words, text)
		expect(chunks.length).toBe(2)
		expect(chunks[0]!.text).toBe('一二三四五六七八九十，')
		expect(chunks[0]!.text.endsWith('，')).toBe(true)
		expectInvariants(chunks, words)
	})

	test('punct đầu nằm ngoài cap boundary → lùi về punct trước đó dùng được', () => {
		// comma sau tại cumulative 23 (> 19 skip), comma đầu tại cumulative 10 (≤ 19)
		const { words, text } = unitWords('一二三四五六七八九，一二三四五六七八九十十一十二，')
		const chunks = chunk(words, text)
		expect(chunks[0]!.text).toBe('一二三四五六七八九，')
		expectInvariants(chunks, words)
	})

	test('comma tại đúng cap 19 vẫn dùng được (regression seg-006 — cap tuned 18→19)', () => {
		// 18 chars + ，= 19 chars ≤ cap → cut tại comma, KHÔNG flag (chunker raw);
		// tail '好啊。' 3 chars là short fragment → merge ngược (dub-quality 10)
		const { words, text } = unitWords('一二三四五六七八九十一二三四五六七八，好啊。')
		const raw = chunkZhSegment(segOf('seg-t', words, text), CONS)
		expect(raw[0]!.text).toBe('一二三四五六七八九十一二三四五六七八，')
		expect(raw[0]!.overCapNoPunct).toBe(false)
		expect(raw[0]!.text.length).toBe(19)
		const chunks = mergeShortChunks(raw, CONS)
		expect(chunks.map((c) => c.text)).toEqual(['一二三四五六七八九十一二三四五六七八，好啊。'])
		expectInvariants(chunks, words)
	})

	test('duration cap — speech chậm, kéo cut về punct khi cả 2 mảnh ≥ minCueDuration', () => {
		// 0.5s/word: comma sau word thứ 8 (ends 4.0s) → cut tại comma (cả 2 mảnh
		// ≥ 0.833s) thay vì cắt giữa clause ở ranh giới 7s
		const chars1 = '八'.repeat(8)
		const chars2 = '七'.repeat(7)
		const words = [
			...chars1.split('').map((ch, i) => ({ text: ch, start: i * 0.5, end: (i + 1) * 0.5, punctuation: i === 7 ? '，' : '', confidence: 1 })),
			...chars2.split('').map((ch, i) => ({ text: ch, start: 4 + i * 0.5, end: 4 + (i + 1) * 0.5, punctuation: i === 6 ? '。' : '', confidence: 1 })),
		]
		const chunks = chunk(words, `${chars1}，${chars2}。`)
		expect(chunks.length).toBe(2)
		expect(chunks[0]!.text.endsWith('，')).toBe(true)
		expect(chunks[0]!.window.end - chunks[0]!.window.start).toBeCloseTo(4.0, 5)
		expectInvariants(chunks, words)
	})

	test('duration cap — không punct trong tầm (hoặc mảnh quá ngắn) → cắt tại 7s', () => {
		// 20 words × 0.5s = 10s không punct → chunk 1 = 7s (14 words), chunk 2 = 3s
		const chars = '十'.repeat(20)
		const words = chars.split('').map((ch, i) => ({
			text: ch,
			start: i * 0.5,
			end: (i + 1) * 0.5,
			punctuation: i === 19 ? '。' : '',
			confidence: 1,
		}))
		const chunks = chunk(words, `${chars}。`)
		expect(chunks.length).toBe(2)
		expect(chunks[0]!.window.end - chunks[0]!.window.start).toBeCloseTo(7, 5)
		expectInvariants(chunks, words)
	})

	test('segment hết trước khi duration chạm cap → giữ nguyên, không pullback fragment', () => {
		// 4.12s, 13 chars có comma giữa — KHÔNG cắt (fragment segment ngắn có punct)
		const { words, text } = unitWords('一剑断三臂，此子好狠的手段。', { step: 0.3 })
		const chunks = chunk(words, text)
		expect(chunks.length).toBe(1)
		expectInvariants(chunks, words)
	})
})

// ── Flag + mechanical fallback ──────────────────────────────────────────────

describe('overCapNoPunct — flag + mechanicalSplitChunk', () => {
	test('over-cap không punct dùng được → flag nguyên chunk', () => {
		const { words, text } = unitWords('原本雄浑至极的气息此刻已然变得紊乱不堪。') // 20 chars, chỉ 。cuối
		const raw = chunkZhSegment(segOf('seg-t', words, text), CONS)
		expect(raw.length).toBe(1)
		expect(raw[0]!.overCapNoPunct).toBe(true)
		// merge không xoá flag, text giữ nguyên
		const merged = mergeShortChunks(raw, CONS)
		expect(merged[0]!.overCapNoPunct).toBe(true)
	})

	test('mechanicalSplitChunk — chia đều ≤ cap, contiguous, không flag khi ≤ cap', () => {
		const { words, text } = unitWords('一'.repeat(30))
		const raw = chunkZhSegment(segOf('seg-t', words, text), CONS)
		expect(raw[0]!.overCapNoPunct).toBe(true)
		const pieces = mechanicalSplitChunk(raw[0]!, words, CONS)
		expect(pieces.length).toBe(2)
		for (const p of pieces) {
			expect([...p.text].length).toBeLessThanOrEqual(MAX_ZH_CHARS_PER_CUE)
			expect(p.overCapNoPunct).toBe(false)
		}
		expect(pieces.map((p) => p.text).join('')).toBe(text)
		let prev = -1
		for (const p of pieces) {
			expect(p.wordRange[0]).toBe(prev + 1)
			prev = p.wordRange[1]
		}
	})

	test('mechanicalSplitChunk — word đơn unbreakable giữ nguyên flag', () => {
		const words: TranscriptWord[] = [{ text: '一'.repeat(25), start: 0, end: 1, punctuation: '', confidence: 1 }]
		const raw = chunkZhSegment(segOf('seg-t', words, '一'.repeat(25)), CONS)
		expect(raw[0]!.overCapNoPunct).toBe(true)
		expect(mechanicalSplitChunk(raw[0]!, words, CONS)).toEqual(raw)
	})

	test('chunk không flag → mechanical no-op trả nguyên', () => {
		const { words, text } = unitWords('杀意归一。')
		const [only] = chunk(words, text)
		expect(mechanicalSplitChunk(only!, words, CONS)).toEqual([only])
	})
})

// ── LLM split — word indices ────────────────────────────────────────────────

describe('applyLlmSplit — validate + apply', () => {
	const makeFlagged = () => {
		const { words, text } = unitWords('一'.repeat(25))
		const [flagged] = chunkZhSegment(segOf('seg-t', words, text), CONS)
		return { flagged: flagged!, words, text }
	}

	test('cuts hợp lệ → pieces ≤ cap, phủ kín, không flag', () => {
		const { flagged, words, text } = makeFlagged()
		const pieces = applyLlmSplit(flagged, words, [10, 18], CONS)!
		expect(pieces.length).toBe(3)
		for (const p of pieces) expect([...p.text].length).toBeLessThanOrEqual(MAX_ZH_CHARS_PER_CUE)
		expect(pieces.map((p) => p.text).join('')).toBe(text)
		expect(pieces.some((p) => p.overCapNoPunct)).toBe(false)
	})

	test('cut-before semantics (ticket 07 regression): cut k → piece trước kết thúc word k−1', () => {
		const { flagged, words } = makeFlagged() // 25 words đơn ký tự
		const pieces = applyLlmSplit(flagged, words, [10], CONS)!
		expect(pieces).toHaveLength(2)
		expect(pieces[0].text).toBe('一'.repeat(10)) // words 0..9 — cut TRƯỚC word 10
		expect(pieces[1].text).toBe('一'.repeat(15)) // words 10..24
		expect(pieces[0].wordRange).toEqual([0, 9])
		expect(pieces[1].wordRange).toEqual([10, 24])
	})

	test('cut ngoài range / không đơn điệu / piece vượt cap → null', () => {
		const { flagged, words } = makeFlagged()
		expect(applyLlmSplit(flagged, words, [0], CONS)).toBeNull() // ≤ wordRange[0]
		expect(applyLlmSplit(flagged, words, [25], CONS)).toBeNull() // > wordRange[1]
		expect(applyLlmSplit(flagged, words, [10, 10], CONS)).toBeNull() // không tăng
		expect(applyLlmSplit(flagged, words, [12, 5], CONS)).toBeNull() // giảm
		expect(applyLlmSplit(flagged, words, [], CONS)).toBeNull() // rỗng — không cắt thì không gọi
		// piece vượt cap: word nào đó dài khiến piece > cap — word đơn đã unbreakable
		// nên override: dùng words đa dạng, cut tạo piece 20 chars
		const { words: w2, text: t2 } = unitWords('一'.repeat(20))
		const [flagged2] = chunkZhSegment(segOf('seg-t', w2, t2), CONS)
		expect(applyLlmSplit(flagged2!, w2, [], CONS)).toBeNull()
	})

	test('chunk không flag → null (stage chỉ gọi cho flagged)', () => {
		const { words, text } = unitWords('杀意归一。')
		const [only] = chunk(words, text)
		expect(applyLlmSplit(only!, words, [2], CONS)).toBeNull()
	})
})

// ── Merge chunk ngắn ────────────────────────────────────────────────────────

describe('mergeShortChunks', () => {
	test('tiny giữa segment merge sang KẾ khi merged thỏa caps', () => {
		// '霎时间，' 0.7s (4 chars) + 12 chars 2.4s → merged 16 chars ≤ 19
		const words = [
			...unitWords('霎时间，', { step: 0.175 }).words,
			...unitWords('十个字十个字十个', { step: 0.2 }).words.map((w) => ({
				...w,
				start: w.start + 0.7,
				end: w.end + 0.7,
			})),
		]
		const chunks = chunk(words, '霎时间，十个字十个字十个')
		expect(chunks.length).toBe(1)
		expect(chunks[0]!.text).toBe('霎时间，十个字十个字十个')
		expectInvariants(chunks, words)
	})

	test('tiny CUỐI merge lùi về TRƯỚC qua fragment slack (20 chars ≤ FRAG_MERGED_MAX_CHARS)', () => {
		// 15 chars + tiny 5 chars (…… = 2 codepoints) = 20 > cap 19 nhưng ≤ 22
		// (dub-quality 10) → cue cụt "却始终……" được nối về câu trước
		const words: TranscriptWord[] = [
			{ text: '大片漆黑组织虽然还在不断蠕动', start: 0, end: 2.25, punctuation: '，', confidence: 1 },
			{ text: '却始终', start: 2.25, end: 2.7, punctuation: '……', confidence: 1 },
		]
		const chunks = chunk(words, '大片漆黑组织虽然还在不断蠕动，却始终……')
		expect(chunks.map((c) => c.text)).toEqual(['大片漆黑组织虽然还在不断蠕动，却始终……'])
		expect(chunks[0]!.overCapNoPunct).toBe(false)
		expectInvariants(chunks, words)
	})

	test('mảnh (lead-in lẫn mid-segment) + neighbor 19 = 23 → MERGE (cap 28, dub-quality 10 vòng 3)', () => {
		// Lead-in (chunk đầu): 4 + 19 = 23 ≤ 28 → nối (cue flash hết)
		const leadWords = [
			...unitWords('霎时间，', { step: 0.175 }).words,
			...unitWords('一二三四五六七八九十一二三四五六七八，', { step: 0.2 }).words.map((w) => ({
				...w,
				start: w.start + 0.7,
				end: w.end + 0.7,
			})),
		]
		const leadChunks = chunk(leadWords, '霎时间，一二三四五六七八九十一二三四五六七八，')
		expect(leadChunks.map((c) => c.text)).toEqual(['霎时间，一二三四五六七八九十一二三四五六七八，'])
		expectInvariants(leadChunks, leadWords)
		// Mid-segment (sau chunk 19): 19 + 4 = 23 ≤ 28 → cũng nối
		const midWords = [
			...unitWords('一二三四五六七八九十一二三四五六七八，', { step: 0.2 }).words,
			...unitWords('霎时间，', { step: 0.175 }).words.map((w) => ({
				...w,
				start: w.start + 3.8,
				end: w.end + 3.8,
			})),
		]
		const midChunks = chunk(midWords, '一二三四五六七八九十一二三四五六七八，霎时间，')
		expect(midChunks.map((c) => c.text)).toEqual(['一二三四五六七八九十一二三四五六七八，霎时间，'])
		expectInvariants(midChunks, midWords)
		// Vượt cap: 20 + 9 = 29 > 28 → không ghép
		const overWords = [
			...unitWords('一二三四五六七八九十一二三四五六七', { step: 0.2 }).words,
			...unitWords('八，', { step: 0.175 }).words.map((w) => ({ ...w, start: w.start + 3.6, end: w.end + 3.6 })),
		]
		const overChunks = chunk(overWords, '一二三四五六七八九十一二三四五六七')
		expect(overChunks).toHaveLength(1)
		expectInvariants(overChunks, overWords)
	})

	test('punctuation-only chunk merge về TRƯỚC (rule VL)', () => {
		const words: TranscriptWord[] = [
			{ text: '杀意归一', start: 0, end: 0.8, punctuation: '。', confidence: 1 },
			{ text: '……', start: 0.8, end: 0.9, punctuation: '', confidence: 1 },
		]
		const chunks = chunk(words, '杀意归一。……')
		expect(chunks.length).toBe(1)
		expect(chunks[0]!.text).toBe('杀意归一。……')
	})
})

// ── Synthesize words — fallback segment thiếu words[] (spec 03 điểm 1) ──────

describe('synthesizeWords — pattern VL, timing proportional theo ký tự', () => {
	const segOfText = (text: string, start = 0, end = 4): TranscriptSegment => ({
		id: 'seg-t',
		start,
		end,
		text,
		speakerId: null,
		words: [],
	})

	test('cắt theo punct (punct gắn sau word đứng trước), timing proportional trong window', () => {
		const seg = segOfText('杀意归一。乌鸦重逢，', 2, 6) // 10 ký tự, window 4s
		const words = synthesizeWords(seg)
		expect(words.map((w) => w.text)).toEqual(['杀意归一', '乌鸦重逢'])
		expect(words[0].punctuation).toBe('。')
		expect(words[1].punctuation).toBe('，')
		// proportional: word1 5/10 chars → [2, 4]; word2 5/10 → [4, 6]
		expect(words[0].start).toBeCloseTo(2, 9)
		expect(words[0].end).toBeCloseTo(4, 9)
		expect(words[1].start).toBeCloseTo(4, 9)
		expect(words[1].end).toBeCloseTo(6, 9)
		// rebuild canonical khớp segment.text
		expect(words.map((w) => w.text + (w.punctuation ?? '')).join('')).toBe(seg.text)
	})

	test('không punct → 1 word phủ cả segment', () => {
		const seg = segOfText('一二三四五六', 1, 3)
		const words = synthesizeWords(seg)
		expect(words).toHaveLength(1)
		expect(words[0].text).toBe('一二三四五六')
		expect(words[0].start).toBe(1)
		expect(words[0].end).toBe(3)
		expect(words[0].confidence).toBeNull()
	})

	test('chunker chạy trên synthesized words → cuts tại punct + invariants giữ trọn', () => {
		// 22 chars không words[] — chunker cắt tại comma 19 chars như words thật;
		// tail '好啊。' 3 chars merge ngược qua fragment slack (dub-quality 10)
		const seg = segOfText('一二三四五六七八九十一二三四五六七八，好啊。', 0, 2.2)
		const words = synthesizeWords(seg)
		const chunks = mergeShortChunks(chunkZhSegment({ ...seg, words }, CONS), CONS)
		expect(chunks.map((c) => c.text)).toEqual(['一二三四五六七八九十一二三四五六七八，好啊。'])
		expectInvariants(chunks, words)
	})

	test('text rỗng → [] (caller quyết throw — upstream anomaly)', () => {
		expect(synthesizeWords(segOfText('', 0, 2))).toEqual([])
	})
})

// ── Golden — data thật project 08a61737 ─────────────────────────────────────

describe('golden — 11 segments thật (08a61737)', () => {
	const CONS17 = CONS
	const counts: Record<string, number> = {}

	const all = REAL_SEGMENTS.map((seg) => {
		const chunks = mergeShortChunks(chunkZhSegment(seg, CONS17), CONS17)
		counts[seg.id] = chunks.length
		return { seg, chunks }
	})

	test('data truth: canonical rebuild khớp 100% segment.text', () => {
		for (const { seg } of all) {
			const canonical = seg.words.map((w) => w.text + (w.punctuation ?? '')).join('')
			expect(canonical).toBe(seg.text)
		}
	})

	test('số cue per segment khớp golden (tổng 20 — dub-quality 10: fragment + lead-in merge)', () => {
		expect(counts).toEqual({
			'seg-001': 2, // lead-in merge: "星源古墟之内，" + 17 chars = 24 ≤ FRAG_MERGED_MAX_CHARS
			'seg-002': 1, // fragment merge: "危急关头，" + 16 chars = 21 ≤ FRAG_MERGED_MAX_CHARS
			'seg-003': 2,
			'seg-004': 1,
			'seg-005': 1,
			'seg-006': 2, // lead-in merge: "霎时间，" + 19 chars = 23 ≤ FRAG_MERGED_MAX_CHARS
			'seg-007': 3,
			'seg-008': 1,
			'seg-009': 2,
			'seg-010': 2,
			'seg-011': 3, // fragment merge: tail "却始终……" + 15 chars = 20
		})
	})

	test('lead-in merge (dub-quality 10): `霎时间，` 0.72s giờ NỐI với clause kế — hết cue flash', () => {
		const seg6 = all.find(({ seg }) => seg.id === 'seg-006')!
		expect(seg6.chunks.map((c) => c.text)).toEqual([
			'霎时间，所有战王的目光纷纷落向那三道断臂身影，', // 4 + 19 = 23 ≤ FRAG_LEAD_IN_MAX_CHARS 26
			'脸上写满了难以置信。',
		])
		const first = seg6.chunks[0]!
		const dur = first.window.end - first.window.start
		expect(dur).toBeGreaterThan(CONS17.minCueDuration) // window trải qua lead-in — không còn cue 0.72s
	})

	test('invariants giữ trọn trên toàn bộ segments thật', () => {
		for (const { seg, chunks } of all) expectInvariants(chunks, seg.words, CONS17)
	})

	test('đúng 1 chunk flagged — seg-010 (20 chars, không punct trong tầm)', () => {
		const flagged = all.flatMap(({ seg, chunks }) => chunks.filter((c) => c.overCapNoPunct).map((c) => ({ seg, c })))
		expect(flagged.length).toBe(1)
		expect(flagged[0]!.seg.id).toBe('seg-010')
		expect(flagged[0]!.c.text).toBe('原本雄浑至极的气息此刻已然变得紊乱不堪。')
	})

	test('seg-006 cắt tại comma 19 chars (regression cap 18→19) rồi lead-in merge nối', () => {
		// Chunker RAW vẫn cắt tại comma 4 chars (punct gần nhất từ phải với chunk
		// đầu ≤ cap) — fragment merge lead-in nối về sau
		const seg6 = all.find(({ seg }) => seg.id === 'seg-006')!
		const raw = chunkZhSegment(seg6.seg, CONS17)
		expect(raw[0]!.text).toBe('霎时间，')
		expect(mergeShortChunks(raw, CONS17).map((c) => c.text)).toEqual([
			'霎时间，所有战王的目光纷纷落向那三道断臂身影，',
			'脸上写满了难以置信。',
		])
		const { chunks } = all.find(({ seg }) => seg.id === 'seg-001')!
		expect(chunks[0]!.text).toBe('星源古墟之内，我与失散许久的好兄弟乌鸦终于重逢，') // lead-in 24 chars
	})

	test('expected vi (ratio 4.38 đo được) ≤ 84 cho chunk thường — slack merge được ngoại lệ (budget re-enforce)', () => {
		for (const { chunks } of all) {
			for (const c of chunks) {
				if (c.overCapNoPunct) continue
				const zh = [...c.text.replace(/[，。！？、；：…]/g, '')].length
				if (charLen(c.text) > MAX_ZH_CHARS_PER_CUE) {
					// fragment/lead-in merge (dub-quality 10): hiển thị thật phụ thuộc
					// budget = cps × dur — bản dịch những cue này ngắn gọn hơn ratio
					// pessimistic 4.38 (term-dense)
					expect(charLen(c.text)).toBeLessThanOrEqual(FRAG_MERGED_MAX_CHARS)
					continue
				}
				expect(Math.round(zh * 4.38)).toBeLessThanOrEqual(84)
			}
		}
	})
})
