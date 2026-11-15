-- 管理端账号体系：单管理员（邮箱+密码）+ token 会话（仅服务端云函数读写）
CREATE TABLE public.app_admin_users (
  id            BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         TEXT        NOT NULL UNIQUE,
  salt          TEXT        NOT NULL,
  password_hash TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.app_admin_tokens (
  id         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash TEXT        NOT NULL UNIQUE,
  email      TEXT        NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_admin_tokens_hash ON public.app_admin_tokens (token_hash);
CREATE INDEX idx_admin_tokens_email ON public.app_admin_tokens (email);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_admin_users TO service_role;
GRANT SELECT, INSERT, DELETE ON public.app_admin_tokens TO service_role;
