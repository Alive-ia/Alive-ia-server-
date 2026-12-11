CREATE TABLE IF NOT EXISTS private.bope_social_phone_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_hash text NOT NULL CHECK (phone_hash ~ '^[0-9a-f]{64}$'),
  username_hash text NOT NULL UNIQUE CHECK (username_hash ~ '^[0-9a-f]{64}$'),
  account_slot smallint NOT NULL CHECK (account_slot BETWEEN 1 AND 3),
  auth_user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  auth_email text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bope_social_phone_slot_unique UNIQUE (phone_hash, account_slot)
);

ALTER TABLE private.bope_social_phone_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.bope_social_phone_accounts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private.bope_social_phone_accounts TO service_role;
GRANT USAGE ON SCHEMA private TO service_role;

CREATE OR REPLACE FUNCTION public.bope_social_reserve_phone_account(
  p_phone_hash text,
  p_username_hash text,
  p_auth_user_id uuid,
  p_auth_email text
)
RETURNS smallint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, private, auth
AS $function$
DECLARE
  v_slot smallint;
  v_count integer;
BEGIN
  IF p_phone_hash IS NULL OR p_phone_hash !~ '^[0-9a-f]{64}$'
     OR p_username_hash IS NULL OR p_username_hash !~ '^[0-9a-f]{64}$'
     OR p_auth_user_id IS NULL
     OR p_auth_email IS NULL OR length(p_auth_email) > 254 THEN
    RAISE EXCEPTION 'Invalid BOPE account parameters';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_phone_hash, 0));

  IF EXISTS (
    SELECT 1 FROM private.bope_social_phone_accounts
    WHERE username_hash = p_username_hash
  ) THEN
    RAISE EXCEPTION 'BOPE username already exists';
  END IF;

  SELECT count(*) INTO v_count
  FROM private.bope_social_phone_accounts
  WHERE phone_hash = p_phone_hash;

  IF v_count >= 3 THEN
    RAISE EXCEPTION 'BOPE phone account limit reached';
  END IF;

  SELECT candidate::smallint INTO v_slot
  FROM generate_series(1, 3) AS candidate
  WHERE NOT EXISTS (
    SELECT 1 FROM private.bope_social_phone_accounts a
    WHERE a.phone_hash = p_phone_hash
      AND a.account_slot = candidate
  )
  ORDER BY candidate
  LIMIT 1;

  IF v_slot IS NULL THEN
    RAISE EXCEPTION 'BOPE phone account limit reached';
  END IF;

  INSERT INTO private.bope_social_phone_accounts
    (phone_hash, username_hash, account_slot, auth_user_id, auth_email)
  VALUES
    (p_phone_hash, p_username_hash, v_slot, p_auth_user_id, p_auth_email);

  RETURN v_slot;
END;
$function$;

CREATE OR REPLACE FUNCTION public.bope_social_find_phone_account(
  p_phone_hash text,
  p_username_hash text
)
RETURNS TABLE(auth_email text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, private
AS $function$
  SELECT a.auth_email
  FROM private.bope_social_phone_accounts AS a
  WHERE a.phone_hash = p_phone_hash
    AND a.username_hash = p_username_hash
  LIMIT 1;
$function$;

REVOKE ALL ON FUNCTION public.bope_social_reserve_phone_account(text, text, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.bope_social_find_phone_account(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bope_social_reserve_phone_account(text, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.bope_social_find_phone_account(text, text) TO service_role;
