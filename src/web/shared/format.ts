// Định dạng hiển thị dùng chung các trang (files + projects) — pure function,
// không đụng React/network. Trước đây formatSize/formatDateShort nhân bản ở
// -files/format.ts + -projects/format.ts với body identical — gom một nơi
// (review fix-all); route code import '../shared/format'.

// "chỉ video" mới có duration/play/thumbnail (spec) — nhận diện qua mime
export function isVideo(mime: string): boolean {
	return mime.startsWith('video/')
}

// Loại file dùng để chọn icon generic cho placeholder thumbnail. .srt nhận diện
// theo ĐUÔI FILE thay vì mime — browser thường upload .srt với Content-Type
// rỗng (→ application/octet-stream) hoặc x-subrip không chuẩn, không tin được.
export function fileKind(mime: string, originalName: string): 'video' | 'audio' | 'subtitle' | 'generic' {
	if (mime.startsWith('video/')) return 'video'
	if (mime.startsWith('audio/')) return 'audio'
	if (originalName.toLowerCase().endsWith('.srt')) return 'subtitle'
	return 'generic'
}

// Size theo spec: MB/GB — dưới 1 GB hiển thị MB, từ 1 GB lên hiển thị GB
export function formatSize(bytes: number): string {
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
	return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

// Duration `mm:ss` / `hh:mm:ss` (chỉ video — spec)
export function formatDuration(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds))
	const ss = String(total % 60).padStart(2, '0')
	const mm = String(Math.floor(total / 60) % 60).padStart(2, '0')
	const hh = Math.floor(total / 3600)
	return hh > 0 ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`
}

// Tên folder hiển thị (dùng chung list view + play modal — review round 11):
// folderId null = "chưa phân loại" (spec); folder đã gắn nhưng mất khỏi map
// (stale giữa 2 lần load) → '—'
export function folderDisplayName(folderId: string | null, folderNames: Map<string, string>): string {
	if (!folderId) return 'Chưa phân loại'
	return folderNames.get(folderId) ?? '—'
}

// Ngày upload — dạng ngắn gọn kèm giờ cho trang list. createdAt là Date (treaty
// tự parse ISO string lúc runtime — reviver trong @elysiajs/eden, type khớp
// runtime sau khi derive FileItem từ treaty response)
export function formatDate(value: Date): string {
	return value.toLocaleString('vi-VN', {
		day: '2-digit',
		month: '2-digit',
		year: 'numeric',
		hour: '2-digit',
		minute: '2-digit'
	})
}

// Ngày rút gọn (dd/mm/yyyy) cho meta line của card grid — không có giờ cho gọn
export function formatDateShort(value: Date): string {
	return value.toLocaleDateString('vi-VN', {
		day: '2-digit',
		month: '2-digit',
		year: 'numeric'
	})
}

// Tên video bỏ extension — placeholder của ô tên project (spec: trống → server
// derive, cùng semantics với deriveProjectName server-side). `dot > 0`: file ẩn
// kiểu `.gitignore` không có extension để bỏ.
export function stripExtension(fileName: string): string {
	const dot = fileName.lastIndexOf('.')
	return dot > 0 ? fileName.slice(0, dot) : fileName
}
