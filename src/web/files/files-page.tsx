// Trang /files — layout "Library rail" (ticket 14, fold variant B): rail trái
// bg trắng (filter folder), vùng nội dung phải nền trắng, tất cả nổi trên
// canvas slate-50 (mẫu "hypercreator" — khối trắng viền slate-200) với header
// segmented control list/grid + list/grid view. Rail h-full, vùng nội dung
// scroll độc lập (thin-scroll). Dữ liệu MỘT nguồn: useFilesData({
// clientSideFilter: true }) — lọc tức thì khi đổi folder, count per-folder ở
// rail luôn đúng.
// Tính năng upload đã bị bỏ khỏi frontend (API /api/files vẫn giữ nguyên) —
// drop file vào trang vẫn bị nuốt để browser không điều hướng mở file.
// Play modal + confirm xoá là OVERLAY dùng chung sống ở page (anti-pattern
// là shared Layout, không phải shared overlay). Lỗi xoá hiện banner đỏ trong
// trang (không window.alert — ngắt flow, lệch ngôn ngữ UI).
import { useCallback, useState } from 'react'

import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import { Modal } from '../components/ui/modal'
import { deleteFile, type FileItem } from './api-client'
import { FileGrid } from './file-grid'
import { FileList } from './file-list'
import { FilesRail } from './files-rail'
import { PlayModal } from './play-modal'
import { useFilesData } from './use-files-data'

const VIEW_STORAGE_KEY = 'files-view'
type ViewMode = 'list' | 'grid'

// localStorage có thể bị chặn (private mode) — lỗi thì dùng mặc định 'grid'
function readStoredView(): ViewMode {
	try {
		const stored = localStorage.getItem(VIEW_STORAGE_KEY)
		if (stored === 'list' || stored === 'grid') return stored
	} catch {
		// bỏ qua
	}
	return 'grid'
}

export function FilesPage() {
	const { files, folders, loading, error, filter, setFilter, reload, folderNames, visibleFiles } = useFilesData({
		clientSideFilter: true
	})
	const [view, setView] = useState<ViewMode>(readStoredView)
	const [playing, setPlaying] = useState<FileItem | null>(null)
	// Confirm xoá (spec: UI phải confirm, 1 click không gõ tên — modal, không
	// window.confirm): click xoá mở confirm modal, nút Xoá mới gọi thật
	const [pendingDelete, setPendingDelete] = useState<FileItem | null>(null)
	const [deleteError, setDeleteError] = useState<string | null>(null)

	const toggleView = useCallback((next: ViewMode) => {
		setView(next)
		try {
			localStorage.setItem(VIEW_STORAGE_KEY, next)
		} catch {
			// private mode — không persist, vẫn đổi view
		}
	}, [])

	const confirmDelete = useCallback(
		async (file: FileItem) => {
			setPendingDelete(null)
			const result = await deleteFile(file.id)
			if (result === 'conflict') {
				setDeleteError(`Không xoá được "${file.originalName}" — file đang được tham chiếu (409 Conflict).`)
				return
			}
			if (result === 'error') {
				setDeleteError(`Không xoá được "${file.originalName}" — thử lại hoặc kiểm tra server.`)
				return
			}
			setDeleteError(null)
			reload()
		},
		[reload]
	)

	// Segmented control kiểu macOS: pill trắng nổi trên track xám — label active
	// đậm đen, label thường xám vừa đủ đọc (tương phản cao hơn bản pill đen cũ)
	const pillClasses = (active: boolean) =>
		[
			'flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-all',
			'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600',
			active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
		].join(' ')

	return (
		<div
			className="flex h-full items-stretch"
			// Drop file vào đâu cũng KHÔNG được mở file thay trang — nuốt event ở
			// mức page (frontend không còn upload nhưng drop vẫn xảy ra thật)
			onDragOver={(event) => event.preventDefault()}
			onDrop={(event) => event.preventDefault()}
		>
			<FilesRail folders={folders} files={files} filter={filter} onFilterChange={setFilter} />

			<section className="relative min-w-0 flex-1 bg-white">
				<div className="thin-scroll h-full overflow-y-auto p-6">
					{/* Count đã có ở rail — header chỉ còn segmented control, căn phải */}
					<div className="flex items-center justify-end">
						<div
							role="group"
							aria-label="Kiểu hiển thị"
							className="flex items-center rounded-full bg-slate-200/80 p-1"
						>
							<button
								type="button"
								aria-label="Hiển thị dạng list"
								aria-pressed={view === 'list'}
								onClick={() => toggleView('list')}
								className={pillClasses(view === 'list')}
							>
								<Icon icon="solar:layout-list-linear" size={14} />
								List
							</button>
							<button
								type="button"
								aria-label="Hiển thị dạng grid"
								aria-pressed={view === 'grid'}
								onClick={() => toggleView('grid')}
								className={pillClasses(view === 'grid')}
							>
								<Icon icon="solar:grid-2x2-outline" size={14} />
								Grid
							</button>
						</div>
					</div>

					{deleteError && (
						<div
							role="alert"
							className="mt-4 flex items-start justify-between gap-3 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-700"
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
							className="mt-4 rounded-xl border border-red-300 bg-red-50 p-4 text-sm whitespace-pre-wrap text-red-700"
						>
							{error}
						</div>
					)}
					{loading && <p className="mt-4 text-sm text-slate-500">Đang tải file…</p>}
					{!loading && !error && visibleFiles.length === 0 && (
						<div className="mt-16 rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center">
							<p className="text-sm font-medium text-slate-700">Chưa có file nào</p>
							<p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
								{filter === 'all'
									? 'Thư viện đang trống.'
									: 'Mục này chưa chứa file — thử chọn mục khác ở rail bên trái.'}
							</p>
						</div>
					)}

					{!loading && !error && visibleFiles.length > 0 && view === 'list' && (
						<div className="mt-5">
							<FileList files={visibleFiles} folderNames={folderNames} onPlay={setPlaying} onDelete={setPendingDelete} />
						</div>
					)}
					{!loading && !error && visibleFiles.length > 0 && view === 'grid' && (
						<div className="mt-5">
							<FileGrid files={visibleFiles} onPlay={setPlaying} onDelete={setPendingDelete} />
						</div>
					)}
				</div>
			</section>

			{playing && <PlayModal file={playing} folderNames={folderNames} onClose={() => setPlaying(null)} />}

			{pendingDelete && (
				<Modal
					ariaLabel={`Xoá ${pendingDelete.originalName}`}
					title="Xoá file?"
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
						"{pendingDelete.originalName}" sẽ bị xoá vĩnh viễn cùng thumbnail.
					</p>
				</Modal>
			)}
		</div>
	)
}
