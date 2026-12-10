// Trang / — trang chính của feature projects (thay demo home, ticket 05).
// Ngôn ngữ UI theo mẫu "hypercreator" (gallery Visual Workspace): canvas
// slate-50 + khối trắng viền slate-200, header tiêu đề + subtitle microcopy,
// search bar + status filter chips kèm count monospace, gallery card
// (project-grid), empty state khối nét đứt kèm CTA, lỗi load là khối đỏ thay
// vì text trần.
// Modal tạo + confirm xoá là OVERLAY sống ở page, render cạnh vùng scroll
// (pattern files-page — anti-pattern là shared Layout). Confirm xoá 1 click
// trong modal — không window.confirm (spec); lỗi xoá hiện banner đỏ trong
// trang (không window.alert — ngắt flow, lệch ngôn ngữ UI).
import { useCallback, useMemo, useState } from 'react'

import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import { Modal } from '../components/ui/modal'
import { deleteProject, type ProjectItem } from './api-client'
import { CreateProjectModal } from './create-project-form'
import { ProjectGrid } from './project-grid'
import { useProjectsData } from './use-projects-data'

type StatusFilter = 'all' | ProjectItem['status']

const STATUS_FILTERS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
	{ value: 'all', label: 'Tất cả' },
	{ value: 'uploading', label: 'Đang tải lên' },
	{ value: 'ready', label: 'Sẵn sàng' }
]

function matchesProjectSearch(project: ProjectItem, rawQuery: string): boolean {
	const q = rawQuery.trim().toLowerCase()
	if (q === '') return true
	return project.name.toLowerCase().includes(q)
}

