// Pure Range parser theo RFC 9110 — KHÔNG import Elysia/DB gì cả (ticket 07,
// quyết định Q1: tự viết handler, không dựa auto-range của Bun/Elysia).
// Trả về đoạn byte thỏa mãn, 'invalid' (header sai → endpoint bỏ qua, trả 200 full)
// hoặc 'unsatiable' (đoạn nằm ngoài file → endpoint trả 416).
export type ParsedRange = { start: number; end: number }

export function parseRange(
	header: string | null,
	size: number
): ParsedRange | 'invalid' | 'unsatiable' {
	if (header === null) return 'invalid'

	const eq = header.indexOf('=')
	if (eq < 0) return 'invalid'
	// range-unit là token → so sánh case-insensitive (RFC 9110 §1.2: "Bytes" = "bytes")
	if (header.slice(0, eq).toLowerCase() !== 'bytes') return 'invalid'
	const spec = header.slice(eq + 1)
	if (spec.includes(',')) return 'invalid' // nhiều range → invalid (RFC: ignore)

	// File rỗng: mọi range parse-ok đều không có byte nào để trả → unsatiable
	// (suffix-range "cả file" trên file rỗng cũng không tạo được đoạn hợp lệ).
	// Check SAU syntax → cú pháp lỗi trên file rỗng vẫn là 'invalid'.
	if (size <= 0) return 'unsatiable'

	const mSuffix = /^-(\d+)$/.exec(spec) // bytes=-suffix
	if (mSuffix) {
		const suffix = Number(mSuffix[1])
		if (suffix === 0) return 'unsatiable' // suffix-length 0 không thỏa mãn
		// representation ngắn hơn suffix-length → dùng cả file (RFC 9110 §14.1.1)
		return { start: Math.max(0, size - suffix), end: size - 1 }
	}

	const mOpen = /^(\d+)-$/.exec(spec) // bytes=start-
	if (mOpen) {
		const start = Number(mOpen[1])
		if (start >= size) return 'unsatiable'
		return { start, end: size - 1 }
	}

	const m = /^(\d+)-(\d+)$/.exec(spec)
	if (!m) return 'invalid'
	const start = Number(m[1])
	const end = Number(m[2])
	if (start > end) return 'invalid'
	if (start >= size) return 'unsatiable'
	return { start, end: Math.min(end, size - 1) }
}
