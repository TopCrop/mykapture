-- Close access gaps. Access rules, functions and triggers only: no rows are inserted, updated or deleted.
-- Every change keeps working with the screens that are already published.

-- 1. Roles: company admins stay inside their company and can never touch super_admin.
DROP POLICY IF EXISTS "Admins can manage roles" ON public.user_roles;

CREATE POLICY "Super admins manage all roles" ON public.user_roles
  FOR ALL TO authenticated
  USING ((select public.is_super_admin((select auth.uid()))))
  WITH CHECK ((select public.is_super_admin((select auth.uid()))));

CREATE POLICY "Admins view roles in own company" ON public.user_roles
  FOR SELECT TO authenticated
  USING (
    (select public.has_role((select auth.uid()), 'admin'))
    AND public.get_user_org_id(user_id) = (select public.get_user_org_id((select auth.uid())))
  );

CREATE POLICY "Admins add roles in own company" ON public.user_roles
  FOR INSERT TO authenticated
  WITH CHECK (
    (select public.has_role((select auth.uid()), 'admin'))
    AND public.get_user_org_id(user_id) = (select public.get_user_org_id((select auth.uid())))
    AND role::text <> 'super_admin'
  );

CREATE POLICY "Admins change roles in own company" ON public.user_roles
  FOR UPDATE TO authenticated
  USING (
    (select public.has_role((select auth.uid()), 'admin'))
    AND public.get_user_org_id(user_id) = (select public.get_user_org_id((select auth.uid())))
    AND role::text <> 'super_admin'
  )
  WITH CHECK (
    (select public.has_role((select auth.uid()), 'admin'))
    AND public.get_user_org_id(user_id) = (select public.get_user_org_id((select auth.uid())))
    AND role::text <> 'super_admin'
  );

CREATE POLICY "Admins remove roles in own company" ON public.user_roles
  FOR DELETE TO authenticated
  USING (
    (select public.has_role((select auth.uid()), 'admin'))
    AND public.get_user_org_id(user_id) = (select public.get_user_org_id((select auth.uid())))
    AND role::text <> 'super_admin'
  );

-- 2. Voice notes: admins and managers hear only their own company's recordings.
DROP POLICY IF EXISTS "Admins and managers can read all voice notes" ON storage.objects;
CREATE POLICY "Admins and managers read own company voice notes" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'voice-notes'
    AND (
      (select public.has_role((select auth.uid()), 'admin'))
      OR (select public.has_role((select auth.uid()), 'manager'))
    )
    AND (storage.foldername(name))[1] IN (
      SELECT m.user_id::text FROM public.org_members m
      WHERE m.org_id = (select public.get_user_org_id((select auth.uid())))
    )
  );

-- 3. Contact form submissions: super admins only.
DROP POLICY IF EXISTS "Admins can view contact submissions" ON public.contact_submissions;
CREATE POLICY "Super admins view contact submissions" ON public.contact_submissions
  FOR SELECT TO authenticated
  USING ((select public.is_super_admin((select auth.uid()))));

-- 4. Notifications: only to people in the sender's own company.
-- Triggers that run as the table owner are not subject to this rule.
DROP POLICY IF EXISTS "authenticated users create notifications" ON public.notifications;
CREATE POLICY "Users notify people in own company" ON public.notifications
  FOR INSERT TO authenticated
  WITH CHECK (
    public.get_user_org_id(user_id) = (select public.get_user_org_id((select auth.uid())))
  );

-- 5. Company domain and status: super admins only.
CREATE OR REPLACE FUNCTION public.protect_org_domain_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF (NEW.domain IS DISTINCT FROM OLD.domain OR NEW.status IS DISTINCT FROM OLD.status)
     AND auth.uid() IS NOT NULL
     AND NOT public.is_super_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Only a super admin can change a company''s domain or status'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_org_domain_status ON public.organizations;
CREATE TRIGGER protect_org_domain_status
  BEFORE UPDATE ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION public.protect_org_domain_status();

-- 6. Duplicate check: signed-in callers, own company only.
-- Same signature as before so the published screens keep working;
-- _current_user_id is ignored in favour of the signed-in user.
CREATE OR REPLACE FUNCTION public.check_duplicate_lead(
  _email text,
  _phone text,
  _event_id uuid,
  _current_user_id uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (
      SELECT jsonb_build_object(
        'is_duplicate', true,
        'is_own', l.captured_by = auth.uid(),
        'lead_id', l.id,
        'lead_name', l.name,
        'captured_by_name', (
          SELECT p.display_name FROM public.profiles p WHERE p.user_id = l.captured_by LIMIT 1
        )
      )
      FROM public.leads l
      WHERE l.org_id = public.get_user_org_id(auth.uid())
        AND l.event_id = _event_id
        AND (
          (_email IS NOT NULL AND _email <> '' AND lower(l.email) = lower(_email))
          OR (_phone IS NOT NULL AND _phone <> '' AND l.phone = _phone)
        )
      LIMIT 1
    ),
    '{"is_duplicate": false}'::jsonb
  )
$$;

REVOKE EXECUTE ON FUNCTION public.check_duplicate_lead(text, text, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_duplicate_lead(text, text, uuid, uuid) TO authenticated, service_role;
