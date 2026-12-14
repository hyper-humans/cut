// Tests pure chunker split-first (tickets build-subtitles-refactor 08 + 07 —
// spec ticket 03): pivot punct-faithful 2026-12-14 (user feedback project
// 833893c4) — MỌI dấu câu là ranh giới cue CỨNG, 1 clause = 1 chunk = 1 cue
// ("杀意归一。" cue riêng dù mảnh); clause vượt caps (chars ≤ cap 19 hoặ
// duration ≤ maxCueDuration violated, không punct bên trong) → flag
// overCapNoPunct (chars > cap 19 hoặc duration > maxCueDuration, không punct
// bên trong clause); LLM split bằng word indices; mechanical fallback
// proportional word-boundary; punct-only merge về chunk trước là merge DUY
// NHẤT (rule VL split_by_mark — fragment/duration/lead-in merge của
// dub-quality 10 ĐÃ BỎ). Golden test chạy trên data THẬT project 08a61737
// (zh-chunk-fixture.test-helper — 11 segments, 173 words).
//
// Re-tune 07b (pivot quality-first): cps fixture 20 + CHAR_BUDGET_FACTOR 1.0
// — chỉ đổi charBudgetVi, layout chunk không phụ thuộc cps.
import { describe, expect, test } from 'bun:test'

import type { ChunkConstraints, ZhChunk } from '@api/pipeline/pure/zh-chunk'
import {
	CHAR_BUDGET_FACTOR,
	MAX_ZH_CHARS_PER_CUE,
	applyLlmSplit,
	chunkZhSegment,
	mergePunctOnlyChunks,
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
	mergePunctOnlyChunks(chunkZhSegment(segOf('seg-t', words, text), cons), cons)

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
		// Chunk sạch ≤ cap 19; vượt cap chỉ có thể là overCapNoPunct chưa resolve
		expect(chars <= MAX_ZH_CHARS_PER_CUE || c.overCapNoPunct).toBe(true)
		expect(c.window.start).toBe(words[c.wordRange[0]].start)
		expect(c.window.end).toBe(words[c.wordRange[1]].end)
		const expectedBudget = Math.floor(cons.cps * dur * CHAR_BUDGET_FACTOR)
		expect(c.charBudgetVi).toBe(expectedBudget)
	}
	expect(prev).toBe(words.length - 1)
}

// ── Chunker cơ bản ──────────────────────────────────────────────────────────

