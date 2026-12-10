// List view (spec): mỗi hàng — thumbnail nhỏ (hoặc icon generic) có chip
// duration overlay góc phải-dưới, tên, folder badge, size MB/GB, ngày upload,
// nút play (chỉ video), nút xoá (confirm do page xử lý).
//
// Trình bày (mẫu tham chiếu "hypercreator": nền trắng + viền khối rõ + chữ đen
// đậm): toàn bảng nằm trong 1 card trắng rounded-xl viền slate-200; header
// row khai báo cột (ẩn trên màn hẹp) để folder/size thẳng hàng dọc giữa các
// hàng — hàng dùng đúng bộ width cố định của header. Text tương phản cao:
// tên font-semibold slate-900, meta slate-500 (mime font-mono như code
// label của mẫu), size font-medium slate-700. Nút hành động chỉ hiện khi
// hover/focus-within hàng (vẫn focus được bằng keyboard — opacity là trạng
// thái hiển thị, không chặn tab). Duration không có cột riêng — nằm trên chip
// thumbnail.
import type { FileItem } from './api-client'
import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import { FileThumbnail } from './file-thumbnail'
import { folderDisplayName, formatDate, formatSize, isVideo } from '../shared/format'

// Bộ width cột dùng CHUNG cho header + hàng — sửa một chỗ, hai nơi luôn khớp
const COL_FOLDER = 'w-28 flex-shrink-0'
const COL_SIZE = 'w-20 flex-shrink-0'
const COL_ACTIONS = 'w-[72px] flex-shrink-0'

export function FileList(props: {
	files: FileItem[]
	folderNames: Map<string, string>
	onPlay: (file: FileItem) => void
	onDelete: (file: FileItem) => void
}) {
	return (
		<div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
			{/* Header row — ẩn trên màn hẹp (cột phụ cũng ẩn theo cùng breakpoint) */}
			<div
				aria-hidden="true"
				className="hidden items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500 sm:flex"
			>
				<span className="w-20 flex-shrink-0" />
				<span className="min-w-0 flex-1">Tên</span>
				<span className={COL_FOLDER}>Folder</span>
				<span className={`${COL_SIZE} text-right`}>Kích thước</span>
				<span className={COL_ACTIONS} />
			</div>
			<ul className="divide-y divide-slate-200/70">
				{props.files.map((file) => {
					const video = isVideo(file.mime)
					const folderName = folderDisplayName(file.folderId, props.folderNames)
					return (
						<li
							key={file.id}
							className="group flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-slate-50"
						>
							<FileThumbnail
								key={file.id}
								fileId={file.id}
								mime={file.mime}
								originalName={file.originalName}
								durationSeconds={file.durationSeconds}
								className="h-11 w-20 flex-shrink-0 rounded-lg ring-1 ring-slate-950/10"
							/>
							<div className="min-w-0 flex-1">
								<div className="truncate text-sm font-semibold text-slate-900" title={file.originalName}>
									{file.originalName}
								</div>
								<div className="mt-0.5 truncate text-xs text-slate-500">
									{formatDate(file.createdAt)} · <span className="font-mono text-[11px]">{file.mime}</span>
								</div>
							</div>
							<span className={`hidden min-w-0 sm:block ${COL_FOLDER}`}>
								{/* Badge có viền (không còn nền xám trơn); chưa phân loại =
									viền nét đứt — phân biệt khải hướng mà không cần màu mới */}
								<span
									className={[
										'inline-block max-w-full truncate rounded-md border px-2 py-0.5 text-xs font-medium',
										file.folderId
											? 'border-slate-200 bg-slate-50 text-slate-700'
											: 'border-dashed border-slate-300 text-slate-500'
									].join(' ')}
								>
									{folderName}
								</span>
							</span>
							<span className={`text-right text-sm font-medium tabular-nums text-slate-700 ${COL_SIZE}`}>
								{formatSize(file.size)}
							</span>
							<div
								className={`flex items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 ${COL_ACTIONS}`}
							>
								{video && (
									<Button
										variant="ghost"
										size="icon"
										aria-label={`Xem ${file.originalName}`}
										className="text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
										onClick={() => props.onPlay(file)}
									>
										<Icon icon="solar:play-linear" size={16} />
									</Button>
								)}
								<Button
									variant="ghost"
									size="icon"
									aria-label={`Xoá ${file.originalName}`}
									className="text-slate-600 hover:bg-red-50 hover:text-red-600"
									onClick={() => props.onDelete(file)}
								>
									<Icon icon="solar:trash-bin-trash-linear" size={16} />
								</Button>
							</div>
						</li>
					)
				})}
			</ul>
		</div>
	)
}
