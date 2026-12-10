// Eden treaty client — instance duy nhất của cả web (decision ticket 03: một
// chỗ duy nhất cho interceptor/base URL sau này, bỏ duplicate proxy).
// Frontend chỉ nói qua Eden, `window.location.origin` (conventions).
import { treaty } from '@elysiajs/eden'
import type { App } from '@api/index'

export const client = treaty<App>(window.location.origin)
