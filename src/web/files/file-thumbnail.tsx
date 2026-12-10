// Thumbnail (GLOSSARY: Thumbnail — ảnh tự sinh lúc upload, không thay bằng ảnh
// khác): GET /api/files/:id/thumbnail; 404 hoặc lỗi → icon generic. Non-video
// không hề gọi GET (spec: non-video không thumb). `<img src>` không phải "raw
// fetch string" của conventions — browser tự hiểu + cache theo Cache-Control
// header mà server trả (immutable theo id).
//
// Cấu trúc: 1 box duy nhất mang className của caller (đúng kích thước
// thumbnail), bên trong là <img> full-box HOẶC icon generic. Video có duration
// → chip nhỏ overlay góc phải-dưới (không có duration → không chip).
//
// LƯU Ý sizing icon (bug "icon lệch/tí hon" đã gặp 2 lần): KHÔNG truyền %
// thẳng vào `Icon` — component đó set % lên CẢ wrapper span lẫn svg bên trong,
// svg lại resolve % theo wrapper → % bị NHÂN ĐÔI (60% × 60% ≈ 36% box; đo
// thực tế: 42% × 42% = 7.8px trên thumbnail 44px). Căn items/justify-center
// ở wrapper chỉ giải quyết được hướng lệch, không giải quyết được cỡ icon.
// Cách đúng: span trung gian tự định kích thước (vuông theo 45% height của
// box), rồi Icon nhận 100% của span đó — svg không bao giờ nhận % lồng nhau.
import { useState } from 'react'

import { Icon } from '../components/icon'
import { fileKind, formatDuration } from '../shared/format'

// Icon generic theo loại file (bộ Solar): video, audio, phụ đề .srt, còn lại
// là file chung
const PLACEHOLDER_ICONS: Record<ReturnType<typeof fileKind>, string> = {
	video: 'solar:video-frame-linear',
	audio: 'solar:music-note-outline',
	subtitle: 'solar:subtitles-linear',
	generic: 'solar:file-linear'
}

// Dùng key={fileId} ở nơi gọi: 404 là trạng thái bất biến theo id (Cache-Control
// immutable) — đổi id phải remount để thử lại.
export function FileThumbnail(props: {
	fileId: string
	mime: string
	// tên gốc — chỉ để nhận diện .srt cho icon placeholder (mime không tin được)
	originalName: string
	// duration hiển thị trên chip overlay — undefined/null = không chip
	durationSeconds?: number | null
	className?: string
}) {
	const isVideo = props.mime.startsWith('video/')
	const placeholderIcon = PLACEHOLDER_ICONS[fileKind(props.mime, props.originalName)]
	const [failed, setFailed] = useState(false)

	return (
		<span
			className={`relative flex items-center justify-center overflow-hidden bg-gradient-to-br from-slate-100 to-slate-200 ${props.className ?? ''}`}
		>
			{!isVideo || failed ? (
				<span aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center">
					{/* Icon = 100% của span vuông 45% height — centered tuyệt đối cả 2
						trục (absolute inset-0 + flex), cỡ icon ổn định theo height box */}
					<span className="block aspect-square h-[45%] max-h-full max-w-full">
						<Icon icon={placeholderIcon} size="100%" className="text-slate-400" />
					</span>
				</span>
			) : (
				<img
					src={`/api/files/${props.fileId}/thumbnail`}
					alt=""
					loading="lazy"
					className="h-full w-full object-cover"
					onError={() => setFailed(true)}
				/>
			)}
			{isVideo && props.durationSeconds != null && (
				<span className="absolute bottom-1 right-1 rounded-md bg-slate-950/75 px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-white">
					{formatDuration(props.durationSeconds)}
				</span>
			)}
		</span>
	)
}
