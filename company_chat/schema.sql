-- SPDX-License-Identifier: AGPL-3.0-only
-- 在 Synapse 首次初始化 PostgreSQL 后以应用数据库用户执行。仅用于封闭的本地服务器。
BEGIN;
CREATE SCHEMA IF NOT EXISTS company;
REVOKE ALL ON SCHEMA company FROM PUBLIC;

-- 数字用户名只用于展示和找人。既有登录、房间、回执及归档继续引用原来的 Matrix ID。
CREATE TABLE IF NOT EXISTS company.usernames (
    account text PRIMARY KEY,
    username text UNIQUE NOT NULL CHECK (username ~ '^[1-9][0-9]{9}$')
);

CREATE OR REPLACE FUNCTION company.assign_username(id text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    LOOP
        INSERT INTO company.usernames (account, username)
        VALUES (id, (1000000000 + floor(random() * 9000000000)::bigint)::text)
        ON CONFLICT DO NOTHING;
        EXIT WHEN FOUND OR EXISTS (SELECT 1 FROM company.usernames WHERE account = id);
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION company.register_username() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    PERFORM company.assign_username(NEW.name);
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS company_register_username ON public.users;
CREATE TRIGGER company_register_username AFTER INSERT OR UPDATE OF is_guest ON public.users
FOR EACH ROW WHEN (NEW.is_guest = 0) EXECUTE FUNCTION company.register_username();
DO $$
DECLARE
    id text;
BEGIN
    FOR id IN SELECT u.name FROM public.users u LEFT JOIN company.usernames n ON n.account = u.name
              WHERE u.is_guest = 0 AND n.account IS NULL LOOP
        PERFORM company.assign_username(id);
    END LOOP;
END;
$$;

-- 群主每次更换或撤销链接时同步清除旧申请。每个群只有一个有效的分享入口。
CREATE TABLE IF NOT EXISTS company.group_links (
    room_id text PRIMARY KEY,
    revision text NOT NULL,
    mode text NOT NULL CHECK (mode IN ('review', 'direct', 'invite')),
    token text UNIQUE,
    expires_ms bigint,
    max_uses integer NOT NULL CHECK (max_uses BETWEEN 0 AND 10000),
    uses integer NOT NULL DEFAULT 0 CHECK (uses >= 0 AND (max_uses = 0 OR uses <= max_uses)),
    CHECK (mode <> 'invite' OR token IS NULL)
);
CREATE TABLE IF NOT EXISTS company.group_requests (
    room_id text NOT NULL REFERENCES company.group_links ON DELETE CASCADE,
    account text NOT NULL,
    request_id text NOT NULL UNIQUE,
    created_ms bigint NOT NULL,
    rejected boolean NOT NULL DEFAULT false,
    PRIMARY KEY (room_id, account)
);

-- 固定群号与可撤销的邀请分开保存。只给有群名的私有群分配，私聊不进入目录。
CREATE TABLE IF NOT EXISTS company.group_numbers (
    room_id text PRIMARY KEY,
    number text NOT NULL UNIQUE CHECK (number ~ '^[1-9][0-9]{8}$')
);
ALTER TABLE company.group_requests ADD COLUMN IF NOT EXISTS via_number boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION company.group_number(id text) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    value text;
BEGIN
    LOOP
        SELECT number INTO value FROM company.group_numbers WHERE room_id = id;
        IF FOUND THEN RETURN value; END IF;
        INSERT INTO company.group_numbers (room_id, number)
        VALUES (id, (100000000 + floor(random() * 900000000)::integer)::text)
        ON CONFLICT DO NOTHING RETURNING number INTO value;
        IF FOUND THEN RETURN value; END IF;
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION company.register_group_number() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    PERFORM company.group_number(NEW.room_id);
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS company_register_group_number ON public.room_stats_state;
CREATE TRIGGER company_register_group_number AFTER INSERT OR UPDATE OF name, join_rules, room_type
ON public.room_stats_state FOR EACH ROW WHEN (
    NEW.room_type IS NULL AND NEW.join_rules = 'invite' AND length(trim(NEW.name)) > 0
) EXECUTE FUNCTION company.register_group_number();
DO $$
BEGIN
    PERFORM company.group_number(room_id) FROM public.room_stats_state
    WHERE room_type IS NULL AND join_rules = 'invite' AND length(trim(name)) > 0;
END;
$$;

-- 在会话的保留期内提供检索，清空或到期时与 Synapse 正文一起删除。
CREATE TABLE IF NOT EXISTS company.messages (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id text UNIQUE NOT NULL,
    room_id text NOT NULL,
    sender text NOT NULL,
    sent_ms bigint NOT NULL,
    event_type text NOT NULL,
    content jsonb NOT NULL,
    redacts text
);
CREATE INDEX IF NOT EXISTS messages_room ON company.messages (room_id, seq DESC);
CREATE INDEX IF NOT EXISTS messages_sender ON company.messages (sender, seq DESC);
CREATE INDEX IF NOT EXISTS messages_time ON company.messages (sent_ms);
CREATE INDEX IF NOT EXISTS messages_room_time ON company.messages (room_id, sent_ms);

-- 同一条消息的所有设备共用首次打开时间。升级前的悬停回执不消耗查看机会。
CREATE TABLE IF NOT EXISTS company.message_reads (
    event_id text NOT NULL REFERENCES company.messages (event_id),
    reader text NOT NULL,
    shared boolean NOT NULL,
    PRIMARY KEY (event_id, reader)
);
ALTER TABLE company.message_reads ADD COLUMN IF NOT EXISTS opened_at timestamptz;

CREATE TABLE IF NOT EXISTS company.files (
    media_id text NOT NULL,
    event_id text NOT NULL REFERENCES company.messages (event_id),
    PRIMARY KEY (media_id, event_id)
);
CREATE INDEX IF NOT EXISTS files_event ON company.files (event_id);

-- 数据库提交后再删磁盘文件。即使中途重启，也只需保留待处理编号。
CREATE TABLE IF NOT EXISTS company.pending_media (
    media_id text PRIMARY KEY,
    remove_original boolean NOT NULL,
    retry_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS company.history (
    room_id text PRIMARY KEY,
    before_ms bigint NOT NULL DEFAULT 0,
    lifetime_ms bigint,
    updated_by text NOT NULL,
    updated_ms bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS company.actions (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account text NOT NULL,
    device text NOT NULL,
    room_id text,
    kind text NOT NULL,
    occurred_ms bigint NOT NULL,
    received_ms bigint NOT NULL,
    reference text,
    details jsonb NOT NULL DEFAULT '{}',
    UNIQUE (account, device, reference)
);
CREATE INDEX IF NOT EXISTS actions_account ON company.actions (account, seq DESC);
CREATE INDEX IF NOT EXISTS actions_room ON company.actions (room_id, seq DESC);
CREATE INDEX IF NOT EXISTS actions_time ON company.actions (occurred_ms);

-- 在 Synapse 写入 event_json 后、事件事务提交前执行。任何归档错误都会使本次发送回滚。
CREATE OR REPLACE FUNCTION company.save_event() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    raw jsonb;
    body jsonb;
    media text;
BEGIN
    IF NEW.outlier OR NEW.rejection_reason IS NOT NULL THEN
        RETURN NULL;
    END IF;
    IF NEW.state_key IS NOT NULL AND NEW.type <> 'm.room.retention' THEN
        RETURN NULL;
    END IF;
    SELECT j.json::jsonb INTO STRICT raw FROM public.event_json j WHERE j.event_id = NEW.event_id;
    body := raw->'content';

    IF NEW.type = 'm.room.retention' THEN
        IF NEW.state_key IS DISTINCT FROM '' OR NOT (body ? 'com.company.before_ms') THEN
            RAISE EXCEPTION 'Unsupported room retention event';
        END IF;
        INSERT INTO company.history (room_id, before_ms, lifetime_ms, updated_by, updated_ms)
        VALUES (NEW.room_id, (body->>'com.company.before_ms')::bigint, (body->>'max_lifetime')::bigint,
                NEW.sender, NEW.origin_server_ts)
        ON CONFLICT (room_id) DO UPDATE SET
            before_ms = GREATEST(company.history.before_ms, EXCLUDED.before_ms),
            lifetime_ms = EXCLUDED.lifetime_ms, updated_by = EXCLUDED.updated_by, updated_ms = EXCLUDED.updated_ms;
        INSERT INTO company.actions (account, device, room_id, kind, occurred_ms, received_ms, reference, details)
        VALUES (NEW.sender, '', NEW.room_id, body->>'com.company.action', NEW.origin_server_ts, NEW.received_ts,
                NEW.event_id, body);
        RETURN NULL;
    END IF;

    INSERT INTO company.messages (event_id, room_id, sender, sent_ms, event_type, content, redacts)
    VALUES (NEW.event_id, NEW.room_id, NEW.sender, NEW.origin_server_ts, NEW.type, body,
            COALESCE(raw->>'redacts', body->>'redacts'))
    ON CONFLICT (event_id) DO NOTHING;

    IF NEW.type IN ('m.room.message', 'm.sticker') THEN
        FOR media IN
            SELECT DISTINCT split_part(uri, '/', 4)
            FROM unnest(ARRAY[body->>'url', body#>>'{info,thumbnail_url}',
                              body#>>'{m.new_content,url}', body#>>'{m.new_content,info,thumbnail_url}']) uri
            WHERE uri ~ '^mxc://[^/]+/[a-zA-Z0-9_-]{5,128}$' ORDER BY 1
        LOOP
            -- 与清理事务写同一行，避免并发转发时误删仍有引用的原件。
            UPDATE public.local_media_repository SET last_access_ts = GREATEST(last_access_ts, NEW.received_ts)
            WHERE media_id = media AND media_length IS NOT NULL AND quarantined_by IS NULL;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Attachment no longer available';
            END IF;
            INSERT INTO company.files (media_id, event_id) VALUES (media, NEW.event_id) ON CONFLICT DO NOTHING;
        END LOOP;
    END IF;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS company_save_event ON public.events;
CREATE TRIGGER company_save_event AFTER INSERT ON public.events
FOR EACH ROW EXECUTE FUNCTION company.save_event();

CREATE OR REPLACE FUNCTION company.cutoff(before_ms bigint, lifetime_ms bigint) RETURNS bigint
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
    SELECT GREATEST(before_ms, (extract(epoch FROM statement_timestamp()) * 1000)::bigint - lifetime_ms, 0);
$$;

CREATE OR REPLACE VIEW company.history_view AS
SELECT m.*, m.sent_ms < company.cutoff(h.before_ms, h.lifetime_ms) AS cleared
FROM company.messages m LEFT JOIN company.history h USING (room_id);

CREATE OR REPLACE FUNCTION company.hidden_media(id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
    SELECT coalesce(bool_and(m.cleared), false) FROM company.files f
    JOIN company.history_view m USING (event_id) WHERE f.media_id = id;
$$;

-- 个人阅读到期不删除共享文件。只给发送者或正在查看这份附件的成员提供下载和缩略图。
CREATE OR REPLACE FUNCTION company.hidden_media(id text, viewer text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
    SELECT coalesce(bool_and(m.cleared OR NOT coalesce(
        m.sender = viewer OR r.opened_at > statement_timestamp() - interval '5 seconds', false
    )), false)
    FROM company.files f JOIN company.history_view m USING (event_id)
    LEFT JOIN company.message_reads r ON r.reader = viewer AND r.event_id =
        CASE WHEN m.content#>>'{m.relates_to,rel_type}' = 'm.replace'
             THEN m.content#>>'{m.relates_to,event_id}' ELSE m.event_id END
    WHERE f.media_id = id;
$$;
COMMIT;
