// Tests pure split-first ZH clauses (literal-fidelity 03): split pieces + marks
// contract, mapping 1:1 (ticket 02), join + spacing kiểu Việt, gate forbidden
// marks, normalize literal. Không đụng timeline — chỉ text thuần.
import { describe, expect, test } from 'bun:test'

import {
	findForbiddenMark,
	joinLiteralPieces,
	mapMarkRun,
	normalizePieceLiteral,
	splitZhClauses
} from '@api/pipeline/pure/zh-clause-split'

describe('splitZhClauses', () => {
	test('câu nhiều mệnh đề: pieces không dấu + marks giữ đúng thứ tự', () => {
		const split = splitZhClauses('星源古墟之内，我与乌鸦重逢，却遭到镇压，杀意归一。')
		expect(split).toEqual({
			pieces: ['星源古墟之内', '我与乌鸦重逢', '却遭到镇压', '杀意归一'],
			marks: ['，', '，', '，', '。']
		})
	})

	test('câu không dấu cuối (ASR cắt) → marks.length === pieces.length - 1', () => {
		const split = splitZhClauses('唯独第九战王在即将动')
		expect(split).toEqual({ pieces: ['唯独第九战王在即将动'], marks: [] })
	})

	test('câu chỉ có 1 dấu cuối: pieces 1, marks 1 (contract marks === pieces)', () => {
		expect(splitZhClauses('只见他。')).toEqual({ pieces: ['只见他'], marks: ['。'] })
	})

	test('run dấu liên tiếp gộp thành 1 boundary nhiều ký tự', () => {
		const split = splitZhClauses('什么诡异细节？！竟然是他……')
		expect(split).toEqual({
			pieces: ['什么诡异细节', '竟然是他'],
			marks: ['？！', '……']
		})
	})

	test('space thừa quanh dấu/piece được trim; piece không chứa space đầu cuối', () => {
		const split = splitZhClauses('荒族， 你们找死！ 我与乌鸦。')
		expect(split?.pieces).toEqual(['荒族', '你们找死', '我与乌鸦'])
	})

	test('text bắt đầu bằng dấu → null (degenerate — caller HALT, không dịch piece rỗng)', () => {
		expect(splitZhClauses('，小美去了江湖')).toBeNull()
		expect(splitZhClauses('。')).toBeNull()
	})

	test('text rỗng / chỉ whitespace → null', () => {
		expect(splitZhClauses('')).toBeNull()
		expect(splitZhClauses('   ')).toBeNull()
	})

	test('NFC normalize đầu vào', () => {
		// 'A' + combining ring (decomposed) → 'Å' composed sau NFC
		const split = splitZhClauses('小美\u0041\u030A去了江湖。')
		expect(split?.pieces[0]).toBe('小美Å去了江湖')
	})
})

describe('mapMarkRun', () => {
	test('mapping 1:1 đúng bảng (ticket 02)', () => {
		expect(mapMarkRun('，')).toBe(',')
		expect(mapMarkRun('、')).toBe(',')
		expect(mapMarkRun('。')).toBe('.')
		expect(mapMarkRun('？')).toBe('?')
		expect(mapMarkRun('！')).toBe('!')
		expect(mapMarkRun('；')).toBe(';')
		expect(mapMarkRun('：')).toBe(':')
		expect(mapMarkRun('…')).toBe('…')
	})

	test('run nhiều ký tự map lần lượt giữ thứ tự', () => {
		expect(mapMarkRun('？！')).toBe('?!')
		expect(mapMarkRun('……')).toBe('……')
	})

	test('mark lạ → throw (invariant nội bộ)', () => {
		expect(() => mapMarkRun('x')).toThrow('mark lạ')
	})
})

describe('joinLiteralPieces', () => {
	test('ghép + spacing kiểu Việt: 1 space sau mark, không space cuối chuỗi', () => {
		expect(
			joinLiteralPieces(['Trong Tinh Nguyên Cổ Khư', 'ta và Ô Nha trùng phùng', 'Sát Ý Quy Nhất'], ['，', '。'])
		).toBe('Trong Tinh Nguyên Cổ Khư, ta và Ô Nha trùng phùng. Sát Ý Quy Nhất')
	})

	test('dấu cuối câu không tạo space thừa (trimEnd)', () => {
		expect(joinLiteralPieces(['只见他'], ['。'])).toBe('只见他.')
		expect(joinLiteralPieces(['chết tiệt'], ['！'])).toBe('chết tiệt!')
	})

	test('run dấu nhiều ký tự ghép liền nhau', () => {
		expect(joinLiteralPieces(['quỷ dị gì', 'thật sao'], ['？！', '。'])).toBe('quỷ dị gì?! thật sao.')
	})

	test('không dấu cuối (marks.length === pieces.length - 1) → chuỗi hở', () => {
		expect(joinLiteralPieces(['lão', 'nhìn ta'], ['，'])).toBe('lão, nhìn ta')
	})

	test('lệch contract pieces/marks → throw (bug caller, không phải dữ liệu)', () => {
		expect(() => joinLiteralPieces(['a', 'b'], ['，', '。', '！'])).toThrow('lệch contract')
		expect(() => joinLiteralPieces([], [])).toThrow('rỗng')
	})
})

describe('normalizePieceLiteral + findForbiddenMark', () => {
	test('normalize: NFC + gộp whitespace + trim — không đụng dấu', () => {
		expect(normalizePieceLiteral('  Tiểu Mỹ  đến\ngiang hồ  ')).toBe('Tiểu Mỹ đến giang hồ')
	})

	test('forbidden: marks ZH lẫn VI/ASCII lẫn quote/dash đều bị phát hiện', () => {
		expect(findForbiddenMark('sát ý, quy nhất')).toBe(',')
		expect(findForbiddenMark('sát ý。')).toBe('。')
		expect(findForbiddenMark('sát ý — quy nhất')).toBe('—')
		expect(findForbiddenMark('tiếng "đùng"')).toBe('"')
		expect(findForbiddenMark('khoảnh khắc (chớp mắt)')).toBe('(')
		expect(findForbiddenMark('sát ý…')).toBe('…')
	})

	test('literal sạch dấu → null', () => {
		expect(findForbiddenMark('Sát Ý Quy Nhất')).toBeNull()
		expect(findForbiddenMark('')).toBeNull()
	})
})
