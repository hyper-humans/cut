import { createFileRoute } from '@tanstack/react-router'

import { ProjectDetailPage } from '../projects/project-detail'

// Route /projects/$projectId — detail page 3 cột (pipeline-ui ticket 04).
// Tên file do TanStack Router generator quy ước (dot = nest, $ = param —
// exemption naming cùng nhóm __root.tsx). Page + components + hooks của
// feature nằm ở ../projects/ (placement §7 — generator chỉ quét
// routesDirectory). Params đọc trong wrapper rồi truyền xuống, page component
// giữ router-free như các page khác.
export const Route = createFileRoute('/projects/$projectId')({
	component: ProjectDetailRoute
})

function ProjectDetailRoute() {
	const { projectId } = Route.useParams()
	return <ProjectDetailPage projectId={projectId} />
}
