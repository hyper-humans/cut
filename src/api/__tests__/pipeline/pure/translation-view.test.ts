// Tests pure view builder của GET /translation: join transcript + translation
// theo segmentId (thứ tự + timing + nguyên văn từ transcript; literal từ
// translation), flags mềm — EMPTY (literal trim rỗng, gồm entry thiếu) +
// FOREIGN_CHARS (zh-leak, cùng pattern với dub_plan). View không sửa nội dung —
// literal còn CJK vẫn nguyên văn, chỉ flag (quyết: parse shape-only, fix = re-run).
import { describe, expect, test } from 'bun:test'

import type { TranslationSegment, TranscriptSegment } from '@api/pipeline/types'
import { buildTranslationView } from '@api/pipeline/pure/translation-view'

const seg = (id: string, start: number, end: number, text: string): TranscriptSegment => ({
	id,
	start,
	end,
	text,
	speakerId: null,
	words: []
})
const tr = (segmentId: string, literal: string): TranslationSegment => ({ segmentId, literal })

describe('buildTranslationView', () => {
	test('join đúng theo segmentId: thứ tự + timing + source từ transcript, literal từ translation', () => {
		const view = buildTranslationView(
			[seg('seg-001', 0.28, 17.52, '星源古墟之内'), seg('seg-002', 55.14, 59.98, '乌鸦')],
			[tr('seg-002', 'Ô Nha'), tr('seg-001', 'Trong Tinh Nguyên Cổ Khư')]
		)
		expect(view).toEqual([
			{ segmentId: 'seg-001', start: 0.28, end: 17.52, source: '星源古墟之内', literal: 'Trong Tinh Nguyên Cổ Khư', flags: [] },
			{ segmentId: 'seg-002', start: 55.14, end: 59.98, source: '乌鸦', literal: 'Ô Nha', flags: [] }
		])
	})

	test('literal trim rỗng → flag EMPTY', () => {
		const view = buildTranslationView([seg('seg-001', 0, 2, '一')], [tr('seg-001', '   ')])
		expect(view[0].flags).toEqual(['EMPTY'])
	})

	test('entry translation thiếu (anomaly giữa 2 artifact) → literal "" + EMPTY — lộ hàng, không giấu', () => {
		const view = buildTranslationView([seg('seg-001', 0, 2, '一'), seg('seg-002', 2, 4, '二')], [tr('seg-001', 'Một')])
		expect(view[1]).toMatchObject({ segmentId: 'seg-002', source: '二', literal: '', flags: ['EMPTY'] })
	})

	test('literal còn ký tự script nguồn (zh-leak) → flag FOREIGN_CHARS — pattern chung dub_plan', () => {
		// case thật project 12f9933f: câu nguồn bị cắt cụt, model bỏ nguyên "始终"
		const view = buildTranslationView(
			[seg('seg-009', 55.14, 59.98, '生物战甲表面布满了密密麻麻的裂纹')],
			[tr('seg-009', 'nhưng lại始终.')]
		)
		expect(view[0].flags).toEqual(['FOREIGN_CHARS'])
		expect(view[0].literal).toBe('nhưng lại始终.') // không đụng nội dung — chỉ flag
	})

	test('kana/hangul/CJK punctuation đều dính pattern; tiếng Việt Latin mở rộng sạch', () => {
		const view = buildTranslationView(
			[
				seg('seg-001', 0, 1, 'a'),
				seg('seg-002', 1, 2, 'b'),
				seg('seg-003', 2, 3, 'c'),
				seg('seg-004', 3, 4, 'd'),
				seg('seg-005', 4, 5, 'e')
			],
			[tr('seg-001', 'テスト'), tr('seg-002', '한국어'), tr('seg-003', '，。'), tr('seg-004', 'Xin chào, hẹn gặp lại!'), tr('seg-005', 'đường lắp đặt')]
		)
		expect(view[0].flags).toEqual(['FOREIGN_CHARS'])
		expect(view[1].flags).toEqual(['FOREIGN_CHARS'])
		expect(view[2].flags).toEqual(['FOREIGN_CHARS'])
		expect(view[3].flags).toEqual([])
		expect(view[4].flags).toEqual([])
	})

	test('transcript rỗng → view rỗng (không join gì)', () => {
		expect(buildTranslationView([], [tr('seg-001', 'x')])).toEqual([])
	})
})
