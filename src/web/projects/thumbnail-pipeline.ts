// Pipeline sinh thumbnail client-side lúc tạo project (spec: Web UI — server
// không processing). Browser-only: objectURL + canvas + <video>; không có cách
// verify tự động (pattern đã duyệt ở effort upload-files) — chính vì thế bám
// sát spec từng bước: scale width 640 → `toBlob('image/jpeg', 0.7)`, timeout
// 3s mỗi bước, FAIL BẤT KỲ → null (caller skip — không bao giờ làm fail việc
// tạo project).

const THUMBNAIL_WIDTH = 640
const JPEG_QUALITY = 0.7
const STEP_TIMEOUT_MS = 3000

// Bọc timeout cho 1 bước bất kỳ (spec: timeout 3s — codec lạ / file hỏng không
// được phép treo flow tạo project)
function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label} quá ${STEP_TIMEOUT_MS}ms`)), STEP_TIMEOUT_MS)
		promise.then(
			(value) => {
				clearTimeout(timer)
				resolve(value)
			},
			(error) => {
				clearTimeout(timer)
				reject(error)
			}
		)
	})
}

// Chờ 1 event duy nhất trên target, kèm listener 'error' để không treo khi
// media hỏng (bỏ listener sau khi xong — không leak)
function waitEvent(target: EventTarget, event: string, label: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			target.removeEventListener(event, onEvent)
			target.removeEventListener('error', onError)
		}
		const onEvent = () => {
			cleanup()
			resolve()
		}
		const onError = () => {
			cleanup()
			reject(new Error(label))
		}
		target.addEventListener(event, onEvent)
		target.addEventListener('error', onError)
	})
}

// Vẽ source vào canvas scale width 640 (spec). Kích thước 0 = source không có
// khung hình (file hỏng / audio-only) → throw để rơi vào skip.
function drawToCanvas(sourceWidth: number, sourceHeight: number, source: CanvasImageSource): HTMLCanvasElement {
	if (sourceWidth <= 0 || sourceHeight <= 0) throw new Error('không lấy được khung hình')
	const canvas = document.createElement('canvas')
	canvas.width = THUMBNAIL_WIDTH
	canvas.height = Math.max(1, Math.round((sourceHeight / sourceWidth) * THUMBNAIL_WIDTH))
	const context = canvas.getContext('2d')
	if (!context) throw new Error('canvas 2d không khả dụng')
	context.drawImage(source, 0, 0, canvas.width, canvas.height)
	return canvas
}

// Nhánh user có ảnh — decode qua <img> (objectURL; browser tự áp EXIF
// orientation cho <img>) rồi vẽ scale width 640. revoke sau khi vẽ xong (draw
// chạy sync trong try trước finally).
async function imageToCanvas(file: File): Promise<HTMLCanvasElement> {
	const url = URL.createObjectURL(file)
	try {
		const image = new Image()
		image.src = url
		await image.decode()
		return drawToCanvas(image.naturalWidth, image.naturalHeight, image)
	} finally {
		URL.revokeObjectURL(url)
	}
}

// Nhánh không có ảnh — extract khung hình từ video (spec: objectURL → <video>
// seek ~1s → canvas). duration < 1s thì seek giữa video; không biết duration
// thì seek 0.1s (không bao giờ seek quá cuối).
async function videoToCanvas(file: File): Promise<HTMLCanvasElement> {
	const url = URL.createObjectURL(file)
	const video = document.createElement('video')
	try {
		video.muted = true
		video.preload = 'auto'
		video.src = url
		await waitEvent(video, 'loadeddata', 'load video thất bại')
		const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
		video.currentTime = duration > 1 ? 1 : Math.max(duration / 2, 0.1)
		await waitEvent(video, 'seeked', 'seek video thất bại')
		return drawToCanvas(video.videoWidth, video.videoHeight, video)
	} finally {
		URL.revokeObjectURL(url)
	}
}

// Encode canvas → jpeg bytes (`toBlob('image/jpeg', 0.7)` — spec). toBlob trả
// null khi canvas không encode được → reject để rơi vào skip.
function canvasToJpeg(canvas: HTMLCanvasElement): Promise<ArrayBuffer> {
	return new Promise((resolve, reject) => {
		canvas.toBlob(
			(blob) => {
				if (!blob) {
					reject(new Error('toBlob trả null'))
					return
				}
				blob.arrayBuffer().then(resolve, reject)
			},
			'image/jpeg',
			JPEG_QUALITY
		)
	})
}

// Entry duy nhất caller cần: có ảnh user → dùng ảnh; không → extract từ video.
// Trả jpeg ArrayBuffer hoặc null khi fail BẤT KỲ (decode hỏng, timeout 3s,
// toBlob null…). Null = skip thumbnail — flow tạo vẫn thành công (spec).
export async function generateThumbnail(video: File, image: File | null): Promise<ArrayBuffer | null> {
	try {
		const canvas = image
			? await withTimeout(imageToCanvas(image), 'decode ảnh thumbnail')
			: await withTimeout(videoToCanvas(video), 'extract khung hình video')
		return await withTimeout(canvasToJpeg(canvas), 'encode jpeg')
	} catch {
		return null
	}
}
