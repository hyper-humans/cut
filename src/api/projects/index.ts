// Composition của module projects (ticket 02 §2): export đúng 1 Elysia plugin —
// src/api/index.ts chỉ `.use(projects)`. Route files giữ export plugin riêng
// (name 'projects-create'/'projects-list'/... nguyên vẹn — identifier nội bộ
// Elysia, không phải behavior). media KHÔNG vào plugin: instance /media mount ở
// src/index.ts ngoài prefix /api, không thuộc type App.
import { Elysia } from 'elysia'

import { projectsCreate } from './create'
import { projectsList } from './list'
import { projectsDelete } from './delete'
import { projectsThumbnail } from './thumbnail'
import { projectsEvents } from './events'
import { projectConfig } from './config'

export const projects = new Elysia({ name: 'projects' })
	.use(projectsCreate)
	.use(projectsList)
	.use(projectsDelete)
	.use(projectsThumbnail)
	.use(projectsEvents)
	.use(projectConfig)
