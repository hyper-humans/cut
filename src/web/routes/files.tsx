import { createFileRoute } from '@tanstack/react-router'

import { FilesPage } from '../files/files-page'

// Route /files — trang chính của module upload-files (ticket 09, layout
// "Library rail" fold từ prototype ticket 14; phần upload frontend đã bỏ,
// API /api/files giữ nguyên). Page + components + hooks của feature nằm trong
// thư mục `../files/` (ngoài routes/, đối xứng 1:1 với src/api/files/) —
// generator chỉ quét routesDirectory (tsr.config.json) nên chỉ file route
// thật sự được sinh vào route-tree.gen.ts (file generated, không sửa tay —
// chạy `bunx tsr generate`).
export const Route = createFileRoute('/files')({
	component: FilesPage
})
