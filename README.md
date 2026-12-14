# hypercut

App fullstack dịch + lồng tiếng video: upload video → pipeline tự chạy (tách thoại, dịch, dựng phụ đề, TTS lồng tiếng) → duyệt thuật ngữ & phụ đề ngay trên web.

Stack: **Elysia (Bun) + React** — 1 server phục vụ cả API lẫn frontend. Database: **PostgreSQL 17** qua Docker + **Drizzle ORM**.

## 1. Cài prerequisites

Bắt buộc: **Bun** + **Docker Desktop**. Ba tool còn lại (ffmpeg, espeak-ng, uv) chỉ cần khi pipeline xử lý video đủ bước — cài sau cũng được.

### macOS — Homebrew

```bash
brew install oven-sh/bun/bun   # Bun
brew install --cask docker     # Docker Desktop
open -a Docker                 # đợi icon whale ở menu bar sáng lên
```

### Windows — winget (PowerShell)

```powershell
winget install -e --id Oven-sh.Bun          # Bun
winget install -e --id Docker.DockerDesktop # Docker Desktop
# mở Docker Desktop từ Start Menu, đợi nó chạy ngầm xong
```

Không có winget (Windows cũ)? Bun: `powershell -c "irm bun.sh/install.ps1 | iex"` — Docker Desktop: tải từ [docker.com](https://www.docker.com/products/docker-desktop/).

### Tool cho pipeline — cài khi cần xử lý video

```bash
# macOS
brew install ffmpeg espeak-ng uv
```

```powershell
# Windows
winget install -e --id Gyan.FFmpeg         # ffmpeg + ffprobe — xử lý video/audio
winget install -e --id eSpeak-NG.eSpeak-NG # phonemizer cho Piper TTS
winget install -e --id astral-sh.uv        # chạy demucs — tách nhạc nền
```

### Kiểm tra đã đủ chưa

Mở **terminal mới** trước (PATH chỉ nạp lại lúc mở terminal), rồi chạy:

```bash
# macOS
bun --version && docker --version && ffmpeg -version | head -1 && espeak-ng --version && uv --version
```

```powershell
# Windows
bun --version; docker --version; ffmpeg -version; espeak-ng --version; uv --version
```

Cả 5 lệnh đều in ra version là đạt.

## 2. Start dự án — 5 lệnh

Mở terminal tại **thư mục gốc repo** — 5 lệnh chạy y hệt trên cả bash/zsh (macOS) lẫn PowerShell (Windows):

```bash
bun install                   # 1. Cài dependencies (tự chạy postinstall của pipertts/onnxruntime-node)
cp .env.example .env          # 2. Tạo .env — giá trị mặc định đã chạy được local, giữ nguyên
docker compose up -d --wait   # 3. Dậy Postgres 17 ở background (port 5432); --wait = đợi DB ready xong mới trả lệnh
bun run db:migrate            # 4. Tạo bảng trong DB (áp dụng migrations trong drizzle/)
bun dev                       # 5. Chạy app
```

`bun dev` chiếm terminal đó (chạy 2 process: route generator + server watch). Dừng app: `Ctrl+C`.

**Xong khi nào:** mở [http://localhost:3000/api/health/db](http://localhost:3000/api/health/db) thấy `{"database":"up",...}` — app đã chạy. Gặp lỗi → mục [Troubleshooting](#troubleshooting).

## 3. Lần đầu sử dụng

1. Mở [http://localhost:3000/settings](http://localhost:3000/settings) — điền API key cho LLM provider + ASR provider rồi lưu. Key nằm trong DB, không nằm env.
2. Về trang chủ, tạo project: chọn video → pipeline **tự chạy** ngay sau upload, badge "Đang chạy".
3. Badge chuyển "Chờ duyệt" (màu tím) → vào project duyệt Termbase (thuật ngữ) rồi Subtitles (phụ đề) → pipeline tự chạy nốt phần còn lại tới "Xong".

Lần đầu chạy stage tách nhạc (demucs) hoặc TTS (Piper), tool tự tải model về máy — cần mạng, lần đầu chậm là bình thường.

## Lệnh hay dùng

| Lệnh | Tác dụng |
|---|---|
| `bun dev` | Dev mode: API + frontend + HMR ở http://localhost:3000 |
| `bun test` | Chạy test suite |
| `bunx tsc --noEmit` | Kiểm tra types |
| `bun build` rồi `bun start` | Build production → `dist/`, rồi chạy binary (chạy từ thư mục gốc repo — CWD phải chứa `dist/web`) |
| `bun run db:generate` | Sinh migration sau khi sửa `src/db/schema.ts` |
| `bun run db:migrate` | Áp dụng migrations vào DB |

## Troubleshooting

| Triệu chứng | Xử lý |
|---|---|
| Server exit ngay, lỗi `DATABASE_URL` | Chưa có `.env` — chạy lại bước 2 |
| `/api/health/db` trả `{"database":"down"}` | Postgres chưa dậy — `docker compose up -d --wait` rồi thử lại |
| `EADDRINUSE` port 3000 | macOS: `lsof -ti :3000 | xargs kill` · Windows: `netstat -ano | findstr :3000` rồi `taskkill /PID <pid> /F` |
| `ffmpeg` / `espeak-ng` / `uv` not found khi pipeline chạy | Cài thiếu tool pipeline — quay lại mục 1, hoặc tool mới cài chưa vào PATH của terminal đang mở |
| Trang trắng / lỗi TSX ở dev | Chạy `bun dev` (dev server tự bundle TSX), đừng dùng `bun start` khi chưa `bun build` |

## Documentation

- [docs/architecture.md](docs/architecture.md) — module map, placement rules, database workflow, build & deploy, known pitfalls
- [docs/conventions.md](docs/conventions.md) — naming, dependency & script policy
- [docs/adr/](docs/adr/) — architecture decisions
- [GLOSSARY.md](GLOSSARY.md) — thuật ngữ domain