export function ProjectsPage() {
	const { projects, loading, error, reload } = useProjectsData()
	const [creating, setCreating] = useState(false)
	const [searchQuery, setSearchQuery] = useState('')
	const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
	// Confirm xoá (spec: 1 click, không gõ tên): click xoá mở confirm modal,
	// nút Xoá mới gọi DELETE thật. Lỗi xoá → banner trong trang.
	const [pendingDelete, setPendingDelete] = useState<ProjectItem | null>(null)
	const [deleteError, setDeleteError] = useState<string | null>(null)

	const statusCounts = useMemo(() => {
		const counts: Record<StatusFilter, number> = { all: projects.length, uploading: 0, ready: 0 }
		for (const project of projects) counts[project.status] += 1
		return counts
	}, [projects])

	const filteredProjects = useMemo(() => {
		return projects.filter((project) => {
			if (statusFilter !== 'all' && project.status !== statusFilter) return false
			return matchesProjectSearch(project, searchQuery)
		})
	}, [projects, statusFilter, searchQuery])

	const clearFilters = useCallback(() => {
		setSearchQuery('')
		setStatusFilter('all')
	}, [])

	const confirmDelete = useCallback(
		async (project: ProjectItem) => {
			setPendingDelete(null)
			const result = await deleteProject(project.id)
			if (result === 'error') {
				setDeleteError(`Không xoá được "${project.name}" — thử lại hoặc kiểm tra server.`)
				return
			}
			setDeleteError(null)
			reload()
		},
		[reload]
	)

	const openCreate = useCallback(() => setCreating(true), [])

	return (
		<>
			{/* Vùng nội dung scroll độc lập (root đã cho h-full trong main flex).
				Drop file vào đâu cũng KHÔNG được mở file thay trang — nuốt event ở
				mức page (pattern files-page; UI tạo project dùng file input, không
				nhận drop) */}
			<div
				className="thin-scroll h-full overflow-y-auto px-6 py-5"
				onDragOver={(event) => event.preventDefault()}
				onDrop={(event) => event.preventDefault()}
			>
				<div className="mx-auto max-w-[1380px]">
					<header className="mb-4 flex items-center justify-between gap-4">
						<div>
							<h1 className="text-lg font-semibold text-slate-900">Dự án</h1>
							<p className="text-xs text-slate-500">
								Mỗi dự án là một video input được xử lý trong project dir riêng.
							</p>
						</div>
						<Button variant="primary" size="md" onClick={openCreate}>
							Dự án mới
						</Button>
					</header>

					{deleteError && (
						<div
							role="alert"
							className="mb-4 flex items-start justify-between gap-3 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-700"
						>
							<span>{deleteError}</span>
							<button
								type="button"
								aria-label="Đóng thông báo lỗi"
								onClick={() => setDeleteError(null)}
								className="cursor-pointer rounded px-1.5 leading-none text-red-400 transition-colors hover:bg-red-100 hover:text-red-700"
							>
								×
							</button>
						</div>
					)}

					{error && (
						<div
							role="alert"
							className="mb-4 rounded-xl border border-red-300 bg-red-50 p-4 text-sm whitespace-pre-wrap text-red-700"
						>
							{error}
						</div>
					)}

					{loading && <p className="text-sm text-slate-500">Đang tải dự án…</p>}

					{!loading && !error && projects.length === 0 && (
						<div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center">
							<p className="text-sm font-medium text-slate-700">Chưa có dự án nào.</p>
							<p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
								Tạo dự án đầu tiên: chọn video input, đặt tên (placeholder tự điền từ
								tên file), tuỳ chọn ảnh thumbnail — rồi bấm "Tạo".
							</p>
							<Button variant="primary" size="md" className="mt-4" onClick={openCreate}>
								Dự án mới
							</Button>
						</div>
					)}

					{!loading && !error && projects.length > 0 && (
						<>
							<div className="mb-5 flex flex-wrap items-center justify-between gap-3">
								{/* Search theo tên dự án — icon dẫn, nút × xoá nhanh */}
								<div className="relative w-72">
								{/* Icon bọc trong span absolute — Icon tự set `relative` vào
									className nội tại nên KHÔNG nhận position qua className được
									(2 class position cạnh nhau, winner do thứ tự CSS quyết định) */}
								<span
									aria-hidden="true"
									className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-slate-400"
								>
									<Icon icon="solar:magnifer-linear" size={16} />
								</span>
									<input
										type="text"
										value={searchQuery}
										onChange={(event) => setSearchQuery(event.target.value)}
										placeholder="Tìm theo tên dự án…"
										aria-label="Tìm kiếm dự án"
										className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pr-7 pl-9 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 focus:outline-none"
									/>
									{searchQuery !== '' && (
										<button
											type="button"
											onClick={() => setSearchQuery('')}
											aria-label="Xóa từ khóa tìm kiếm"
											className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded px-1 text-xs text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
										>
											×
										</button>
									)}
								</div>

								{/* Status filter chips — count monospace, chip count = 0 bị
									ẩn (trừ "Tất cả"); active đảo đen tương phản cao */}
								<div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Lọc theo trạng thái">
									{STATUS_FILTERS.map((filter) => {
										const count = statusCounts[filter.value]
										if (filter.value !== 'all' && count === 0) return null
										const active = statusFilter === filter.value
										return (
											<button
												key={filter.value}
												type="button"
												onClick={() => setStatusFilter(filter.value)}
												aria-pressed={active}
												className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 ${
													active
														? 'border-slate-900 bg-slate-900 text-white'
														: 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50'
												}`}
											>
												<span>{filter.label}</span>
												<span className={`font-mono text-[10px] ${active ? 'text-slate-300' : 'text-slate-400'}`}>
													{count}
												</span>
											</button>
										)
									})}
								</div>
							</div>

							{filteredProjects.length === 0 ? (
								<div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center">
									<p className="text-sm text-slate-600">Không có dự án nào khớp bộ lọc hiện tại.</p>
									<Button variant="secondary" size="md" className="mt-3" onClick={clearFilters}>
										Xóa bộ lọc
									</Button>
								</div>
							) : (
								<ProjectGrid projects={filteredProjects} onDelete={setPendingDelete} />
							)}
						</>
					)}
				</div>
			</div>

			{/* Overlays — sibling của vùng scroll, không bị cuốn theo nội dung */}
			{creating && <CreateProjectModal onClose={() => setCreating(false)} onCreated={reload} />}
			{pendingDelete && (
				<Modal
					ariaLabel={`Xoá ${pendingDelete.name}`}
					title="Xoá dự án?"
					onClose={() => setPendingDelete(null)}
					footer={
						<>
							<Button variant="secondary" size="md" onClick={() => setPendingDelete(null)}>
								Huỷ
							</Button>
							<Button variant="danger" size="md" onClick={() => void confirmDelete(pendingDelete)}>
								Xoá
							</Button>
						</>
					}
				>
					<p className="text-sm break-words text-slate-600">
						"{pendingDelete.name}" sẽ bị xoá vĩnh viễn cùng video và thumbnail.
					</p>
				</Modal>
			)}
		</>
	)
}
