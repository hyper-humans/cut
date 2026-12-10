import { describe, expect, test } from 'bun:test'

import { isUuid, UUID_RE, uuidNotFound } from '@api/shared/uuid-shape'

// Shape validator dùng chung (spec: Storage layout): id của row đồng thời là tên
// file/dir trên disk — shape lạ (path traversal, SQL literal hỏng) chắc chắn
// không có row → chặn sớm trước khi đụng DB/disk. Contract: UUID_RE hex
// 8-4-4-4-12 case-insensitive; uuidNotFound trả Response trần 404 (cho handler
// tự dựng Response ngoài context.status của Elysia).
describe('isUuid', () => {
	test('uuid hợp lệ (hex 8-4-4-4-12) → true', () => {
		expect(isUuid('123e4567-e89b-12d3-a456-426614174000')).toBe(true)
		expect(isUuid('00000000-0000-0000-0000-000000000000')).toBe(true)
	})

	test('case-insensitive: hex hoa vẫn khớp (regex /i)', () => {
		expect(isUuid('123E4567-E89B-12D3-A456-426614174000')).toBe(true)
		expect(UUID_RE.test('ABCDEF01-2345-6789-ABCD-EF0123456789')).toBe(true)
	})

	test('sai shape → false: thiếu dash, sai độ dài, non-hex, rỗng', () => {
		expect(isUuid('123e4567e89b12d3a456426614174000')).toBe(false) // không dash
		expect(isUuid('123e4567-e89b-12d3-a456-42661417400')).toBe(false) // thiếu 1 ký tự
		expect(isUuid('123e4567-e89b-12d3-a456-4266141740000')).toBe(false) // thừa 1 ký tự
		expect(isUuid('123e4567-e89b-12d3-a456-42661417400g')).toBe(false) // non-hex
		expect(isUuid('')).toBe(false)
		expect(isUuid('../../etc/passwd')).toBe(false) // shape path traversal
	})

	test('whitespace bao quanh → false (không trim)', () => {
		expect(isUuid(' 123e4567-e89b-12d3-a456-426614174000')).toBe(false)
		expect(isUuid('123e4567-e89b-12d3-a456-426614174000 ')).toBe(false)
	})
})

describe('uuidNotFound', () => {
	test('trả Response trần status 404 (không body — stream Bun.file cần Response trần)', () => {
		const res = uuidNotFound()
		expect(res).toBeInstanceOf(Response)
		expect(res.status).toBe(404)
	})
})
