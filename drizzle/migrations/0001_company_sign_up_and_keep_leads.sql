-- Company sign-up, and keeping leads when a person is removed.
-- No rows are changed by this file. The screens already published keep working.

-- Already in the live database, but missing from the migration files.
ALTER TABLE public.organizations ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES auth.users(id);

-- 1. A signed-in person sets up the company for their own confirmed work email.
-- Done in one step on the server, because a new person can't yet see or join a company.
CREATE OR REPLACE FUNCTION public.create_company(_name text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid uuid := auth.uid();
  _domain text;
  _org public.organizations;
  _created boolean := false;
BEGIN
  SELECT lower(split_part(email, '@', 2)) INTO _domain
  FROM auth.users WHERE id = _uid AND email_confirmed_at IS NOT NULL;

  IF COALESCE(_domain, '') = '' THEN
    RAISE EXCEPTION 'Please confirm your email address first' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM org_members WHERE user_id = _uid) THEN
    RAISE EXCEPTION 'You already belong to a company' USING ERRCODE = '42501';
  END IF;
  -- Everyone sharing a domain joins the same company, so public mail services can't be one.
  IF _domain ~ '^(yahoo|ymail|outlook|hotmail|live|gmx|yandex|rediffmail)\.[a-z]{2,3}(\.[a-z]{2})?$'
     OR _domain IN ('gmail.com', 'googlemail.com', 'rocketmail.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com',
       'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'mail.com', 'mail.ru', 'zoho.com', 'zoho.in', 'zohomail.com',
       'zohomail.in', 'rediff.com', 'fastmail.com', 'hey.com', 'tutanota.com', 'mailinator.com', 'qq.com', '163.com', '126.com') THEN
    RAISE EXCEPTION 'Please sign up with your work email address' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO _org FROM organizations WHERE lower(domain) = _domain;
  IF NOT FOUND THEN
    IF length(btrim(COALESCE(_name, ''))) NOT BETWEEN 1 AND 120 THEN
      RAISE EXCEPTION 'Please enter your company name' USING ERRCODE = '22023';
    END IF;
    INSERT INTO organizations (name, domain, status, created_by)
    VALUES (btrim(_name), _domain, 'pending', _uid)
    ON CONFLICT (domain) DO NOTHING
    RETURNING * INTO _org;
    IF _org.id IS NULL THEN -- a colleague created it a moment ago
      SELECT * INTO _org FROM organizations WHERE domain = _domain;
    ELSE
      _created := true;
    END IF;
  END IF;

  IF _org.status NOT IN ('pending', 'approved') THEN
    RAISE EXCEPTION 'This company was not approved. Please contact support.' USING ERRCODE = '42501';
  END IF;

  INSERT INTO org_members (org_id, user_id) VALUES (_org.id, _uid);
  UPDATE profiles SET org_id = _org.id WHERE user_id = _uid;

  RETURN jsonb_build_object('org_id', _org.id, 'status', _org.status, 'created', _created);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.create_company(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_company(text) TO authenticated;

-- Companies are only created through the function above, so nobody can claim another company's domain.
DROP POLICY IF EXISTS "Authenticated users can create pending orgs" ON public.organizations;

-- 2. When a super admin approves a company, the person who set it up becomes its admin.
CREATE OR REPLACE FUNCTION public.make_founder_admin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE user_roles r SET role = 'admin'
  WHERE r.user_id = NEW.created_by
    AND r.role = 'sales_rep'
    AND NOT EXISTS (SELECT 1 FROM user_roles x WHERE x.user_id = r.user_id AND x.role <> 'sales_rep')
    AND EXISTS (SELECT 1 FROM org_members m WHERE m.user_id = r.user_id AND m.org_id = NEW.id);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS org_approved_make_founder_admin ON public.organizations;
CREATE TRIGGER org_approved_make_founder_admin
  AFTER UPDATE OF status ON public.organizations
  FOR EACH ROW
  WHEN (NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved')
  EXECUTE FUNCTION public.make_founder_admin();

-- 3. Removing a person hands their work to a colleague instead of deleting it.
-- Called only by the delete-user function, after it has checked who is asking.
CREATE OR REPLACE FUNCTION public.hand_over_work(_from uuid, _asked_by uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _org uuid := public.get_user_org_id(_from);
  _to uuid;
  _name text;
  _leads integer;
BEGIN
  -- The admin who asked takes over, or an admin of the same company when a super admin asked.
  SELECT m.user_id INTO _to
  FROM org_members m LEFT JOIN user_roles r ON r.user_id = m.user_id
  WHERE m.org_id = _org AND m.user_id <> _from
  ORDER BY (m.user_id = _asked_by) DESC, (r.role = 'admin') DESC NULLS LAST, (r.role = 'manager') DESC NULLS LAST, m.user_id
  LIMIT 1;
  _to := COALESCE(_to, _asked_by);
  IF _to IS NULL OR _to = _from THEN
    RAISE EXCEPTION 'Nobody can take over this person''s leads';
  END IF;

  SELECT COALESCE(NULLIF(btrim(display_name), ''), 'a removed user') INTO _name FROM profiles WHERE user_id = _from;

  UPDATE leads
  SET captured_by = _to,
      notes = concat_ws(E'\n\n', NULLIF(notes, ''),
        format('[Captured by %s, whose account was removed on %s]', COALESCE(_name, 'a removed user'), to_char(now(), 'DD Mon YYYY')))
  WHERE captured_by = _from;
  GET DIAGNOSTICS _leads = ROW_COUNT;

  UPDATE leads SET attention_to_user_id = NULL WHERE attention_to_user_id = _from;
  UPDATE follow_up_bookings SET booked_by = _to WHERE booked_by = _from;
  UPDATE events SET created_by = _to WHERE created_by = _from;
  UPDATE organizations SET created_by = NULL WHERE created_by = _from;
  UPDATE profiles SET manually_approved_by = NULL WHERE manually_approved_by = _from;

  RETURN jsonb_build_object('leads', _leads, 'to', _to);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.hand_over_work(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hand_over_work(uuid, uuid) TO service_role;

-- A person who still has leads can no longer be deleted from any other place either.
ALTER TABLE public.leads
  DROP CONSTRAINT leads_captured_by_fkey,
  ADD CONSTRAINT leads_captured_by_fkey FOREIGN KEY (captured_by)
    REFERENCES public.profiles(user_id) ON DELETE RESTRICT;
