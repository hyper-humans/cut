import { createFileRoute } from '@tanstack/react-router'

import { ProjectsPage } from '../projects/projects-page'

// Route / — trang projects (ticket 05, thay demo home). Page + components +
// hooks của feature nằm trong thư mục `../projects/` (ngoài routes/, đối xứng
// 1:1 với src/api/projects/) — generator chỉ quét routesDirectory
// (tsr.config.json) nên chỉ file route thật sự được sinh vào route-tree.gen.ts
// (file generated, không sửa tay — chạy `bunx tsr generate`). Pattern `files/`.
export const Route = createFileRoute('/')({
	component: ProjectsPage
})
