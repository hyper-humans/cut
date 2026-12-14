// GET /api/config/piper-voices — tra cứu PiperHub catalog (~500 voice) cho UI
// Settings. Nguồn truth: `models.json` của repo piper-bank (pipertts fetch 1
// lần + cache in-memory) — KHÔNG tải model voice nào về máy ở đây: model chỉ
// tải lúc synth lần đầu (dub_tts → pipertts tự cache OS cache dir).
// `?language=vi` lọc theo ngôn ngữ (exact `vi` hoặc family prefix như
// `en` ⊂ `en_US` — cùng rule getPiperHubModelsByLanguage); không param → all.
// Entry `usable: false` (file hỏng) / `piperPlus: true` (cần forked runtime —
// pipertts gốc sẽ refuse khi load) vẫn trả về kèm cờ — UI hiển thị nhưng đánh
// dấu, user tự quyết.
import { Elysia, t } from 'elysia'

import {
	getPiperHubModelMetadata,
	getPiperHubModelsByLanguage,
	listPiperHubModels
} from 'pipertts/dist/piperhub'

// Shape trả cho UI — id dạng `hub:<slug>` là voice reference để lưu thẳng vào
// voices.entries[].id / defaultVoice (pipertts chấp nhận khi synth).
export interface PiperVoiceCatalogItem {
	id: string
	slug: string
	name: string
	lang: string | null
	langName: string | null
	quality: string | null
	numSpeakers: number | null
	sampleRate: number | null
	usable: boolean
	piperPlus: boolean
	pageUrl: string
}

// Service riêng cho test (mock fetch của pipertts catalog) + route mỏng.
export async function listPiperVoiceCatalog(language?: string): Promise<PiperVoiceCatalogItem[]> {
	const slugs = language && language.trim().length > 0 ? await getPiperHubModelsByLanguage(language) : await listPiperHubModels()
	const items = await Promise.all(
		slugs.map(async (slug) => {
			const meta = await getPiperHubModelMetadata(slug)
			return {
				id: `hub:${meta.slug}`,
				slug: meta.slug,
				name: meta.name,
				lang: meta.lang ?? null,
				langName: meta.langName ?? null,
				quality: meta.quality ?? null,
				numSpeakers: typeof meta.voices === 'number' ? meta.voices : null,
				sampleRate: typeof meta.sampleRate === 'number' ? meta.sampleRate : null,
				usable: meta.usable !== false,
				piperPlus: meta.piperPlus === true,
				pageUrl: meta.pageUrl
			}
		})
	)
	// usable đứng trước — voice hỏng/piperPlus đẩy xuống cuối nhưng vẫn hiện
	return items.sort((a, b) => Number(b.usable && !b.piperPlus) - Number(a.usable && !a.piperPlus) || a.slug.localeCompare(b.slug))
}

export const piperVoicesGet = new Elysia({ name: 'config-piper-voices' }).get(
	'/config/piper-voices',
	async ({ query, status }) => {
		const language = typeof query?.language === 'string' ? query.language : undefined
		try {
			const voices = await listPiperVoiceCatalog(language)
			return { voices, count: voices.length }
		} catch (error) {
			// Catalog fetch hỏng (network / GitHub raw chặn) — 502 rõ ràng, Settings
			// vẫn nhập tay voice id được (tra cứu là đường tiện, không bắt buộc)
			const message = error instanceof Error ? error.message : String(error)
			return status(502, { error: `PiperHub catalog không tải được — ${message.slice(0, 160)}` })
		}
	},
	{
		query: t.Object({ language: t.Optional(t.String({ minLength: 1 })) })
	}
)
