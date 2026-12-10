// Validator shape uuid dùng chung cho mọi route files/* nhận :id — id của row
// đồng thời là tên file trên disk (spec: Storage layout), shape lạ (path
// traversal, SQL literal hỏng) chắc chắn không có row → chặn sớm trước khi đụng
// DB/disk, coi như row không tồn tại → 404. (Trước đây 3 bản regex copy rải
// trong content/delete/thumbnail của module files — review round 11 gộp một.)
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string): boolean {
	return UUID_RE.test(value)
}

// 404 dạng Response trần — cho handler tự dựng Response (files-content stream
// Bun.file qua new Response, không đi qua context.status).
export function uuidNotFound(): Response {
	return new Response(null, { status: 404 })
}
