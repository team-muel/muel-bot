-- REVIEW ONLY. Synthetic labels; no real identity, IP, pseudonym key or production migration.
-- Use exact Tree review copies and candidate-acl-retention.sql first.
CREATE SCHEMA fixture_auth_private;
CREATE SCHEMA fixture_auth_api;
REVOKE ALL ON SCHEMA fixture_auth_private,fixture_auth_api FROM PUBLIC,anon,authenticated,authenticator,service_role;
GRANT USAGE ON SCHEMA fixture_auth_api TO service_role;
CREATE TABLE fixture_auth_private.global_count(kind text PRIMARY KEY CHECK(kind IN ('pending','session')),used int NOT NULL CHECK(used BETWEEN 0 AND 64));
INSERT INTO fixture_auth_private.global_count VALUES ('pending',0),('session',0);
CREATE TABLE fixture_auth_private.scope_count(
 kind text NOT NULL CHECK(kind IN ('pending','session')),
 label text NOT NULL CHECK(label ~ '^fixture-[a-z0-9]{1,32}$'),
 used int NOT NULL CHECK(used>0 AND ((kind='pending' AND used<=4) OR (kind='session' AND used<=2))),
 PRIMARY KEY(kind,label)
);
REVOKE ALL ON ALL TABLES IN SCHEMA fixture_auth_private FROM PUBLIC,anon,authenticated,authenticator,service_role;
ALTER TABLE public.muel_admin_oauth_transactions
 ADD COLUMN fixture_scope text NOT NULL CHECK(fixture_scope ~ '^fixture-[a-z0-9]{1,32}$'),
 ADD CONSTRAINT fixture_pending_byte CHECK(octet_length(payload)<=4096);
ALTER TABLE public.muel_admin_sessions
 ADD COLUMN fixture_scope text NOT NULL CHECK(fixture_scope ~ '^fixture-[a-z0-9]{1,32}$'),
 ADD CONSTRAINT fixture_session_byte CHECK(octet_length(payload)<=8192);
-- No direct insert/update/truncate, and scope column not visible to the application.
REVOKE ALL ON public.muel_admin_oauth_transactions,public.muel_admin_sessions FROM PUBLIC,anon,authenticated,authenticator,service_role;
GRANT SELECT(handle_hash,state_hash,payload,expires_at,created_at),DELETE ON public.muel_admin_oauth_transactions TO service_role;
GRANT SELECT(session_id_hash,payload,expires_at,created_at),DELETE ON public.muel_admin_sessions TO service_role;

-- Mandatory AFTER triggers account for actual rows, including conflict/no-op,
-- expiry pruning, callback consumption, and rollback. Global first, then scope.
-- A missing/underflow counter is a failure, never implicitly repaired.
CREATE FUNCTION fixture_auth_private.account_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE k text; s text; lim int; existing int;
BEGIN
 IF tg_relid='public.muel_admin_oauth_transactions'::regclass THEN k:='pending'; lim:=4;
 ELSIF tg_relid='public.muel_admin_sessions'::regclass THEN k:='session'; lim:=2;
 ELSE RAISE EXCEPTION USING ERRCODE='MUA08',MESSAGE='fixture invariant'; END IF;
 IF tg_op='INSERT' THEN
   s:=new.fixture_scope;
   UPDATE fixture_auth_private.global_count SET used=used+1 WHERE kind=k AND used<64;
   IF NOT FOUND THEN
     IF NOT EXISTS(SELECT 1 FROM fixture_auth_private.global_count WHERE kind=k) THEN
       RAISE EXCEPTION USING ERRCODE='MUA08',MESSAGE='fixture invariant';
     END IF;
     IF k='pending' THEN RAISE EXCEPTION USING ERRCODE='MUA03',MESSAGE='pending global full';
     ELSE RAISE EXCEPTION USING ERRCODE='MUA05',MESSAGE='session global full'; END IF;
   END IF;
   INSERT INTO fixture_auth_private.scope_count AS c(kind,label,used) VALUES(k,s,1)
    ON CONFLICT(kind,label) DO UPDATE SET used=c.used+1 WHERE c.used<lim;
   IF NOT FOUND THEN
     IF k='pending' THEN RAISE EXCEPTION USING ERRCODE='MUA04',MESSAGE='pending synthetic source full';
     ELSE RAISE EXCEPTION USING ERRCODE='MUA06',MESSAGE='session account full'; END IF;
   END IF;
 ELSIF tg_op='DELETE' THEN
   s:=old.fixture_scope;
   UPDATE fixture_auth_private.global_count SET used=used-1 WHERE kind=k AND used>0;
   IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='MUA08',MESSAGE='fixture invariant'; END IF;
   SELECT used INTO existing FROM fixture_auth_private.scope_count WHERE kind=k AND label=s;
   IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='MUA08',MESSAGE='fixture invariant'; END IF;
   IF existing=1 THEN
     DELETE FROM fixture_auth_private.scope_count WHERE kind=k AND label=s;
   ELSE
     UPDATE fixture_auth_private.scope_count SET used=used-1 WHERE kind=k AND label=s;
   END IF;
 ELSE RAISE EXCEPTION USING ERRCODE='MUA08',MESSAGE='fixture invariant'; END IF;
 RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION fixture_auth_private.account_row() FROM PUBLIC,anon,authenticated,authenticator,service_role;
