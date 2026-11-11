-- 用户反馈：主表 + 附件表（附件以 base64 文本存储，仅服务端云函数读写）
CREATE TABLE public.app_feedback (
  id           BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id    TEXT        NOT NULL,
  content      TEXT        NOT NULL,
  version_name TEXT        NOT NULL DEFAULT '',
  version_code INTEGER     NOT NULL DEFAULT 0,
  device_model TEXT        NOT NULL DEFAULT '',
  os_version   TEXT        NOT NULL DEFAULT '',
  attach_log   BOOLEAN     NOT NULL DEFAULT FALSE,
  log_content  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.app_feedback_files (
  id           BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  feedback_id  BIGINT      NOT NULL REFERENCES public.app_feedback(id) ON DELETE CASCADE,
  filename     TEXT        NOT NULL DEFAULT '',
  mime         TEXT        NOT NULL DEFAULT '',
  size_bytes   INTEGER     NOT NULL DEFAULT 0,
  data_base64  TEXT        NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_feedback_device_created ON public.app_feedback (device_id, created_at);
CREATE INDEX idx_feedback_files_feedback ON public.app_feedback_files (feedback_id);

-- 仅服务端身份可访问（浏览器不直接触达）
GRANT SELECT, INSERT ON public.app_feedback TO service_role;
GRANT SELECT, INSERT ON public.app_feedback_files TO service_role;

ALTER TABLE public.app_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_feedback_files ENABLE ROW LEVEL SECURITY;

CREATE POLICY feedback_select ON public.app_feedback FOR SELECT TO service_role USING (true);
CREATE POLICY feedback_insert ON public.app_feedback FOR INSERT TO service_role WITH CHECK (true);
CREATE POLICY feedback_files_select ON public.app_feedback_files FOR SELECT TO service_role USING (true);
CREATE POLICY feedback_files_insert ON public.app_feedback_files FOR INSERT TO service_role WITH CHECK (true);

-- 回滚（需要时手工执行）：
-- DROP TABLE IF EXISTS public.app_feedback_files CASCADE;
-- DROP TABLE IF EXISTS public.app_feedback CASCADE;
