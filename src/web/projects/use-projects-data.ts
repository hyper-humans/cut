// Hook dữ liệu trang / — fetch list project (GET /api/projects qua Eden).
// Pattern use-files-data: reloadTick để create/delete xong gọi reload() mà
// không phải luồn state vào caller.
//
// Poll thầm mỗi 5s (chỉ khi tab visible, không bật loading): badge rail/grid
// dựa field `pipeline` của list REST — pipeline project KHÁC đổi trạng thái
// (vào gate chờ duyệt, chạy xong…) không có push nào (SSE chỉ per project
// đang mở) → không poll thì badge kẹt giá trị lúc fetch đầu (vd "Đang chạy"
// đứng yên cả giờ dù pipeline đã dừng ở Chờ duyệt). Poll giữ list cũ khi
// lỗi mạng (stale-while-revalidate) — chỉ fetch đầu/manual mới surface error.
import { useCallback, useEffect, useState } from 'react'

import { listProjects, type ProjectItem } from './api-client'

const POLL_MS = 5000

export function useProjectsData() {
	const [projects, setProjects] = useState<ProjectItem[]>([])
	const [loading, setLoading] = useState(true)
	const [error, setError] = useState<string | null>(null)
	const [reloadTick, setReloadTick] = useState(0)

	const reload = useCallback(() => setReloadTick((tick) => tick + 1), [])

	useEffect(() => {
		let cancelled = false
		const fetchList = (markLoading: boolean) => {
			if (markLoading) setLoading(true)
			listProjects()
				.then((rows) => {
					if (cancelled) return
					setProjects(rows)
					setError(null)
				})
				.catch(() => {
					// Route type chỉ khai 200 nhưng treaty vẫn trả error thật khi network
					// hỏng — hiện lỗi thay vì lặng lẽ render list rỗng. Chỉ fetch đầu/
					// manual surface error: poll lỗi giữa chừng giữ list cũ hiển thị
					// (không xoá dữ liệu, lần poll kế tự sửa error nếu thành công).
					if (!cancelled && markLoading) setError('Không tải được danh sách dự án — thử lại sau')
				})
				.finally(() => {
					if (!cancelled) setLoading(false)
				})
		}
		fetchList(true)
		const timer = setInterval(() => {
			if (document.visibilityState === 'visible') fetchList(false)
		}, POLL_MS)
		return () => {
			cancelled = true
			clearInterval(timer)
		}
	}, [reloadTick])

	return { projects, loading, error, reload }
}