CREATE TRIGGER fixture_scoped_pending AFTER INSERT OR DELETE ON public.muel_admin_oauth_transactions FOR EACH ROW EXECUTE FUNCTION fixture_auth_private.account_row();
CREATE TRIGGER fixture_scoped_session AFTER INSERT OR DELETE ON public.muel_admin_sessions FOR EACH ROW EXECUTE FUNCTION fixture_auth_private.account_row();
-- Auth rows immutable within the fixture; maintenance must use authorized deletion.
CREATE TRIGGER fixture_pending_no_update BEFORE UPDATE ON public.muel_admin_oauth_transactions FOR EACH ROW EXECUTE FUNCTION fixture_auth_private.account_row();
CREATE TRIGGER fixture_session_no_update BEFORE UPDATE ON public.muel_admin_sessions FOR EACH ROW EXECUTE FUNCTION fixture_auth_private.account_row();
CREATE TRIGGER fixture_pending_no_truncate BEFORE TRUNCATE ON public.muel_admin_oauth_transactions FOR EACH STATEMENT EXECUTE FUNCTION fixture_auth_private.account_row();
CREATE TRIGGER fixture_session_no_truncate BEFORE TRUNCATE ON public.muel_admin_sessions FOR EACH STATEMENT EXECUTE FUNCTION fixture_auth_private.account_row();

-- Only server test role can use these narrow admission functions. Labels are
-- caller supplied synthetic inputs: actual trusted derivation is NOT implemented.
CREATE FUNCTION fixture_auth_api.admit_pending(h text,st text,body text,label text,expiry timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF label IS NULL OR label !~ '^fixture-[a-z0-9]{1,32}$' THEN
  RAISE EXCEPTION USING ERRCODE='MUA07',MESSAGE='invalid synthetic scope';
 END IF;
 IF octet_length(body)>4096 THEN
  RAISE EXCEPTION USING ERRCODE='MUA01',MESSAGE='pending byte limit';
 END IF;
 INSERT INTO public.muel_admin_oauth_transactions(handle_hash,state_hash,payload,expires_at,fixture_scope)
 VALUES(h,st,body,expiry,label) ON CONFLICT(handle_hash) DO NOTHING;
 RETURN FOUND;
END $$;
CREATE FUNCTION fixture_auth_api.admit_session(h text,body text,label text,expiry timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF label IS NULL OR label !~ '^fixture-[a-z0-9]{1,32}$' THEN
  RAISE EXCEPTION USING ERRCODE='MUA07',MESSAGE='invalid synthetic scope';
 END IF;
 IF octet_length(body)>8192 THEN
  RAISE EXCEPTION USING ERRCODE='MUA02',MESSAGE='session byte limit';
 END IF;
 INSERT INTO public.muel_admin_sessions(session_id_hash,payload,expires_at,fixture_scope)
 VALUES(h,body,expiry,label) ON CONFLICT(session_id_hash) DO NOTHING;
 RETURN FOUND;
END $$;
REVOKE EXECUTE ON FUNCTION fixture_auth_api.admit_pending(text,text,text,text,timestamptz),fixture_auth_api.admit_session(text,text,text,timestamptz)
 FROM PUBLIC,anon,authenticated,authenticator,service_role;
GRANT EXECUTE ON FUNCTION fixture_auth_api.admit_pending(text,text,text,text,timestamptz),fixture_auth_api.admit_session(text,text,text,timestamptz) TO service_role;
