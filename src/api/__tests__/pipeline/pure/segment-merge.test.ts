// Tests pure tiny-segment merge (dub-quality 10 — segment-merge): segment ASR
// mảnh (≤ 8 ký tự zh) nương về segment kề trong gap ≤ 1.0s; dữ liệu thật
// project 08a61737/833893c4: "杀意归一。" cách câu trước 0.76s thành cue riêng,
// "怎么办？" sau pause > 1s là interjection thật phải giữ cue riêng.
import { describe, expect, test } from 'bun:test'

import {
	SEGMENT_MERGE_GAP_SECONDS,
	TINY_SEGMENT_MAX_CHARS,
	groupTinySegments,
	mergeGroupSegments,
} from '@api/pipeline/pure/segment-merge'
import type { TranscriptSegment, TranscriptWord } from '@api/pipeline/types'

// ── Fixtures ────────────────────────────────────────────────────────────────

// Words đơn ký tự trải đều trong [start, end], punctuation bám sau word đứng
// trước (không đốt step) — đủ cho group merge (words chỉ được concat, không parse).
const wordsOf = (text: string, start: number, end: number): TranscriptWord[] => {
	const tokens = [...text]
	const puncts = '。！？…，；、：'
	const wordCount = tokens.filter((ch) => !puncts.includes(ch)).length
	const step = (end - start) / Math.max(1, wordCount)
	const words: TranscriptWord[] = []
	let i = 0
	for (const ch of tokens) {
		if (puncts.includes(ch)) {
			words[words.length - 1]!.punctuation = ch
			continue
		}
		words.push({ text: ch, start: start + i * step, end: start + (i + 1) * step, punctuation: '', confidence: 1 })
		i++
	}
	return words
}

const segOf = (id: string, text: string, start: number, end: number): TranscriptSegment => ({
	id,
	start,
	end,
	text,
	speakerId: null,
	words: wordsOf(text, start, end),
})

const LONG = '我一拳轰碎暗族三大战王防守的同时，乌鸦的最强杀招已然蓄势成型。'
const TINY_TERM = '杀意归一。' // 5 ký tự — case thật project 08a61737 seg-004

describe('groupTinySegments', () => {
	test('segment mảnh nối vào group TRƯỚC (case "杀意归一。" — gap 0.76 ≤ 1.0)', () => {
		const segs = [segOf('seg-a', LONG, 9.6, 15.2), segOf('seg-b', TINY_TERM, 15.96, 17.52)]
		const groups = groupTinySegments(segs)
		expect(groups).toHaveLength(1)
		expect(groups[0]!.segmentId).toBe('seg-a') // provenance = segment đầu
		expect(groups[0]!.segments).toHaveLength(2)
	})

	test('gap > 1.0 → KHÔNG merge (case "怎么办？" — interjection sau pause dài)', () => {
		const segs = [segOf('seg-a', LONG, 180, 190.1), segOf('seg-b', '怎么办？', 191.18, 192.02)]
		const groups = groupTinySegments(segs)
		expect(groups).toHaveLength(2)
		expect(groups.map((g) => g.segmentId)).toEqual(['seg-a', 'seg-b'])
	})

	test('gap đúng ngưỡng (== SEGMENT_MERGE_GAP_SECONDS) vẫn merge; overlap (gap âm) cũng merge', () => {
		const end = 10
		const segs = [segOf('seg-a', LONG, 3, end), segOf('seg-b', TINY_TERM, end + SEGMENT_MERGE_GAP_SECONDS, 12)]
		expect(groupTinySegments(segs)).toHaveLength(1)
		const overlapped = [segOf('seg-c', LONG, 3, 10), segOf('seg-d', TINY_TERM, 9.8, 11.5)]
		expect(groupTinySegments(overlapped)).toHaveLength(1)
	})

	test('tiny mở đầu → hấp thụ segment KẾ (title card nối vào câu sau)', () => {
		const segs = [segOf('seg-a', TINY_TERM, 0.32, 1.9), segOf('seg-b', LONG, 2.1, 8)]
		const groups = groupTinySegments(segs)
		expect(groups).toHaveLength(1)
		expect(groups[0]!.segmentId).toBe('seg-a')
		expect(groups[0]!.segments.map((s) => s.id)).toEqual(['seg-a', 'seg-b'])
	})

	test('chuỗi toàn tiny gap nhỏ → dồn 1 group', () => {
		const segs = [
			segOf('seg-a', '只见他。', 0, 0.33),
			segOf('seg-b', '鲜血狂喷。', 0.4, 1.2),
			segOf('seg-c', '无暇之躯现裂纹。', 1.3, 2.4),
		]
		const groups = groupTinySegments(segs)
		expect(groups).toHaveLength(1)
		expect(groups[0]!.segments).toHaveLength(3)
	})

	test('segment thường kề segment thường → không merge (isTiny chặn cả 2 phía)', () => {
		const segs = [segOf('seg-a', LONG, 0, 6), segOf('seg-b', 'Một câu dài hơn tám ký tự zh.', 6.2, 9)]
		expect(groupTinySegments(segs)).toHaveLength(2)
	})

	test(`TINY_SEGMENT_MAX_CHARS = ${TINY_SEGMENT_MAX_CHARS}: 8 ký tự là mảnh, 9 không`, () => {
		const base = segOf('seg-a', LONG, 0, 6)
		const tiny8 = segOf('seg-b', '一二三四五六七八', 6.1, 7)
		const tiny9 = segOf('seg-c', '一二三四五六七八九', 6.1, 7)
		expect(groupTinySegments([base, tiny8])).toHaveLength(1)
		expect(groupTinySegments([base, tiny9])).toHaveLength(2)
	})

	test('1 segment duy nhất → 1 group, không đổi', () => {
		const groups = groupTinySegments([segOf('seg-a', TINY_TERM, 0, 1)])
		expect(groups).toHaveLength(1)
		expect(groups[0]!.segmentId).toBe('seg-a')
	})
})

describe('mergeGroupSegments', () => {
	test('text + words nối liền, start/end trải toàn group, id = segment đầu', () => {
		const segs = [segOf('seg-a', LONG, 9.6, 15.2), segOf('seg-b', TINY_TERM, 15.96, 17.52)]
		const merged = mergeGroupSegments(groupTinySegments(segs)[0]!)
		expect(merged.id).toBe('seg-a')
		expect(merged.start).toBe(9.6)
		expect(merged.end).toBe(17.52)
		expect(merged.text).toBe(LONG + TINY_TERM)
		expect(merged.words).toHaveLength(wordsOf(LONG, 9.6, 15.2).length + wordsOf(TINY_TERM, 15.96, 17.52).length)
		// word anchor đầu/cuối giữ timing thật từng segment (qua quãng nghỉ)
		expect(merged.words[0]!.start).toBeCloseTo(9.6)
		expect(merged.words[merged.words.length - 1]!.end).toBeCloseTo(17.52)
	})

	test('speakerId giữ từ segment đầu; group 1 segment → nguyên bản', () => {
		const single = segOf('seg-a', LONG, 0, 6)
		const merged = mergeGroupSegments(groupTinySegments([single])[0]!)
		expect(merged).toEqual(single)
	})
})
