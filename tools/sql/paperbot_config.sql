-- ============================================================
-- Trade.2026 — bảng cấu hình bot paper TRẠM (Supabase/Postgres)
-- Ngày: 08/12/2026 · Chạy MỘT LẦN trên project Supabase của trạm
--   (cùng project đang có signals / whale_events / liquidations /
--    flow_buckets_12h / station_heartbeat — KHÔNG tạo project mới).
--
-- Bảng này CHỈ chứa cấu hình bot paper: không có tiền thật, không có bí mật,
-- không có key. Web đọc/ghi bằng ANON KEY (RLS bên dưới chỉ mở đúng bảng này).
-- Trạm kẹp biên mọi giá trị ở hopNhatConfig() (donBay 1–50, riskPct 0.1–5,
-- minRR 1–5, maxViThe 1–10, loNgayMaxPct 1–20, cooldownPhut 0–1440,
-- catLaiUsd/catLoUsd 0–100000, san theo regex, mode cross|isolated) nên ghi bậy
-- qua anon key cũng KHÔNG phá được hệ thống.
--
-- Chạy: Supabase Dashboard → SQL Editor → dán toàn bộ file → Run.
-- (hoặc: psql "$SUPABASE_DB_URL" -f tools/sql/paperbot_config.sql)
-- ============================================================

-- 1) Bảng: đúng 1 dòng (id = 1). Tên cột giữ nguyên camelCase như code JS
--    (PostgREST trả JSON đúng tên cột) → phải quote các cột camelCase.
create table if not exists public.paperbot_config (
  id             integer      primary key check (id = 1),
  enabled        boolean      not null default true,
  san            text         not null default 'BINANCE',
  mode           text         not null default 'isolated',
  "donBay"       numeric      not null default 3,
  "riskPct"      numeric      not null default 1,
  "minRR"        numeric      not null default 2,
  "maxViThe"     integer      not null default 2,
  "loNgayMaxPct" numeric      not null default 3,
  "cooldownPhut" integer      not null default 120,
  "catLaiUsd"    numeric      not null default 5,
  "catLoUsd"     numeric      not null default 2,
  cap_nhat       timestamptz  not null default now()
);

comment on table public.paperbot_config is
  'Cấu hình bot paper trạm Trade.2026 (1 dòng id=1). Không tiền thật, không bí mật.';
comment on column public.paperbot_config."catLaiUsd" is '0 = TẮT cắt lãi $ (để TP đóng)';
comment on column public.paperbot_config."catLoUsd"  is '0 = TẮT cắt lỗ $ (để SL đóng)';
comment on column public.paperbot_config."cooldownPhut" is '0 = không nghỉ giữa 2 lệnh';

-- 2) cap_nhat tự cập nhật mỗi lần ghi (web không cần gửi trường này)
create or replace function public.paperbot_config_cham()
returns trigger
language plpgsql
as $$
begin
  new.cap_nhat := now();
  return new;
end;
$$;

drop trigger if exists paperbot_config_cham_trg on public.paperbot_config;
create trigger paperbot_config_cham_trg
  before update on public.paperbot_config
  for each row execute function public.paperbot_config_cham();

-- 3) Dòng mặc định id = 1 (giá trị = CONFIG_MAC_DINH trong tools/paperbot-station.js)
insert into public.paperbot_config (id) values (1)
on conflict (id) do nothing;

-- 4) Quyền + RLS: anon (web) được SELECT/INSERT/UPDATE, chỉ trên bảng này
alter table public.paperbot_config enable row level security;

grant select, insert, update on public.paperbot_config to anon, authenticated;

drop policy if exists paperbot_config_doc on public.paperbot_config;
create policy paperbot_config_doc on public.paperbot_config
  for select to anon, authenticated using (true);

drop policy if exists paperbot_config_them on public.paperbot_config;
create policy paperbot_config_them on public.paperbot_config
  for insert to anon, authenticated with check (id = 1);

drop policy if exists paperbot_config_sua on public.paperbot_config;
create policy paperbot_config_sua on public.paperbot_config
  for update to anon, authenticated using (id = 1) with check (id = 1);

-- Không cấp DELETE: không ai xóa được dòng cấu hình (xóa = phá bot), chỉ sửa.
revoke delete on public.paperbot_config from anon, authenticated;

-- 5) Kiểm tra sau khi chạy (phải thấy 1 dòng, đúng mặc định trạm)
-- select id, enabled, san, mode, "donBay", "riskPct", "minRR", "maxViThe",
--        "loNgayMaxPct", "cooldownPhut", "catLaiUsd", "catLoUsd", cap_nhat
--   from public.paperbot_config;
