// Hook dữ liệu trang / — fetch list project (GET /api/projects qua Eden).
// Pattern use-files-data: reloadTick để create/delete xong gọi reload() mà
// không phải luồn state vào caller.
import { useCallback, useEffect, useState } from 'react'

import { listProjects, type ProjectItem } from './api-client'

export function useProjectsData() {
	const [projects, setProjects] = useState<ProjectItem[]>([])
	const [loading, setLoading] = useState(true)
	const [error, setError] = useState<string | null>(null)
	const [reloadTick, setReloadTick] = useState(0)

	const reload = useCallback(() => setReloadTick((tick) => tick + 1), [])

	useEffect(() => {
		let cancelled = false
		setLoading(true)
		setError(null)
		listProjects()
			.then((rows) => {
				if (cancelled) return
				setProjects(rows)
			})
			.catch(() => {
				// Route type chỉ khai 200 nhưng treaty vẫn trả error thật khi network
				// hỏng — hiện lỗi thay vì lặng lẽ render list rỗng
				if (!cancelled) setError('Không tải được danh sách dự án — thử lại sau')
			})
			.finally(() => {
				if (!cancelled) setLoading(false)
			})
		return () => {
			cancelled = true
		}
	}, [reloadTick])

	return { projects, loading, error, reload }
}
