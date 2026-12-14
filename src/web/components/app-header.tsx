// Header dùng chung cho mọi route — được mount trong __root.tsx. Nền trắng,
// viền đáy slate-200, nổi trên canvas slate-50 (mẫu "hypercreator").
import { Link } from '@tanstack/react-router'

export function AppHeader() {
	return (
		<header className="flex h-12 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4">
			<div className="flex items-center gap-4">
				{/* Wordmark là link về trang chủ — hover chuyển sang indigo, accent
					chung của app (cùng ngôn ngữ với hover tên project/file) */}
				<Link
					to="/"
					className="cursor-pointer text-base font-bold tracking-tight text-slate-900 transition-colors hover:text-indigo-600"
				>
					hypercut
				</Link>
				<nav className="flex items-center gap-2 text-sm">
					{/* Active state tinh tế: đậm màu thay vì đổi nền (activeProps đè
						className khi route đang mở) */}
					<Link
						to="/files"
						className="text-slate-500 transition-colors hover:text-slate-900"
						activeProps={{ className: 'font-medium text-indigo-600' }}
					>
						Files
					</Link>
					<Link
						to="/settings"
						className="text-slate-500 transition-colors hover:text-slate-900"
						activeProps={{ className: 'font-medium text-indigo-600' }}
					>
						Cài đặt
					</Link>
				</nav>
			</div>
			{/* Bên phải hiện để trống — bổ sung sau khi cần */}
		</header>
	)
}
