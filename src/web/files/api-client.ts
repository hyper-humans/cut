// API calls module files — functions + derived types. Instance treaty duy
// nhất nằm ở ../shared/api-client (decision ticket 03).
import { client } from '../shared/api-client'

// Derive type từ treaty response thay type hand-mirrored (review round 11).
// createdAt là Date: handler trả Date qua JSON, treaty tự parse ISO string
// ngược thành Date lúc runtime (reviver trong @elysiajs/eden) — type khớp
// runtime, hết hedge string | Date.
type FilesGet = NonNullable<Awaited<ReturnType<typeof client.api.files.get>>['data']>
export type FileItem = FilesGet[number]

type FoldersGet = NonNullable<Awaited<ReturnType<typeof client.api.folders.get>>['data']>
export type FolderItem = FoldersGet[number]

// folderId undefined = tất cả; truyền uuid = filter server-side (spec: ?folderId=).
// Filter "chưa phân loại" (folderId null) không có cú pháp trên API v1 →
// fetch tất cả rồi filter client-side (xem files-page.tsx).
// Route type chỉ khai 200 nên error type là null, nhưng treaty vẫn trả error
// thật khi network hỏng (503 synthetic) — phải throw để UI hiện lỗi thay vì
// lặng lẽ render list rỗng.
export async function listFiles(folderId?: string): Promise<FileItem[]> {
	const { data, error } = await client.api.files.get(folderId ? { query: { folderId } } : undefined)
	if (error) throw new Error('list files thất bại')
	return data ?? []
}

export async function listFolders(): Promise<FolderItem[]> {
	const { data, error } = await client.api.folders.get()
	if (error) throw new Error('list folders thất bại')
	return data ?? []
}

// DELETE /api/files/:id — UI phải confirm trước khi gọi (spec, 1 click).
// 409 = file đang được tham chiếu (isFileReferenced).
export async function deleteFile(id: string): Promise<'ok' | 'conflict' | 'error'> {
	const { status } = await client.api.files({ id }).delete()
	if (status === 204) return 'ok'
	if (status === 409) return 'conflict'
	return 'error'
}
