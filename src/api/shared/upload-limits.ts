// Cap size upload dùng chung (spec: MAX_FILE_SIZE = 4 GiB) — MỘT nguồn duy
// nhất cho files-upload + projects-create (trước đây khai 2 nơi phải đồng bộ
// tay — review fix-all). Hằng số trong code, cố ý không env knob: đổi = sửa +
// redeploy.
export const MAX_FILE_SIZE = 4 * 1024 * 1024 * 1024 // 4 GiB
