// Module gates — 2 Review gate (GLOSSARY): Termbase gate (trước Translate) +
// Subs gate (trước fan-out mux_sub ∥ dub chain). Export đúng 1 Elysia plugin
// — composition root src/api/index.ts chỉ .use(gates). Route files giữ export
// plugin riêng (name là identifier nội bộ Elysia, giữ nguyên — không phải
// behavior).
import { Elysia } from 'elysia'

import { termsCandidates } from './termbase/candidates'
import { termbaseApprove } from './termbase/approve'
import { termsPatch } from './termbase/patch'
import { cuesGet } from './subs/cues'
import { cuePatch } from './subs/cue'
import { subsGateApprove } from './subs/approve'

export const gates = new Elysia({ name: 'gates' })
	.use(termsCandidates)
	.use(termbaseApprove)
	.use(termsPatch)
	.use(cuesGet)
	.use(cuePatch)
	.use(subsGateApprove)
