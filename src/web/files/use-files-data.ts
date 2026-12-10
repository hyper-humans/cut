// Hook dữ liệu trang /files (lifted từ trang cũ khi fold prototype ticket 14):
// fetch list + folders, filter theo folder. clientSideFilter: fetch nguyên danh
// sách rồi lọc + đếm client-side — trang /files dùng true để đổi filter tức thì
// và count per-folder ở rail luôn đúng; false thì filter theo uuid đẩy xuống
// server (?folderId=, spec API v1).
import { useCallback, useEffect, useMemo, useState } from 'react'

import { listFiles, listFolders, type FileItem, type FolderItem } from './api-client'

// Filter value: 'all' | 'unassigned' | folder uuid. Union thay plain string
// (review round 11): 2 literal đầu page discriminate qua ===, nhánh còn lại là
// folder uuid. `string & {}` giữ nguyên assignability của string (event.target.
// value nạp thẳng) nhưng literal vẫn hoàn thiện autocomplete.
export type FolderFilterValue = 'all' | 'unassigned' | (string & {})

export const FILTER_ALL = 'all'
export const FILTER_UNASSIGNED = 'unassigned'

export function useFilesData(options?: { clientSideFilter?: boolean }) {
	const clientSideFilter = options?.clientSideFilter ?? false
	const [files, setFiles] = useState<FileItem[]>([])
	const [folders, setFolders] = useState<FolderItem[]>([])
	const [loading, setLoading] = useState(true)
	const [error, setError] = useState<string | null>(null)
	const [filter, setFilter] = useState<FolderFilterValue>(FILTER_ALL)
	const [reloadTick, setReloadTick] = useState(0)

	// Nạp lại list + folders — được gọi khi xoá file để list/folders cập nhật
	const reload = useCallback(() => setReloadTick((tick) => tick + 1), [])

	useEffect(() => {
		let cancelled = false
		setLoading(true)
		setError(null)
		// Server-side filter (?folderId=, spec) chỉ khi KHÔNG lọc client-side.
		// 'all' và 'unassigned' luôn cần nguyên danh sách (unassigned = folderId
		// null — API v1 chưa có cú pháp IS NULL nên filter client-side ở
		// visibleFiles bên dưới).
		const folderQuery =
			!clientSideFilter && filter !== FILTER_ALL && filter !== FILTER_UNASSIGNED ? filter : undefined
		Promise.all([listFiles(folderQuery), listFolders()])
			.then(([fileRows, folderRows]) => {
				if (cancelled) return
				setFiles(fileRows)
				setFolders(folderRows)
			})
			.catch(() => {
				if (!cancelled) setError('Không tải được danh sách file — thử lại sau')
			})
			.finally(() => {
				if (!cancelled) setLoading(false)
			})
		return () => {
			cancelled = true
		}
	}, [filter, reloadTick, clientSideFilter])

	const folderNames = useMemo(() => new Map(folders.map((folder) => [folder.id, folder.name])), [folders])

	const visibleFiles = useMemo(() => {
		if (clientSideFilter) {
			if (filter === FILTER_UNASSIGNED) return files.filter((file) => file.folderId === null)
			if (filter !== FILTER_ALL) return files.filter((file) => file.folderId === filter)
			return files
		}
		if (filter === FILTER_UNASSIGNED) return files.filter((file) => file.folderId === null)
		return files
	}, [files, filter, clientSideFilter])

	return {
		files,
		folders,
		loading,
		error,
		filter,
		setFilter,
		reload,
		folderNames,
		visibleFiles
	}
}

export type FilesData = ReturnType<typeof useFilesData>
