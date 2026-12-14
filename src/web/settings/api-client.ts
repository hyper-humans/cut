// API calls module config (Global config) — Settings page dùng. Functions +
// derived types; instance treaty duy nhất nằm ở ../shared/api-client. Types +
// GET nằm ở ../shared/global-config (dùng chéo projects) — re-export giữ mặt
// import của sections gọn.
import { client } from '../shared/api-client'
import type {
	AsrProviderEntryData,
	AsrProviders,
	GlobalConfigData,
	LlmProviderEntry,
	LlmProviders,
	SubtitleStyleData,
	Subtitles,
	VoiceEntryData,
	Voices
} from '../shared/global-config'

export { getGlobalConfig } from '../shared/global-config'
export type {
	AsrProviderEntryData,
	AsrProviders,
	GlobalConfigData,
	LlmProviderEntry,
	LlmProviders,
	SubtitleStyleData,
	Subtitles,
	VoiceEntryData,
	Voices
} from '../shared/global-config'

// PUT /api/config — partial deep-merge; trả full merged sau save. Section gửi
// lên được nhận partial (server merge sâu — vd chỉ style của subtitles).
// 400 (key lạ / defaultName-model lạ) → throw với error message của server.
export async function putGlobalConfig(patch: {
	llmProviders?: LlmProviders
	asrProviders?: AsrProviders
	voices?: Voices
	subtitles?: { constraints?: Subtitles['constraints']; style?: SubtitleStyleData }
}): Promise<GlobalConfigData> {
	const { data, error } = await client.api.config.put(patch)
	if (error || !data) {
		const message = (error as { value?: { error?: string } } | null)?.value?.error
		throw new Error(message ?? 'PUT config thất bại — thử lại sau')
	}
	return data
}

// GET /api/config/piper-voices?language=… — tra cứu PiperHub catalog (network
// lúc gọi; không tải model voice nào — chỉ index metadata). 502 (catalog hỏng)
// → throw với error của server.
type PiperVoicesGet = NonNullable<
	Awaited<ReturnType<(typeof client.api.config)['piper-voices']['get']>>['data']
>
export type PiperVoiceCatalogItem = PiperVoicesGet['voices'][number]

export async function listPiperVoices(language: string | null): Promise<PiperVoiceCatalogItem[]> {
	const { data, error } = await client.api.config['piper-voices'].get(
		language !== null && language.trim().length > 0 ? { query: { language: language.trim() } } : undefined
	)
	if (error || !data) {
		const message = (error as { value?: { error?: string } } | null)?.value?.error
		throw new Error(message ?? 'Tra cứu PiperHub thất bại — thử lại sau')
	}
	return data.voices
}
