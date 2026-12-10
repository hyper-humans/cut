// Tests serialize_vi_srt (ticket 06 — spec pipeline-step-spec §4.6 derivation):
// pure derivation của subtitles.json → vi.srt. Golden độc lập (kỳ vọng tính tay
// theo spec): index từ 1; HH:MM:SS,mmm (comma phần thập giây); text từ `lines`
// nối \n; block cách nhau bằng dòng trống; UTF-8 + CRLF.
import { describe, expect, test } from 'bun:test'

import { formatSrtTime, serializeViSrt } from '@api/pipeline/pure/serialize-srt'

describe('serializeViSrt', () => {
	test('golden: 2 cues — index từ 1, comma mmm, lines nối \n→CRLF, block cách dòng trống, kết thúc CRLF', () => {
		const srt = serializeViSrt([
			{ start: 0.12, end: 3.76, lines: ['Xin chào', 'thế giới'] },
			{ start: 3661.5, end: 3662.0, lines: ['Câu hai'] }
		])
		const expected =
			'1\r\n' +
			'00:00:00,120 --> 00:00:03,760\r\n' +
			'Xin chào\r\n' +
			'thế giới\r\n' +
			'\r\n' +
			'2\r\n' +
			'01:01:01,500 --> 01:01:02,000\r\n' +
			'Câu hai\r\n'
		expect(srt).toBe(expected)
	})

	test('không có cue nào → chuỗi rỗng (không trailing newline)', () => {
		expect(serializeViSrt([])).toBe('')
	})

	test('NFC: dòng đã composed giữ nguyên codepoint — không tách dấu combining', () => {
		// "ề" NFC = 1 codepoint U+1EC1; NFD = e + U+0300 + U+0302 (3 codepoints)
		const nfc = 'Tr\u1EC7 li\u1EC7t' // "Trệt liệt" composed
		const srt = serializeViSrt([{ start: 0, end: 1, lines: [nfc] }])
		expect(srt).toContain(nfc)
		// không có ký tự combining mark U+0300/U+0302 lơ lửng trong output
		expect(srt.includes('\u0300')).toBe(false)
		expect(srt.includes('\u0302')).toBe(false)
		// input dạng NFD → normalize NFC khi serialize
		const nfd = nfc.normalize('NFD')
		expect(nfd).not.toBe(nfc) // sanity: đúng là decomposed
		const srt2 = serializeViSrt([{ start: 0, end: 1, lines: [nfd] }])
		expect(srt2).toContain(nfc)
	})

	test('làm tròn ms: 1.23456s → ,235 (round, không floor)', () => {
		const srt = serializeViSrt([{ start: 1.23456, end: 2.0, lines: ['a'] }])
		expect(srt).toContain('00:00:01,235 --> 00:00:02,000')
	})

	test('seconds âm → clamp 0 (không format âm)', () => {
		expect(formatSrtTime(-0.5)).toBe('00:00:00,000')
	})

	test('CRLF thuần: không chứa \n độc lập (mọi \n đều đi cùng \r)', () => {
		const srt = serializeViSrt([
			{ start: 0, end: 1.5, lines: ['dòng một', 'dòng hai'] },
			{ start: 2, end: 3, lines: ['kế'] }
		])
		expect(srt.replace(/\r\n/g, '')).not.toContain('\n')
	})
})
