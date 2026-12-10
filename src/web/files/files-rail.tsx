// Rail trái của trang /files (layout "Library rail" — ticket 14, bg trắng):
// filter folder dạng list dọc kèm count per-folder (đúng nhờ page chạy
// useFilesData clientSideFilter). Presentational: filter state sống ở page.
// Tính năng upload đã bị bỏ khỏi frontend (API /api/files vẫn giữ nguyên) —
// rail giờ chỉ còn nav lọc folder.
//
// Ngôn ngữ UI (mẫu tham chiếu "hypercreator"): accent indigo cho trạng thái
// active (tint nền + ring indigo), count là badge nổi bật thay số trơn nhạt —
// tăng tương phản giữa item đang chọn và phần còn lại.
import { useMemo } from 'react'

import type { FileItem, FolderItem } from './api-client'
import { FILTER_ALL, FILTER_UNASSIGNED, type FolderFilterValue } from './use-files-data'

export function FilesRail(props: {
	folders: FolderItem[]
	// NGUYÊN danh sách file (chưa filter) — chỉ để đếm count per-folder
	files: FileItem[]
	filter: FolderFilterValue
	onFilterChange: (value: FolderFilterValue) => void
}) {
	// Count per-folder từ NGUYÊN danh sách (files không bị filter) — chỉ đúng
	// vì page chạy useFilesData({ clientSideFilter: true })
	const unassignedCount = useMemo(() => props.files.filter((file) => file.folderId === null).length, [props.files])
	const countByFolder = useMemo(() => {
		const map = new Map<string, number>()
		for (const file of props.files) {
			if (file.folderId) map.set(file.folderId, (map.get(file.folderId) ?? 0) + 1)
		}
		return map
	}, [props.files])

	return (
		<aside className="flex h-full w-60 flex-shrink-0 flex-col border-r border-slate-200 bg-white p-3">
			<nav aria-label="Lọc theo folder" className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
				<RailItem
					label="Tất cả"
					count={props.files.length}
					active={props.filter === FILTER_ALL}
					onClick={() => props.onFilterChange(FILTER_ALL)}
				/>
				<RailItem
					label="Chưa phân loại"
					count={unassignedCount}
					active={props.filter === FILTER_UNASSIGNED}
					onClick={() => props.onFilterChange(FILTER_UNASSIGNED)}
				/>
				{props.folders.map((folder) => (
					<RailItem
						key={folder.id}
						label={folder.name}
						count={countByFolder.get(folder.id) ?? 0}
						active={props.filter === folder.id}
						onClick={() => props.onFilterChange(folder.id)}
					/>
				))}
			</nav>
		</aside>
	)
}

// Mục filter trong rail — label trái + count badge phải. Active: tint indigo
// nhạt + ring indigo + chữ đen đậm (tương phản cao với item thường); badge
// count đổi sang indigo đậm chữ trắng để lượng file trong mục nhìn thấy ngay
// từ góc mắt.
function RailItem(props: { label: string; count: number; active: boolean; onClick: () => void }) {
	return (
		<button
			type="button"
			aria-pressed={props.active}
			onClick={props.onClick}
			className={[
				'flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm transition-colors',
				'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600',
				props.active
					? 'bg-indigo-50 font-semibold text-slate-900 ring-1 ring-inset ring-indigo-300'
					: 'font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900'
			].join(' ')}
		>
			<span className="min-w-0 truncate">{props.label}</span>
			<span
				className={[
					'flex h-5 min-w-6 flex-shrink-0 items-center justify-center rounded-md px-1.5 text-[11px] font-semibold tabular-nums',
					props.active ? 'bg-indigo-600 text-white' : 'bg-slate-200/80 text-slate-600'
				].join(' ')}
			>
				{props.count}
			</span>
		</button>
	)
}
