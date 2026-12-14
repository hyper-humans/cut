import { createFileRoute } from '@tanstack/react-router'

import { SettingsPage } from '../settings/settings-page'

// Route /settings — trang quản lý Global config. Page + components nằm trong
// thư mục `../settings/` (ngoài routes/, đối xứng 1:1 với src/api/config/) —
// pattern `files/` + `projects/`.
export const Route = createFileRoute('/settings')({
	component: SettingsPage
})
