// ProjectRail trái của detail page 3 cột (ticket pipeline-ui 04 — layout
// reference "hypercreator" qua prototype variant A): danh sách project gọn
// (thumbnail + tên + badge pipeline), click switch project. Badge/dot của
// project ĐANG MỞ derive live từ snapshot SSE (currentPipeline page truyền
// xuống) — không kẹt giá trị REST tĩnh của list lúc mount. Không header riêng
// — về trang list đã có wordmark "hypercut" ở AppHeader; đáy là nút tạo project
// mới — modal tạo sống ở page (pattern overlay ở page), rail chỉ bắn event lên.
// Không collapse v1 (prototype có — không nằm trong ticket).
import { Link } from '@tanstack/react-router'

import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import type { ProjectItem } from './api-client'
import { PipelineBadge, ProjectStatusBadge, derivePipelineBadgeState } from './pipeline-badge'
import { ProjectThumbnail } from './project-thumbnail'

// Chấm trạng thái góc thumbnail trong rail — cùng palette với badge + DAG
// (running xanh dương, awaiting tím, failed đỏ, done xanh lá, stopped amber,
// idle/pending xám) nhưng gọn hơn cho ô 40px
const DOT_CLASS: Record<string, string> = {
	running: 'bg-blue-500',
	failed: 'bg-red-500',
	awaiting: 'bg-purple-500',
	done: 'bg-emerald-500',
	stopped: 'bg-amber-500',
	partial: 'bg-amber-500',
	idle: 'bg-slate-300'
}

export function ProjectRail(props: {
	projects: ProjectItem[]
	currentId: string
	// Summary live của project đang mở (summarizeSnapshot từ snapshot SSE) —
	// null khi snapshot chưa load; đè field `pipeline` tĩnh trong list để card
	// rail đổi trạng thái cùng lúc với phần detail
	currentPipeline: ProjectItem['pipeline'] | null
	onCreate: () => void
}) {
	const pipelineOf = (project: ProjectItem) =>
		project.id === props.currentId && props.currentPipeline ? props.currentPipeline : project.pipeline
	return (
		<aside className="flex h-full w-[248px] shrink-0 flex-col border-r border-slate-200 bg-white">
			<div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-2">
				<ul className="space-y-1">
					{props.projects.map((project) => {
						const active = project.id === props.currentId
						return (
							<li key={project.id}>
								<Link
									to="/projects/$projectId"
									params={{ projectId: project.id }}
									className={`flex w-full items-center gap-2.5 rounded-xl border p-2 text-left transition ${
										active ? 'border-indigo-400 bg-indigo-50/60' : 'border-transparent hover:bg-slate-50'
									}`}
								>
									<div className="relative h-10 w-14 shrink-0 overflow-hidden rounded-md bg-slate-100">
										<ProjectThumbnail projectId={project.id} className="h-full w-full" />
										<span
											className={`absolute right-0.5 bottom-0.5 h-2 w-2 rounded-full ring-1 ring-white ${
												DOT_CLASS[derivePipelineBadgeState(pipelineOf(project))] ?? DOT_CLASS.idle
											}`}
										/>
									</div>
									<div className="min-w-0 flex-1">
										<div className={`truncate text-xs font-semibold ${active ? 'text-indigo-900' : 'text-slate-800'}`}>
											{project.name}
										</div>
										<div className="mt-1">
											{project.status === 'uploading' ? (
												<ProjectStatusBadge status={project.status} />
											) : (
												<PipelineBadge pipeline={pipelineOf(project)} />
											)}
										</div>
									</div>
								</Link>
							</li>
						)
					})}
				</ul>
			</div>
			<div className="shrink-0 border-t border-slate-100 p-2">
				<Button variant="primary" size="md" className="w-full" onClick={props.onCreate}>
					<Icon icon="solar:add-linear" size={14} />
					Dự án mới
				</Button>
			</div>
		</aside>
	)
}