describe('chunkZhSegment — clause split tại mọi dấu câu', () => {
	test('segment vừa caps → 1 chunk, không flag', () => {
		const { words, text } = unitWords('杀意归一。') // 5 chars
		const chunks = chunk(words, text)
		expect(chunks.length).toBe(1)
		expect(chunks[0]!.overCapNoPunct).toBe(false)
		expect(chunks[0]!.text).toBe('杀意归一。')
		expectInvariants(chunks, words)
	})

	test('mỗi dấu câu là ranh giới cue cứng — comma cũng cắt (pivot punct-faithful)', () => {
		// 10 chars + ，+ 10 chars + 。→ 2 clause chunks, KHÔNG pack lại dù từng
		// clause ngắn (cũ: packing tới cap 19 gộp cross-comma thành 1 cue)
		const { words, text } = unitWords('一二三四五六七八九十，一二三四五六七八九十。')
		const chunks = chunk(words, text)
		expect(chunks.map((c) => c.text)).toEqual(['一二三四五六七八九十，', '一二三四五六七八九十。'])
		expectInvariants(chunks, words)
	})

	test('clause ngắn cuối vẫn là cue riêng — không merge ngược về clause trước', () => {
		// regression pivot: cũ '好啊。' 3 chars bị fragment-merge ngược vào clause
		// 19 chars; giờ cue riêng đúng dấu câu
		const { words, text } = unitWords('一二三四五六七八九十一二三四五六七八，好啊。')
		const raw = chunkZhSegment(segOf('seg-t', words, text), CONS)
		expect(raw.map((c) => c.text)).toEqual(['一二三四五六七八九十一二三四五六七八，', '好啊。'])
		expect(raw[0]!.overCapNoPunct).toBe(false)
		expect(raw[0]!.text.length).toBe(19)
		const chunks = mergePunctOnlyChunks(raw, CONS)
		expect(chunks.map((c) => c.text)).toEqual(['一二三四五六七八九十一二三四五六七八，', '好啊。'])
		expectInvariants(chunks, words)
	})

	test('clause tối đa 19 chars không flag (regression seg-006 — cap tuned 18→19)', () => {
		const { words, text } = unitWords('一二三四五六七八九十一二三四五六七八，')
		const [only] = chunk(words, text)
		expect(only!.overCapNoPunct).toBe(false)
		expect(only!.text.length).toBe(19)
		expectInvariants([only!], words)
	})

	test('clause speak chậm dưới duration cap — cut tại punct của clause', () => {
		// 0.5s/word: clause 1 = 8 words + ，(4s ≤ 7s) — cue riêng
		const chars1 = '八'.repeat(8)
		const chars2 = '七'.repeat(7)
		const words = [
			...chars1.split('').map((ch, i) => ({ text: ch, start: i * 0.5, end: (i + 1) * 0.5, punctuation: i === 7 ? '，' : '', confidence: 1 })),
			...chars2.split('').map((ch, i) => ({ text: ch, start: 4 + i * 0.5, end: 4 + (i + 1) * 0.5, punctuation: i === 6 ? '。' : '', confidence: 1 })),
		]
		const chunks = chunk(words, `${chars1}，${chars2}。`)
		expect(chunks.map((c) => c.text)).toEqual([`${chars1}，`, `${chars2}。`])
		expect(chunks[0]!.window.end - chunks[0]!.window.start).toBeCloseTo(4.0, 5)
		expectInvariants(chunks, words)
	})

	test('clause không punct vượt cả hai caps → flag nguyên, stage resolve', () => {
		// 20 words × 0.5s = 10s, 21 chars (gồm 。) không punct giữa → flag
		// overCapNoPunct; mirror stage: mechanicalSplitChunk 11|10 chars
		const chars = '十'.repeat(20)
		const words = chars.split('').map((ch, i) => ({
			text: ch,
			start: i * 0.5,
			end: (i + 1) * 0.5,
			punctuation: i === 19 ? '。' : '',
			confidence: 1,
		}))
		const raw = chunkZhSegment(segOf('seg-t', words, `${chars}。`), CONS)
		expect(raw).toHaveLength(1)
		expect(raw[0]!.overCapNoPunct).toBe(true)
		const pieces = mechanicalSplitChunk(raw[0]!, words, CONS)
		expect(pieces.map((p) => [...p.text].length)).toEqual([11, 10])
		expectInvariants(pieces, words)
	})

	test('clause ngắn có comma giữa → 2 clause chunks (không giữ nguyên cả segment)', () => {
		// regression pivot: cũ giữ nguyên cả segment (fragment segment ngắn có
		// punct) — giờ clause split chuẩn: 一剑断三臂， | 此子好狠的手段。
		const { words, text } = unitWords('一剑断三臂，此子好狠的手段。', { step: 0.3 })
		const chunks = chunk(words, text)
		expect(chunks.map((c) => c.text)).toEqual(['一剑断三臂，', '此子好狠的手段。'])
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
		// merge punct-only không xoá flag, text giữ nguyên
		const merged = mergePunctOnlyChunks(raw, CONS)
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

// ── Punct-only merge — merge DUY NHẤT còn lại ──────────────────────────────

describe('mergePunctOnlyChunks', () => {
	test('punctuation-only chunk merge về TRƯỚC (rule VL)', () => {
		const words: TranscriptWord[] = [
			{ text: '杀意归一', start: 0, end: 0.8, punctuation: '。', confidence: 1 },
			{ text: '……', start: 0.8, end: 0.9, punctuation: '', confidence: 1 },
		]
		const chunks = chunk(words, '杀意归一。……')
		expect(chunks.length).toBe(1)
		expect(chunks[0]!.text).toBe('杀意归一。……')
	})

	test('clause mảnh KHÔNG merge (pivot regression — case thật project 833893c4 seg-001)', () => {
		// '乌鸦的最强杀招已然蓄势成型，' + '杀意归一。' = 19 chars ≤ cap cũ —
		// fragment merge của dub-quality 10 gộp thành 1 cue → user complaint;
		// giờ 2 cue riêng đúng dấu câu
		const words: TranscriptWord[] = [
			{ text: '乌鸦的最强杀招已然蓄势成型', start: 0, end: 2.2, punctuation: '，', confidence: 1 },
			{ text: '杀意归一', start: 2.2, end: 3.0, punctuation: '。', confidence: 1 },
		]
		const chunks = chunk(words, '乌鸦的最强杀招已然蓄势成型，杀意归一。')
		expect(chunks.map((c) => c.text)).toEqual(['乌鸦的最强杀招已然蓄势成型，', '杀意归一。'])
		expectInvariants(chunks, words)
	})

	test('lead-in duration-tiny KHÔNG merge (cũ: tiny merge forward)', () => {
		// '霎时间，' 0.7s < minCueDuration — cue riêng, timing extension cứu
		const words = [
			...unitWords('霎时间，', { step: 0.175 }).words,
			...unitWords('十个字十个字十个', { step: 0.2 }).words.map((w) => ({
				...w,
				start: w.start + 0.7,
				end: w.end + 0.7,
			})),
		]
		const chunks = chunk(words, '霎时间，十个字十个字十个')
		expect(chunks.map((c) => c.text)).toEqual(['霎时间，', '十个字十个字十个'])
		expectInvariants(chunks, words)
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
		// 22 chars không words[] — clause split tại comma như words thật; tail
		// '好啊。' là cue riêng (punct-faithful pivot — không merge ngược)
		const seg = segOfText('一二三四五六七八九十一二三四五六七八，好啊。', 0, 2.2)
		const words = synthesizeWords(seg)
		const chunks = mergePunctOnlyChunks(chunkZhSegment({ ...seg, words }, CONS), CONS)
		expect(chunks.map((c) => c.text)).toEqual(['一二三四五六七八九十一二三四五六七八，', '好啊。'])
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
		const chunks = mergePunctOnlyChunks(chunkZhSegment(seg, CONS17), CONS17)
		counts[seg.id] = chunks.length
		return { seg, chunks }
	})

	test('data truth: canonical rebuild khớp 100% segment.text', () => {
		for (const { seg } of all) {
			const canonical = seg.words.map((w) => w.text + (w.punctuation ?? '')).join('')
			expect(canonical).toBe(seg.text)
		}
	})

	test('số cue per segment khớp golden (tổng 29 — pivot punct-faithful: 1 clause = 1 cue)', () => {
		expect(counts).toEqual({
			'seg-001': 3,
			'seg-002': 3,
			'seg-003': 2,
			'seg-004': 1, // "杀意归一。" — cue riêng đúng dấu câu (pivot)
			'seg-005': 2,
			'seg-006': 3, // "霎时间，" — cue riêng (cũ: lead-in merge)
			'seg-007': 4,
			'seg-008': 1, // "该死！" — segment mảnh giữ cue riêng (cũ: groupTinySegments gộp)
			'seg-009': 2,
			'seg-010': 2, // clause 20 chars flagged 1 nguyên (golden này raw — stage resolve thành 2 cues)
			'seg-011': 5, // tail "却始终……" cue riêng (cũ: fragment merge)
		})
	})

	test('cue ranh giới = clause ranh giới — 杀意归一 là cue riêng (pivot regression)', () => {
		const seg4 = all.find(({ seg }) => seg.id === 'seg-004')!
		expect(seg4.chunks.map((c) => c.text)).toEqual(['杀意归一。'])
		const seg3 = all.find(({ seg }) => seg.id === 'seg-003')!
		expect(seg3.chunks.map((c) => c.text)).toEqual([
			'我一拳轰碎暗族三大战王防守的同时，',
			'乌鸦的最强杀招已然蓄势成型。',
		])
	})

	test('`霎时间，` là cue riêng (cũ: lead-in merge của dub-quality 10)', () => {
		const seg6 = all.find(({ seg }) => seg.id === 'seg-006')!
		expect(seg6.chunks.map((c) => c.text)).toEqual([
			'霎时间，',
			'所有战王的目光纷纷落向那三道断臂身影，',
			'脸上写满了难以置信。',
		])
	})

	test('invariants giữ trọn trên toàn bộ segments thật', () => {
		for (const { seg, chunks } of all) expectInvariants(chunks, seg.words, CONS17)
	})

	test('đúng 1 chunk flagged — seg-010 (clause 20 chars > cap, không punct bên trong)', () => {
		const flagged = all.flatMap(({ seg, chunks }) => chunks.filter((c) => c.overCapNoPunct).map((c) => ({ seg, c })))
		expect(flagged.length).toBe(1)
		expect(flagged[0]!.seg.id).toBe('seg-010')
		expect(flagged[0]!.c.text).toBe('原本雄浑至极的气息此刻已然变得紊乱不堪。')
	})

	test('seg-001 clause đầu là cue riêng (cũ: lead-in merge 24 chars)', () => {
		const { chunks } = all.find(({ seg }) => seg.id === 'seg-001')!
		expect(chunks.map((c) => c.text)).toEqual([
			'星源古墟之内，',
			'我与失散许久的好兄弟乌鸦终于重逢，',
			'却遭到四族数十尊战王的联手镇压。',
		])
	})

	test('clause ≤ 19 chars → vi ratio 4.38 đo được ≤ 84 (clause > cap là flagged — stage resolve)', () => {
		for (const { chunks } of all) {
			for (const c of chunks) {
				if (c.overCapNoPunct) continue
				const zh = [...c.text.replace(/[，。！？、；：…]/g, '')].length
				expect(Math.round(zh * 4.38)).toBeLessThanOrEqual(84)
			}
		}
	})
})
