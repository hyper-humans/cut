// Gallery grid (mẫu "hypercreator" — Visual Workspace): card trắng
// rounded-2xl viền slate-200, thumbnail 16:10 đè badge góc trên-trái
// (uploading → ProjectStatusBadge amber; còn lại → PipelineBadge từ field
// `pipeline` của GET /api/projects — ticket pipeline-ui 03), nút xoá overlay
// góc phải-trên chỉ hiện khi hover/focus-within; hover cả card: nâng shadow +
// dịch nhẹ -translate-y-0.5 + viền indigo + ảnh zoom 105% (transform thuần —
// không dịch chuyển layout). Footer: ngày tạo mono + tên đậm line-clamp-2
// (hover → indigo, accent của app). Click card → route detail
// /projects/$projectId (ticket pipeline-ui 03); nút xoá stopPropagation.
// Confirm xoá do page owns (1 click trong modal — spec), grid chỉ bắn event lên.
import { useNavigate } from '@tanstack/react-router'

import type { ProjectItem } from './api-client'
import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import { PipelineBadge } from './pipeline-badge'
import { ProjectThumbnail } from './project-thumbnail'
import { formatDate, formatDateShort } from '../shared/format'

export function ProjectGrid(props: { projects: ProjectItem[]; onDelete: (project: ProjectItem) => void }) {
	// Cột cố định 3/4 (không auto-fill) — card to, thumbnail đọc được ở khoảng
	// cách gallery; max-w-[1380px] của page giữ lưới không giãn vô hạn
	return (
		<ul className="grid grid-cols-3 gap-4 xl:grid-cols-4">
			{props.projects.map((project) => (
				<ProjectCard key={project.id} project={project} onDelete={props.onDelete} />
			))}
		</ul>
	)
}

function ProjectCard(props: { project: ProjectItem; onDelete: (project: ProjectItem) => void }) {
	const project = props.project
	const navigate = useNavigate()
	const open = () => navigate({ to: '/projects/$projectId', params: { projectId: project.id } })
	return (
		<li
			role="link"
			tabIndex={0}
			aria-label={`Mở ${project.name}`}
			onClick={open}
			onKeyDown={(event) => {
				if (event.key === 'Enter') open()
			}}
			className="group flex cursor-pointer flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm transition duration-200 outline-none hover:-translate-y-0.5 hover:border-indigo-400 hover:shadow-md focus-visible:border-indigo-400"
		>
			{/* Thumbnail 16:10 — badge đè góc trên-trái (uploading amber / pipeline), xoá góc phải-trên */}
			<div className="relative aspect-[16/10] w-full overflow-hidden bg-slate-100">
				<ProjectThumbnail
					key={project.id}
					projectId={project.id}
					className="h-full w-full transition-transform duration-300 group-hover:scale-105"
				/>
				<div className="absolute top-2 left-2">
					{project.status === 'uploading' ? (
						<ProjectStatusBadge status={project.status} />
					) : (
						<PipelineBadge pipeline={project.pipeline} />
					)}
				</div>
				<div className="absolute right-2 top-2 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100">
					{/* Conventions: compose UI primitive, không restyle raw <button> —
						style overlay-circle trắng + hover đỏ sống ở Button (variant
						"overlay" + size "circle") để file-grid tái dùng được */}
					<Button
						variant="overlay"
						size="circle"
						aria-label={`Xoá ${project.name}`}
						onClick={(event) => {
							// Xoá không được.trigger navigate của card
							event.stopPropagation()
							props.onDelete(project)
						}}
					>
						<Icon icon="solar:trash-bin-trash-linear" size={14} />
					</Button>
				</div>
			</div>

			{/* Body: meta mono trên (ngôn ngữ mẫu: #id · meta), tên dưới đậm */}
			<div className="flex flex-1 flex-col p-3">
				<p className="font-mono text-[11px] text-slate-400" title={formatDate(project.createdAt)}>
					{formatDateShort(project.createdAt)}
				</p>
				<p
					className="mt-1 line-clamp-2 text-[13px] leading-snug font-semibold text-slate-900 transition-colors group-hover:text-indigo-700"
					title={project.name}
				>
					{project.name}
				</p>
			</div>
		</li>
	)
}

// Badge status đè lên thumbnail (mẫu "hypercreator": pill màu + viền +
// backdrop-blur): uploading → amber + spinner (row chưa dùng được — cần chú
// ý); ready → emerald + dot chấm tròn.
function ProjectStatusBadge(props: { status: ProjectItem['status'] }) {
	if (props.status === 'uploading') {
		return (
			<span className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50/95 px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-amber-800 backdrop-blur-[2px]">
				<span
					aria-hidden="true"
					className="h-2 w-2 shrink-0 animate-spin rounded-full border-2 border-amber-600 border-t-transparent"
				/>
				Đang tải lên
			</span>
		)
	}
	return (
		<span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-300 bg-emerald-50/95 px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-emerald-700 backdrop-blur-[2px]">
			<span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
			Sẵn sàng
		</span>
	)
}
