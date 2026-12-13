// Pure view builder cho GET /translation (review panel của step translate):
// join transcript + translation per segmentId — transcript cho timing + nguyên
// văn, translation cho literal. Flags mềm tính ở đây (GLOSSARY Quality gate —
// flag không halt): FOREIGN_CHARS = cảnh báo sớm zh-leak ở lớp literal, dùng
// chung pattern với dub_plan (dub_plan vẫn flag riêng trên textFinal ở cuối
// pipeline — hai chỗ không thay thế nhau). Pure compute — không fs/db/Elysia.
import { FOREIGN_CHARS_PATTERN } from './foreign-chars'
import type { TranslationSegment, TranscriptSegment } from '../types'

// Flags view — enum chốt cứng (UPPER_CASE): EMPTY = literal rỗng (trim),
// FOREIGN_CHARS = literal còn ký tự script nguồn. Hai flag không bao giờ cùng
// xuất hiện (chuỗi trim rỗng không chứa ký tự nào).
export type TranslationViewFlag = 'EMPTY' | 'FOREIGN_CHARS'

export interface TranslationViewSegment {
	segmentId: string // tham chiếu TranscriptSegment.id
	start: number // seconds — timing từ transcript
	end: number
	source: string // nguyên văn nguồn (transcript.text)
	literal: string // bản dịch trung thực (translation.literal)
	flags: TranslationViewFlag[]
}

// Iterate theo THỨ TỰ transcript (nguồn order + timing). Entry translation
// thiếu (anomaly giữa 2 artifact) → literal '' + flag EMPTY — lộ rõ trên panel
// thay vì giấu mất hàng.
export function buildTranslationView(
	transcriptSegments: TranscriptSegment[],
	translationSegments: TranslationSegment[]
): TranslationViewSegment[] {
	const literalById = new Map(translationSegments.map((s) => [s.segmentId, s.literal]))
	return transcriptSegments.map((seg) => {
		const literal = literalById.get(seg.id) ?? ''
		const flags: TranslationViewFlag[] = []
		if (literal.trim().length === 0) flags.push('EMPTY')
		if (FOREIGN_CHARS_PATTERN.test(literal.normalize('NFC'))) flags.push('FOREIGN_CHARS')
		return { segmentId: seg.id, start: seg.start, end: seg.end, source: seg.text, literal, flags }
	})
}
