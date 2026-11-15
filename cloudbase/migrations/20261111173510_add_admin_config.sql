-- 管理端密钥表：只存管理口令的 SHA-256 哈希，明文口令不落库不进 git。
-- 写入通道：仅 feedback-admin 云函数的 setKey 动作（部署后由开发者直调设置）。
CREATE TABLE IF NOT EXISTS public.app_admin_config (
  id         INTEGER     PRIMARY KEY,
  key_hash   TEXT        NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_admin_config TO service_role;

ALTER TABLE public.app_admin_config ENABLE ROW LEVEL SECURITY;

CREATE POLICY admin_config_all ON public.app_admin_config
  FOR ALL TO service_role USING (true) WITH CHECK (true);
