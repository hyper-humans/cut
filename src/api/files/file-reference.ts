// Service tham chiếu file (spec: DELETE /api/files/:id) — module tách bạch
// để DELETE không xoá tài liệu đang được dùng nơi khác.
//
// v1: chưa có service tham chiếu thật (Q10) → LUÔN trả false. Khi service
// tham chiếu ra đời chỉ thay logic bên trong, interface giữ nguyên.
export async function isFileReferenced(_fileId: string): Promise<boolean> {
	return false
}
