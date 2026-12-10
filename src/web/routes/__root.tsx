import { createRootRoute, Outlet } from '@tanstack/react-router'

import { AppHeader } from '../components/app-header'

// Tên file `__root.tsx` là convention bắt buộc của TanStack Router generator.
// Layout gốc (ngôn ngữ UI mẫu "hypercreator"): app chiếm đúng viewport
// (`h-screen`, desktop-only `min-w-[1024px]`) — canvas `bg-slate-50`, mọi vùng
// scroll nằm NỘI BỘ từng trang (main `min-h-0` cho flex con được thu hẹp),
// không cuộn document. AppHeader trắng nổi trên canvas qua viền đáy.
export const Route = createRootRoute({
	component: () => (
		<div className="flex h-screen min-w-[1024px] flex-col bg-slate-50 text-slate-900">
			<AppHeader />
			<main className="min-h-0 flex-1">
				<Outlet />
			</main>
		</div>
	)
})
