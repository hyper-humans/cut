import { useCallback } from 'react'
import { createFileRoute } from '@tanstack/react-router'

import { ProjectDetailPage } from '../projects/project-detail'
import { STAGES } from '../projects/pipeline-graph'

// Route /projects/$projectId — detail page 3 cột (pipeline-ui ticket 04).
// Tên file do TanStack Router generator quy ước (dot = nest, $ = param —
// exemption naming cùng nhóm __root.tsx). Page + components + hooks của
// feature nằm ở ../projects/ (placement §7 — generator chỉ quét
// routesDirectory). Params đọc trong wrapper rồi truyền xuống, page component
// giữ router-free như các page khác.
//
// Step đang chọn đưa lên query string ?step=<stageId> (refresh/share link mở
// đúng node); mirror tĩnh STAGES cùng nguồn với server STAGE_IDS
// (pipeline-graph.ts). LƯU Ý merge semantics của TanStack: validated output
// được spread ĐÈ LÊN raw search ({...raw, ...validated}) chứ không replace —
// id lạ phải đè key về undefined, trả {} thì param rác vẫn lọt qua useSearch.
// Update search bằng replace — click dạo quanh DAG không phình history (Back
// rời thẳng khỏi trang).
export const Route = createFileRoute('/projects/$projectId')({
	validateSearch: (search: Record<string, unknown>): { step?: string } => {
		if (typeof search.step === 'string' && STAGES.some((s) => s.id === search.step)) {
			return { step: search.step }
		}
		return { step: undefined }
	},
	component: ProjectDetailRoute
})

function ProjectDetailRoute() {
	const { projectId } = Route.useParams()
	const { step } = Route.useSearch()
	const navigate = Route.useNavigate()
	// null = bỏ param (về default selection); resetScroll false — selection đổi
	// không cuộn trang, DAG tự scrollIntoView tới node đang chọn
	const onSelectStep = useCallback(
		(stageId: string | null) => {
			void navigate({
				search: (prev) => ({ ...prev, step: stageId ?? undefined }),
				replace: true,
				resetScroll: false
			})
		},
		[navigate]
	)
	return <ProjectDetailPage projectId={projectId} initialStep={step} onSelectStep={onSelectStep} />
}
