# 06 — cps default + row projects đã materialize (chốt lại sau research 02)

Type: grilling
Status: resolved
Blocked by:

## Question

**Sửa tiền đề**: charting đã quyết "cps 17→20 theo Netflix VN TTSG (17 chặt hơn industry)" — research 02 chứng minh citation đó **SAU**: Netflix VN TTSG chính thức là **17 CPS adult** (20 CPS là chuẩn SDH). Code hiện tại (cps vi 17) đang ĐÚNG chuẩn adult. Thêm dữ kiện: ACM 2025 micro-drama khuyến nghị reading speed ≤ 17 (đúng thể loại nội dung này); OpenCreator thậm chí dùng CPS budget 14.

Vậy quyết định thật là:

- **Giữ cps 17** (đúng Netflix adult + micro-drama research) — flag tràn lan trước đây là do flag nhiễm nghĩa + write-to-fit hụt, KHÔNG phải do 17 quá chặt. Root cause đã xử lý ở tickets 03/04 → với cps 17, iterate-until-fit đủ sức fit.
- Hay vẫn **nới lên 18–20** (lựa chọn product taste: fit dễ hơn, đọc nhanh hơn — nhưng lệch chuẩn Netflix adult)?

Kèm theo:

- Row projects đã materialize cps 17 (vd `08a61737`) — giữ nguyên hay migration jsonb?
- Các constraints khác giữ nguyên? Research 02 xác nhận: 42 chars/line, 2 lines, min duration **5/6 s** (Netflix đã thay bản 5/8 s — code đang 0.625 = 5/8, có nên cập nhật 5/6 ≈ 0.833?), max 7 s — đúng chuẩn.

Đọc `## Answer` trong tickets 01/02 trước khi quyết.

## Answer

Grilling 2026-12-13. User trả lời: cps → "test trước, muốn range đủ thoáng để không bị chặt quá"; các quyết còn lại ủy quyền ("tự quyết, chỉ cần chất lượng tốt"); migration → **không**. Facts đã xác minh trước khi chốt: DB dev có đúng 1 project row (`08a61737`) snapshot == code defaults; `app_config` không có override `subtitles`; PATCH /api/projects/:id/config **không nhận `subtitles`** (key set cố định, `project-config.ts` validateProjectConfigPatch) → giá trị constraint trên row luôn là snapshot, không bao giờ là override tay.

**1. cps: budget giữ 17, flag threshold tách riêng = 20.**
- `cps` (17) giữ vai trò **budget polish + ceiling** (ceiling 84, cap chunk 19 đã tune đứng yên) — đúng chuẩn Netflix VN adult non-SDH + ACM micro-drama ≤ 17 → chất lượng đọc chuẩn adult.
- Thêm field **`cpsFlagThreshold`** vào `SubtitleConstraint` (schema.ts + DEFAULT_GLOBAL_CONFIG vi = **20** — chuẩn SDH, vẫn đọc thoải mái): flag `CPS_VIOLATION` per-cue chỉ gắn khi cps thực trên duration hiển thị **> 20**; vùng 17–20 (structural term-dense, lab 04 còn 6/25) được chấp nhận, không flag. Đây chính là "range thoáng" user muốn.
- "Test trước": khởi điểm 17/20, **tune theo golden/lab trong ticket 07** — nếu lab cho thấy trim để đạt 17 đốt ý nhiều thì cân nhắc nới budget; nếu flag > 20 hiếm vô hại thì giữ. Số chốt bằng data, không bằng taste.
- Không mâu thuẫn ticket 05 (flag tính trên duration hiển thị — giữ nguyên; chỉ tách ngưỡng VALUE khỏi budget).

**2. `minCueDuration` 0.625 → 0.833** (5/6 s — Netflix General Requirements hiện hành, 20 frames @ 24fps; 5/8 là bản cũ). Tương tác đã biết: chunker dùng minCueDuration ở merge threshold + pullback punct → golden test re-run/re-tune (cap 19 có thể đổi theo data — nguyên tắc map: tune bằng test); timing hold min dài hơn, clamp toàn cục đã có (cue ngắn sau clamp không flag — chốt ở 05).

**3. Các constraint khác giữ nguyên**: 42 chars/line × 2 lines (đúng chuẩn), max 7 s (đúng), extensionMin 0.5 / extensionMax 2 (design choice lab 05, không phải citation ngành).

**4. Không migration jsonb** (user chốt): giữ semantics snapshot tại tạo (ticket-05 của pipeline-run-controls). Row `08a61737` sống dưới snapshot cũ (cps 17 trùng default nên vô hại; minCueDuration 0.625 lệch default mới — chấp nhận); project mới nhận defaults mới. Field mới `cpsFlagThreshold`: row cũ thiếu → resolve tự lấy code default 20 qua deep merge — không cần migrate. Re-run `08a61737` trong ticket 07 là bước acceptance thay outputs cũ build dưới spec cũ.

Implementation note cho 07: budget đọc `constraints.vi.cps`; flag đọc `constraints.vi.cpsFlagThreshold`; TypeBox `constraintSchema` + PATCH validation + docs key-table cập nhật theo.
