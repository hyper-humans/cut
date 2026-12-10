// Thumbnail của project (GLOSSARY: Thumbnail — ảnh client sinh lúc tạo):
// `<img src="/media/projects/<id>/thumbnail.jpg">` — bytes route /media KHÔNG
// qua Eden (browser tag lấy URL, exemption conventions). 404/lỗi → ẩn ảnh,
// fallback icon video bộ Solar (project luôn là video).
//
// Sizing icon (bug "icon tí hon" đã gặp 2 lần ở -files): KHÔNG truyền % lồng
// nhau vào Icon — span trung gian tự định kích thước, Icon nhận 100% của span
// đó; % bị nhân đôi khi set lên cả wrapper lẫn svg.
import { useState } from 'react'

import { Icon } from '../components/icon'

// Dùng key={projectId} ở nơi gọi: 404 là trạng thái bất biến theo id
// (Cache-Control immutable) — đổi id phải remount để thử lại.
export function ProjectThumbnail(props: { projectId: string; className?: string }) {
	const [failed, setFailed] = useState(false)

	return (
		<span
			className={`relative flex items-center justify-center overflow-hidden bg-gradient-to-br from-slate-100 to-slate-200 ${props.className ?? ''}`}
		>
			{failed ? (
				<span aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center">
					<span className="block aspect-square h-[45%] max-h-full max-w-full">
						<Icon icon="solar:video-frame-linear" size="100%" className="text-slate-400" />
					</span>
				</span>
			) : (
				<img
					src={`/media/projects/${props.projectId}/thumbnail.jpg`}
					alt=""
					loading="lazy"
					className="h-full w-full object-cover"
					onError={() => setFailed(true)}
				/>
			)}
		</span>
	)
}
