// Grid view — gallery card theo mẫu "hypercreator": card trắng rounded-2xl
// viền slate-200, thumbnail 16:10 object-cover; hover cả card: nâng shadow +
// dịch nhẹ -translate-y-0.5 + viền indigo + ảnh zoom 105% (transform thuần —
// không dịch chuyển layout). Overlay hover: play tròn trắng nổi GIỮA (chỉ
// video) + nút xoá góc phải-trên. Footer 2 dòng thẳng hàng giữa các card:
// meta mono nhạt dòng trên (size · ngày), tên đậm đen dòng dưới (hover →
// indigo, ngôn ngữ accent của app). Card không bấm được — hành động qua nút
// overlay; non-video chỉ hiển thị, không play.
import type { FileItem } from './api-client'
import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import { FileThumbnail } from './file-thumbnail'
import { formatDateShort, formatSize, isVideo } from '../shared/format'

export function FileGrid(props: {
	files: FileItem[]
	onPlay: (file: FileItem) => void
	onDelete: (file: FileItem) => void
}) {
	// Cột cố định 3/4 — đồng bộ gallery project-grid (max-w page giữ lưới)
	return (
		<ul className="grid grid-cols-3 gap-4 xl:grid-cols-4">
			{props.files.map((file) => (
				<FileCard key={file.id} file={file} onPlay={props.onPlay} onDelete={props.onDelete} />
			))}
		</ul>
	)
}

function FileCard(props: { file: FileItem; onPlay: (file: FileItem) => void; onDelete: (file: FileItem) => void }) {
	const file = props.file
	const video = isVideo(file.mime)
	return (
		<li className="group flex flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm transition duration-200 hover:-translate-y-0.5 hover:border-indigo-400 hover:shadow-md">
			<div className="relative aspect-[16/10] w-full overflow-hidden bg-slate-100">
				<FileThumbnail
					key={file.id}
					fileId={file.id}
					mime={file.mime}
					originalName={file.originalName}
					durationSeconds={file.durationSeconds}
					className="h-full w-full transition-transform duration-300 group-hover:scale-105"
				/>
				{/* Play nổi giữa — chỉ video */}
				{video && (
					<div className="absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100">
						<button
							type="button"
							aria-label={`Xem ${file.originalName}`}
							onClick={() => props.onPlay(file)}
							className="flex h-12 w-12 cursor-pointer items-center justify-center rounded-full bg-white text-slate-900 shadow-lg ring-1 ring-slate-950/10 transition-all duration-150 hover:scale-105 hover:bg-indigo-600 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
						>
							<Icon icon="solar:play-bold" size={16} />
						</button>
					</div>
				)}
				{/* Xoá góc phải-trên — chỉ hiện khi hover/focus-within cho đỡ nhiễu */}
				<div className="absolute right-2 top-2 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100">
					{/* Conventions: compose UI primitive (variant "overlay" + size
						"circle" — style chung với nút xoá project-grid) */}
					<Button
						variant="overlay"
						size="circle"
						aria-label={`Xoá ${file.originalName}`}
						onClick={() => props.onDelete(file)}
					>
						<Icon icon="solar:trash-bin-trash-linear" size={14} />
					</Button>
				</div>
			</div>
			{/* Footer 2 dòng — meta mono nhạt dòng trên (ngôn ngữ mẫu), tên đậm
				dòng dưới; giúp mọi card cao bằng nhau dù tên dài/ngắn */}
			<div className="flex flex-1 flex-col p-3">
				<p className="font-mono text-[11px] tabular-nums text-slate-400">
					{formatSize(file.size)} · {formatDateShort(file.createdAt)}
				</p>
				<p
					className="mt-1 line-clamp-2 text-[13px] leading-snug font-semibold text-slate-900 transition-colors group-hover:text-indigo-700"
					title={file.originalName}
				>
					{file.originalName}
				</p>
			</div>
		</li>
	)
}
