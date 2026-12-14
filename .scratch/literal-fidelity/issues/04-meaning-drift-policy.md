# 04 — Chính sách meaning drift cho literal

Type: grilling
Status: resolved

## Question

Meaning drift (thêm đại từ giống "nàng", thêm simile "như vũ bão", dịch lệch chữ `炽烈`→"Thiên Sí") xử thế nào — không kiểm được programmatic như punctuation: (a) siết prompt thêm nguyên tắc verbatim, (b) gate AI-review thứ hai (đắt/chậm), (c) bỏ qua? Nếu VideoLingo có prompt language tốt hơn (từ ticket 01) thì mượn.

## Answer

User đồng ý (2026-12-14): prompt verbatim tường minh — không thêm đại từ/giống giống, không thêm hình ảnh/simile không có trong nguyên văn, không diễn giải tự do, dịch sát từng piece — dựa origin-echo (ticket 03) làm anchor. KHÔNG xây gate AI-review thứ hai: research (ticket 01) không đưa ra cơ chế đáng trả giá; meaning không kiểm máy được như punctuation — chấp nhận nằm ngoài kiểm soát máy.

Case chuẩn chẩn: seg-028 "nàng", seg-090 "như vũ bão", seg-082 `炽烈`→"Thiên Sí" — sau re-run phải đối chiếu lại bằng mắt trên các segment này.
