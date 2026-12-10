import { describe, expect, test } from 'bun:test'

import { parseRange } from '@api/shared/range'

// Seam đã duyệt (ticket 07): pure function — test rẻ mọi edge case của RFC 9110,
// không đụng Elysia hay DB. Contract: `{ start, end } | 'invalid' | 'unsatiable'`.
describe('parseRange', () => {
	test('dạng start-end: bytes=0-99 trên file 1000 byte', () => {
		expect(parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 })
	})

	test('dạng start- (mở): bytes=100- trên file 300 byte → tới cuối file', () => {
		expect(parseRange('bytes=100-', 300)).toEqual({ start: 100, end: 299 })
	})

	test('dạng -suffix: bytes=-50 trên file 300 byte → 50 byte cuối', () => {
		expect(parseRange('bytes=-50', 300)).toEqual({ start: 250, end: 299 })
	})

	test('suffix >= size → cả file (RFC 9110: representation ngắn hơn suffix-length → dùng cả file)', () => {
		expect(parseRange('bytes=-5000', 300)).toEqual({ start: 0, end: 299 })
	})

	test('bytes=-0 → unsatiable (suffix-length 0 không thỏa mãn)', () => {
		expect(parseRange('bytes=-0', 300)).toBe('unsatiable')
	})

	// ── Rejection rules: 'invalid' → endpoint bỏ header trả 200 full ──────────

	test('header null → invalid (không có Range = full request)', () => {
		expect(parseRange(null, 300)).toBe('invalid')
	})

	test('unit lạ (items=0-) → invalid', () => {
		expect(parseRange('items=0-', 300)).toBe('invalid')
	})

	test('nhiều range (comma) → invalid', () => {
		expect(parseRange('bytes=0-1,3-4', 300)).toBe('invalid')
	})

	test('start > end → invalid', () => {
		expect(parseRange('bytes=99-5', 300)).toBe('invalid')
	})

	test.each(['bytes=abc', 'bytes=-', 'bytes=', 'bytes=5', 'bytes= 0-99', 'bytes=0-99 ', '0-99'])(
		'cú pháp lỗi %j → invalid',
		(header) => {
			expect(parseRange(header, 300)).toBe('invalid')
		}
	)

	test('unit so sánh case-insensitive (RFC 9110: range-unit là token)', () => {
		expect(parseRange('Bytes=0-99', 1000)).toEqual({ start: 0, end: 99 })
	})

	// ── Unsatiable + clamp ────────────────────────────────────────────────────

	test('start >= size → unsatiable (bytes=300-, size 300)', () => {
		expect(parseRange('bytes=300-', 300)).toBe('unsatiable')
	})

	test('start >= size ở dạng start-end → unsatiable (bytes=300-350, size 300)', () => {
		expect(parseRange('bytes=300-350', 300)).toBe('unsatiable')
	})

	test('start hợp lệ nhưng end vượt size → clamp về size-1 (bytes=250-999)', () => {
		expect(parseRange('bytes=250-999', 300)).toEqual({ start: 250, end: 299 })
	})

	test('file rỗng (size 0) + range hợp lệ → unsatiable', () => {
		expect(parseRange('bytes=0-', 0)).toBe('unsatiable')
		expect(parseRange('bytes=-5', 0)).toBe('unsatiable')
	})

	test('file rỗng nhưng cú pháp lỗi vẫn invalid (check syntax trước check size)', () => {
		expect(parseRange('abc', 0)).toBe('invalid')
	})

	test('giá trị khổng lồ vượt Number safe → vẫn unsatiable, không NaN', () => {
		expect(parseRange('bytes=99999999999999999999-', 300)).toBe('unsatiable')
	})
})
