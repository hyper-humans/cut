// Modal play (spec Q11): overlay TRÊN CHÍNH trang — không có route play riêng.
// Shell (overlay/backdrop click/ESC) compose từ ui/modal — header title + ×
// sống ở Modal (anatomy mẫu "hypercreator"); video + metadata là nội dung
// riêng của play modal. Đóng modal = unmount <video> → browser tự pause;
// ESC / click backdrop / nút × đều đóng.
import type { FileItem } from './api-client'
import { Modal } from '../components/ui/modal'
import { folderDisplayName, formatDate, formatDuration, formatSize } from '../shared/format'

export function PlayModal(props: {
	file: FileItem
	folderNames: Map<string, string>
	onClose: () => void
}) {
	const file = props.file
	const folderName = folderDisplayName(file.folderId, props.folderNames)

	return (
		<Modal
			ariaLabel={`Xem ${file.originalName}`}
			title={file.originalName}
			onClose={props.onClose}
			className="max-w-3xl"
		>
			<video
				controls
				autoPlay
				src={`/api/files/${file.id}/content`}
				className="aspect-video w-full rounded-lg bg-black"
			/>
			{/* Metadata: label uppercase small-caps muted (như reference) + giá trị
				mono — hairline divider phía trên tách khỏi video */}
			<dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 border-t border-slate-200 pt-3">
				<dt className="text-[11px] font-medium uppercase tracking-widest text-slate-500">Size</dt>
				<dd className="font-mono text-xs tabular-nums text-slate-700">{formatSize(file.size)}</dd>
				<dt className="text-[11px] font-medium uppercase tracking-widest text-slate-500">Duration</dt>
				<dd className="font-mono text-xs tabular-nums text-slate-700">
					{file.durationSeconds != null ? formatDuration(file.durationSeconds) : '—'}
				</dd>
				<dt className="text-[11px] font-medium uppercase tracking-widest text-slate-500">Folder</dt>
				<dd className="font-mono text-xs text-slate-700">{folderName}</dd>
				<dt className="text-[11px] font-medium uppercase tracking-widest text-slate-500">MIME</dt>
				<dd className="font-mono text-xs text-slate-700">{file.mime}</dd>
				<dt className="text-[11px] font-medium uppercase tracking-widest text-slate-500">Ngày upload</dt>
				<dd className="font-mono text-xs tabular-nums text-slate-700">{formatDate(file.createdAt)}</dd>
			</dl>
		</Modal>
	)
}
