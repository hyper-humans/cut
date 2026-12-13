// Panel/modal tạo dự án (spec: Create panel/modal) — compose ui/modal mới
// (anatomy mẫu "hypercreator": header title + ×, body scroll, footer ghim đáy
// căn phải). Ô tên lên đầu (placeholder = tên video bỏ extension; trống →
// server derive), file input video (required, single), ảnh thumbnail optional
// (preview 16:9 — chọn video là extract NGAY khung ~1s làm preview mặc định,
// chọn ảnh → đè lên), nút Tạo. Flow tạo theo spec từng bước: XHR POST
// (progress % + MB) → 201 + id → sinh thumbnail client-side (user ảnh →
// canvas; không → TÁI DỤNG bytes khung đã extract ở preview, không extract
// lần 2) → POST thumbnail (Eden) → đóng panel + refresh list. Thumbnail fail
// bất kỳ → pipeline trả null → skip POST — KHÔNG bao giờ làm fail việc tạo
// project.
import { useEffect, useRef, useState } from 'react'

import { Icon } from '../components/icon'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Modal } from '../components/ui/modal'
import { createProjectUpload, uploadThumbnail, type UploadProgress } from './api-client'
import { formatSize, stripExtension } from '../shared/format'
import { generateThumbnail } from './thumbnail-pipeline'

type Phase = 'idle' | 'uploading' | 'thumbnail'

