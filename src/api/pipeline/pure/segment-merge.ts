// Merge segment ASR quá nhỏ vào segment kế cận — build_subtitles phase chunk
// (dub-quality 10). Pattern VideoLingo: `_8_1_audio_task.process_srt` merge cue
// ngắn với cue kế + `split_by_mark` gộp dòng punctuation-only vào dòng trước.
// ASR cắt segment theo quãng lặng: đoạn nhấn ngắn tách khỏi câu ("杀意归一。"
// cách câu trước 0.76s, "只见他。" 0.33s) thành 1 segment riêng → 1 cue mảnh
// mất ngữ cảnh, dù nó chỉ là một phần câu văn. mergeShortChunks không cứu được
// — nó chạy TRONG 1 segment. Merge ở tầng SEGMENT (trước chunkZhSegment) để
// chunker/timing thấy 1 segment liền: window word-anchor trải qua quãng nghỉ,
// cue hiển thị đè qua pause (chuẩn SDH — khán giả đọc trọn câu qua beat).
//
// Module PURE — không I/O. Caller (build-subtitles) hợp nhất literal translation
// theo group (join space) rồi mới chunk; segmentId group = segment ĐẦU
// (provenance logs/labels/subtitles.json).
import { charLen } from './line-split'
import type { TranscriptSegment } from '../types'

// ── Hằng số — hardcode (Phụ lục A), không config ────────────────────────────

// Segment zh ≤ 8 ký tự NFC (tính cả punctuation) là "mảnh": "杀意归一。"=5,
// "只见他。"=4, "怎么办？"=4. > 8 → segment đủ nghĩa standalone, không merge.
export const TINY_SEGMENT_MAX_CHARS = 8

// Gap tối đa tới segment kề để merge (giây). Phân biệt câu bị ASR cắt giữa
// hơi thở (gap ≤ 1.0 — "杀意归一。" cách câu trước 0.76s) với lời thoại xen
// có chủ đích sau quãng lặng dài ("怎么办？" sau pause > 1s — interjection
// thật, giữ cue riêng). Overlap (gap âm) cũng đếm là kế cận.
export const SEGMENT_MERGE_GAP_SECONDS = 1.0

const EPS = 1e-9

// 1 group = 1..n segment gốc hợp nhất thành 1 "segment ảo" trước khi chunk
export interface SegmentGroup {
	segmentId: string // segment ĐẦU group — provenance
	segments: readonly TranscriptSegment[] // thứ tự gốc giữ nguyên
}

const isTiny = (seg: TranscriptSegment): boolean => charLen(seg.text) <= TINY_SEGMENT_MAX_CHARS

const isTinyGroup = (group: SegmentGroup): boolean => group.segments.every(isTiny)

// Duyệt 1 lượt trái → phải (deterministic). Tiny seg nương về group TRƯỚC
// trước (câu văn đọc tiếp tự nhiên — continuation thuộc câu trước, rule VL
// "nối vào dòng trước"); không được (đầu video / gap quá lớn) → đứng thành
// group riêng, và nếu chính nó là tiny thì HẤP THỤ segment kế khi gap nhỏ
// (tiny mở đầu kiểu title card nối vào câu sau).
export function groupTinySegments(segments: readonly TranscriptSegment[]): SegmentGroup[] {
	const groups: SegmentGroup[] = []
	for (const seg of segments) {
		const prev = groups[groups.length - 1]
		const prevEnd = prev ? prev.segments[prev.segments.length - 1]!.end : Number.NEGATIVE_INFINITY
		const adjacent = prev !== undefined && seg.start - prevEnd <= SEGMENT_MERGE_GAP_SECONDS + EPS
		if (adjacent && (isTiny(seg) || isTinyGroup(prev!))) {
			// seg tiny → nối về trước; group trước tiny → seg nối tiếp tiny
			groups[groups.length - 1] = { segmentId: prev!.segmentId, segments: [...prev!.segments, seg] }
			continue
		}
		groups.push({ segmentId: seg.id, segments: [seg] })
	}
	return groups
}

// Hợp nhất 1 group thành "segment ảo" cho chunkZhSegment/speechWindow: text +
// words nối liền (words concat — timing word-anchor thật từng segment), start/
// end trải toàn group. Group rỗng không xảy ra (group builder chỉ push ≥ 1).
export function mergeGroupSegments(group: SegmentGroup): TranscriptSegment {
	const [primary] = group.segments
	const last = group.segments[group.segments.length - 1]!
	return {
		id: primary.id,
		start: primary.start,
		end: last.end,
		text: group.segments.map((s) => s.text).join(''),
		speakerId: primary.speakerId,
		words: group.segments.flatMap((s) => s.words ?? []),
	}
}
