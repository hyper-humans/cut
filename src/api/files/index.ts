// Composition của module files (ticket 02 §2): export đúng 1 Elysia plugin —
// src/api/index.ts chỉ `.use(files)`. Route plugins giữ export riêng, `name`
// Elysia (`files-upload`, `folders`, ...) giữ nguyên — identifier nội bộ.
import { Elysia } from 'elysia'

import { filesUpload } from './upload'
import { filesContent } from './content'
import { filesThumbnail } from './thumbnail'
import { filesDelete } from './delete'
import { filesList } from './list'
import { folders } from './folders'

export const files = new Elysia({ name: 'files' })
	.use(filesUpload)
	.use(filesContent)
	.use(filesThumbnail)
	.use(filesDelete)
	.use(filesList)
	.use(folders)
