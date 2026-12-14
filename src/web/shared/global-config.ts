// GET /api/config client + types — dùng chéo features (settings + projects
// right-panel config selects) nên nằm shared/ (rule: helper ≥ 2 features).
// Instance treaty duy nhất ở ./api-client.
import { client } from './api-client'

// Derive type từ treaty response thay hand-mirror (precedent files/api-client).
type ConfigGet = NonNullable<Awaited<ReturnType<typeof client.api.config.get>>['data']>
export type GlobalConfigData = ConfigGet
export type LlmProviders = GlobalConfigData['llmProviders']
export type LlmProviderEntry = LlmProviders['entries'][number]
export type AsrProviders = GlobalConfigData['asrProviders']
export type AsrProviderEntryData = AsrProviders['entries'][number]
export type Voices = GlobalConfigData['voices']
export type VoiceEntryData = Voices['entries'][number]
export type Subtitles = GlobalConfigData['subtitles']
export type SubtitleStyleData = Subtitles['style']

// GET /api/config — full merged config (API keys trả plaintext — tool cá nhân
// tailnet-only, cùng quyết GET backend).
export async function getGlobalConfig(): Promise<GlobalConfigData> {
	const { data, error } = await client.api.config.get()
	if (error || !data) throw new Error('Không tải được global config — thử lại sau')
	return data
}