export function CreateProjectModal(props: { onClose: () => void; onCreated: () => void }) {
	const [videoFile, setVideoFile] = useState<File | null>(null)
	const [imageFile, setImageFile] = useState<File | null>(null)
	const [name, setName] = useState('')
	const [phase, setPhase] = useState<Phase>('idle')
	const [progress, setProgress] = useState<UploadProgress>({ loaded: 0, total: 0 })
	const [error, setError] = useState<string | null>(null)
	// Review gate flags — chốt lúc tạo (mặc định bật: pipeline dừng chờ duyệt ở
	// Extract terms / Build subtitles). Tắt = pipeline tự duyệt và chạy tiếp;
	// terms/cue vẫn xem + sửa được sau trên step card (sửa → các step sau re-run)
	const [reviewTerms, setReviewTerms] = useState(true)
	const [reviewSubs, setReviewSubs] = useState(true)

	const busy = phase !== 'idle'

	// Preview ảnh user chọn — objectURL revoke khi đổi/bỏ ảnh hoặc unmount
	// (tránh leak)
	const [previewUrl, setPreviewUrl] = useState<string | null>(null)
	useEffect(() => {
		if (!imageFile) {
			setPreviewUrl(null)
			return
		}
		const url = URL.createObjectURL(imageFile)
		setPreviewUrl(url)
		return () => URL.revokeObjectURL(url)
	}, [imageFile])

	// Khung mặc định extract từ video ngay khi chọn video — CÙNG pipeline
	// (generateThumbnail(video, null)); giữ cả bytes để submit tái dùng (không
	// extract lần 2). Lưu video File kèm theo để không hiển thị nhầm preview
	// của video cũ trong 1 frame khi đổi video (state cập nhật sau render,
	// effect chạy sau). ObjectURL revoke khi đổi/bỏ video hoặc unmount.
	const [frame, setFrame] = useState<{ video: File; url: string; bytes: ArrayBuffer } | null>(null)
	const [extracting, setExtracting] = useState(false)
	// Promise extract đang chạy (gắn với File video để submit không chờ nhầm
	// promise của video cũ) — submit chờ nốt nếu user bấm Tạo sớm; null = đã
	// xong (kết quả nằm ở `frame`) hoặc đã fail
	const extractingRef = useRef<{ video: File; promise: Promise<ArrayBuffer | null> } | null>(null)
	useEffect(() => {
		setFrame(null)
		extractingRef.current = null
		if (!videoFile) {
			setExtracting(false)
			return
		}
		let cancelled = false
		let url: string | null = null
		const promise = generateThumbnail(videoFile, null).then((bytes) => {
			if (cancelled) return null
			setExtracting(false)
			if (!bytes) return null
			url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }))
			setFrame({ video: videoFile, url, bytes })
			return bytes
		})
		extractingRef.current = { video: videoFile, promise }
		setExtracting(true)
		return () => {
			cancelled = true
			if (url) URL.revokeObjectURL(url)
		}
	}, [videoFile])

	// Đổi video: bỏ lỗi cũ (nếu có). Tên giữ nguyên để user đặt trước cũng được,
	// placeholder tự cập nhật theo video mới.
	function handleVideoChange(file: File | null) {
		setVideoFile(file)
		setError(null)
	}

	async function handleSubmit() {
		if (!videoFile || busy) return
		setError(null)
		setProgress({ loaded: 0, total: videoFile.size })
		setPhase('uploading')

		// Bước 1 — XHR POST /api/projects, progress % + MB loaded/total
		const trimmed = name.trim()
		const result = await createProjectUpload(
			videoFile,
			trimmed || null,
			{ extractTerms: reviewTerms, buildSubtitles: reviewSubs },
			setProgress
		)
		if (!result.ok) {
			setError(result.message)
			setPhase('idle') // giữ panel mở để sửa file/tên và thử lại
			return
		}

		// Bước 2 — sinh thumbnail client-side (spec pipeline): user ảnh → canvas
		// từ ảnh; không → tái dùng bytes khung đã extract ở preview (chờ nốt
		// promise nếu extract chưa xong). Fail/null → skip POST — việc tạo vẫn
		// thành công.
		setPhase('thumbnail')
		let bytes: ArrayBuffer | null
		if (imageFile) {
			bytes = await generateThumbnail(videoFile, imageFile)
		} else if (extractingRef.current && extractingRef.current.video === videoFile) {
			bytes = await extractingRef.current.promise
		} else {
			bytes = frame && frame.video === videoFile ? frame.bytes : null
		}
		if (bytes) await uploadThumbnail(result.id, bytes)

		// Bước 3 — xong: đóng panel, refresh list (project mới đầu list —
		// createdAt desc của GET /api/projects)
		props.onCreated()
		props.onClose()
	}

	// Đang upload/extract thì không cho đóng (ESC/backdrop nuốt — Modal gọi
	// onClose) để tránh đứt flow giữa chừng một cách vô ý
	function handleClose() {
		if (!busy) props.onClose()
	}

	const percent = progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : 0

	// Ảnh hiển thị trong preview: ảnh user (override) → khung mặc định (nếu đã
	// extract xong và còn khớp video hiện tại)
	const frameUrl = frame && frame.video === videoFile ? frame.url : null
	const shownUrl = previewUrl ?? frameUrl

	return (
		<Modal
			ariaLabel="Tạo dự án mới"
			title="Tạo dự án mới"
			onClose={handleClose}
			className="max-w-md"
			footer={
				<>
					{busy && <span className="text-xs text-slate-500">Đang tạo…</span>}
					<Button variant="secondary" size="md" onClick={handleClose} disabled={busy}>
						Huỷ
					</Button>
					<Button variant="primary" size="md" onClick={() => void handleSubmit()} disabled={!videoFile || busy}>
						{busy ? 'Đang tạo…' : 'Tạo'}
					</Button>
				</>
			}
		>
			{/* Ô tên lên đầu (feedback: field quan trọng nhất đứng trước) —
				placeholder = tên video bỏ extension; trống → server derive */}
			<div>
				<label htmlFor="project-name" className="mb-1 block text-sm font-medium text-slate-700">
					Tên dự án
				</label>
				<Input
					id="project-name"
					className="w-full"
					placeholder={videoFile ? stripExtension(videoFile.name) : 'Chọn video để lấy tên gợi ý'}
					value={name}
					disabled={busy}
					onChange={(event) => setName(event.target.value)}
				/>
			</div>

			{/* Video input — required. Field có label như "Tên dự án"; zone nét đứt
				bọc input sr-only: cả khối bấm được (mở file picker), focus ring theo
				kiểu Input primitive. Icon trần không khung (feedback cũ) */}
			<div className="mt-4">
				<span className="mb-1 block text-sm font-medium text-slate-700">Video</span>
				<label
					className={[
						'flex cursor-pointer items-center gap-3 rounded-lg border border-dashed bg-slate-50 px-3 py-3 transition-colors',
						'focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-100',
						videoFile ? 'border-indigo-400' : 'border-slate-300 hover:border-indigo-400 hover:bg-indigo-50/40',
						busy ? 'pointer-events-none opacity-60' : ''
					].join(' ')}
				>
					<input
						type="file"
						accept="video/*"
						className="sr-only"
						disabled={busy}
						onChange={(event) => handleVideoChange(event.target.files?.[0] ?? null)}
					/>
					<Icon icon="solar:video-frame-linear" size={20} className="shrink-0 text-slate-400" aria-hidden="true" />
					<span className="min-w-0 flex-1">
						<span className="block truncate text-sm font-medium text-slate-900">
							{videoFile ? videoFile.name : 'Chọn video…'}
						</span>
						<span className="mt-0.5 block text-xs text-slate-500">
							{videoFile ? formatSize(videoFile.size) : 'Video của dự án (bắt buộc)'}
						</span>
					</span>
				</label>
			</div>

			{/* Ảnh thumbnail — tuỳ chọn, chọn kiểu zone click GIỐNG Video (feedback:
				không để nút riêng). Box preview nhỏ trong zone: ảnh user đè lên khung
				hình extract từ video; đang extract → spinner; trống → icon nhạt */}
			<div className="mt-4">
				<span className="mb-1 block text-sm font-medium text-slate-700">Ảnh thumbnail</span>
				<label
					className={[
						'flex cursor-pointer items-center gap-3 rounded-lg border border-dashed bg-slate-50 px-3 py-2.5 transition-colors',
						'focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-100',
						imageFile ? 'border-indigo-400' : 'border-slate-300 hover:border-indigo-400 hover:bg-indigo-50/40',
						busy ? 'pointer-events-none opacity-60' : ''
					].join(' ')}
				>
					<input
						type="file"
						accept="image/*"
						className="sr-only"
						disabled={busy}
						onChange={(event) => setImageFile(event.target.files?.[0] ?? null)}
					/>
					<span className="relative flex h-14 w-24 shrink-0 items-center justify-center overflow-hidden rounded-md bg-slate-100 ring-1 ring-slate-200">
						{shownUrl ? (
							<img src={shownUrl} alt="Xem trước thumbnail" className="h-full w-full object-cover" />
						) : extracting ? (
							<span
								aria-hidden="true"
								className="h-4 w-4 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent"
							/>
						) : (
							<Icon icon="solar:gallery-linear" size={18} className="text-slate-300" aria-hidden="true" />
						)}
					</span>
					<span className="min-w-0 flex-1">
						<span className="block truncate text-sm font-medium text-slate-900">
							{imageFile ? imageFile.name : shownUrl ? 'Khung hình từ video' : 'Chọn ảnh…'}
						</span>
						<span className="mt-0.5 block text-xs text-slate-500">
							{imageFile
								? 'Ảnh của bạn — bấm để chọn ảnh khác'
								: 'Tuỳ chọn — bỏ trống sẽ tự dùng khung hình từ video'}
						</span>
					</span>
				</label>
				{imageFile && !busy && (
					<button
						type="button"
						onClick={() => setImageFile(null)}
						className="mt-1.5 cursor-pointer text-xs font-medium text-slate-500 transition-colors hover:text-red-600"
					>
						Bỏ ảnh — quay về khung hình từ video
					</button>
				)}
			</div>

			{/* Review gates — chốt lúc tạo, mặc định bật (dừng chờ duyệt). Tắt =
				pipeline tự duyệt gate tương ứng; sau vẫn xem/sửa được trên step card */}
			<div className="mt-4">
				<span className="mb-1 block text-sm font-medium text-slate-700">Duyệt trước khi chạy tiếp</span>
				<div className="space-y-1.5">
					<label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700">
						<input
							type="checkbox"
							className="h-4 w-4 shrink-0 accent-indigo-600"
							checked={reviewTerms}
							disabled={busy}
							onChange={(event) => setReviewTerms(event.target.checked)}
						/>
						Duyệt thuật ngữ sau Extract terms
					</label>
					<label className="flex cursor-pointer items-center gap-2 text-sm text-slate-700">
						<input
							type="checkbox"
							className="h-4 w-4 shrink-0 accent-indigo-600"
							checked={reviewSubs}
							disabled={busy}
							onChange={(event) => setReviewSubs(event.target.checked)}
						/>
						Duyệt phụ đề sau Build subtitles
					</label>
				</div>
			</div>

			{/* Progress upload: % + MB loaded/total (spec) — thanh indigo trên track xám */}
			{phase === 'uploading' && (
				<div className="mt-4" role="status">
					<div className="h-1.5 overflow-hidden rounded-full bg-slate-200">
						<div
							className="h-full rounded-full bg-indigo-500 transition-[width] duration-150"
							style={{ width: `${percent}%` }}
						/>
					</div>
					<p className="mt-1.5 text-xs font-medium tabular-nums text-slate-600">
						Đang tải lên {percent}% · {formatSize(progress.loaded)} / {formatSize(progress.total)}
					</p>
				</div>
			)}
			{phase === 'thumbnail' && (
				<p className="mt-4 flex items-center gap-2 text-xs font-medium text-slate-600" role="status">
					<span
						aria-hidden="true"
						className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent"
					/>
					Đang chuẩn bị thumbnail…
				</p>
			)}
			{error && (
				<p className="mt-3 text-sm break-words text-red-600" role="alert">
					{error}
				</p>
			)}
		</Modal>
	)
}
