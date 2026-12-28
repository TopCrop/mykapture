-- Access-rule tests. Made-up data only; run through run.sh.
CREATE SCHEMA t;
GRANT USAGE ON SCHEMA t TO anon, authenticated;
CREATE FUNCTION t.ok(pass boolean, label text) RETURNS void LANGUAGE plpgsql AS
  $$ BEGIN IF pass IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', label; END IF; END $$;
-- Runs a statement that must be refused: either an access error or no row touched.
CREATE FUNCTION t.refused(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
  BEGIN
    EXECUTE stmt;
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN;
  END;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: % (% rows changed)', label, n; END IF;
END $$;
CREATE FUNCTION t.sign_in(uid text) RETURNS void LANGUAGE sql AS
  $$ SELECT set_config('request.jwt.claim.sub', uid, false) $$;

-- ── Fixtures ──────────────────────────────────────────────
\set companyA '''aaaaaaaa-0000-0000-0000-000000000000'''
\set companyB '''bbbbbbbb-0000-0000-0000-000000000000'''
\set adminA   '''a0000000-0000-0000-0000-000000000001'''
\set managerA '''a0000000-0000-0000-0000-000000000002'''
\set repA     '''a0000000-0000-0000-0000-000000000003'''
\set rep2A    '''a0000000-0000-0000-0000-000000000004'''
\set adminB   '''b0000000-0000-0000-0000-000000000001'''
\set repB     '''b0000000-0000-0000-0000-000000000002'''
\set super    '''c0000000-0000-0000-0000-000000000001'''
\set loner    '''d0000000-0000-0000-0000-000000000001'''

INSERT INTO public.organizations (id, name, domain, status) VALUES
  (:companyA, 'Acme Test', 'acme.test', 'approved'),
  (:companyB, 'Globex Test', 'globex.test', 'approved');
INSERT INTO auth.users (id, email) VALUES
  (:adminA, 'admin@acme.test'), (:managerA, 'manager@acme.test'),
  (:repA, 'rep@acme.test'), (:rep2A, 'rep2@acme.test'),
  (:adminB, 'admin@globex.test'), (:repB, 'rep@globex.test'),
  (:super, 'super@platform.test'), (:loner, 'loner@nowhere.test');
UPDATE public.user_roles SET role = 'admin' WHERE user_id IN (:adminA, :adminB);
UPDATE public.user_roles SET role = 'manager' WHERE user_id = :managerA;
UPDATE public.user_roles SET role = 'super_admin' WHERE user_id = :super;
INSERT INTO storage.objects (bucket_id, name) VALUES
  ('voice-notes', :repA || '/one.webm'),
  ('voice-notes', :repB || '/two.webm'),
  ('voice-notes', :loner || '/three.webm');
INSERT INTO public.contact_submissions (name, email, reason) VALUES ('Made Up', 'x@example.test', 'hello');
INSERT INTO public.events (id, name, status, org_id)
  VALUES ('e0000000-0000-0000-0000-000000000001', 'Test Expo', 'active', :companyA);
INSERT INTO public.leads (id, name, email, phone, event_id, captured_by, org_id) VALUES
  ('f0000000-0000-0000-0000-000000000001', 'Made Up Lead', 'lead@example.test', '555',
   'e0000000-0000-0000-0000-000000000001', :repA, :companyA);

-- ── A company admin and roles ─────────────────────────────
SET ROLE authenticated;
SELECT t.sign_in(:adminA);
SELECT t.refused(format('UPDATE public.user_roles SET role = %L WHERE user_id = %L', 'super_admin', :adminA),
  'admin made themselves super admin');
SELECT t.refused(format('INSERT INTO public.user_roles (user_id, role) VALUES (%L, %L)', :adminA, 'super_admin'),
  'admin added a super admin role to themselves');
SELECT t.refused(format('UPDATE public.user_roles SET role = %L WHERE user_id = %L', 'super_admin', :repA),
  'admin made a colleague super admin');
SELECT t.ok((SELECT count(*) = 0 FROM public.user_roles WHERE user_id IN (:adminB, :repB, :super, :loner)),
  'admin can see roles outside their company');
SELECT t.ok((SELECT count(*) = 4 FROM public.user_roles), 'admin should see the four roles of their company');
SELECT t.refused(format('UPDATE public.user_roles SET role = %L WHERE user_id = %L', 'admin', :repB),
  'admin changed a role in another company');
SELECT t.refused(format('DELETE FROM public.user_roles WHERE user_id = %L', :repB),
  'admin removed a role in another company');
SELECT t.refused(format('INSERT INTO public.user_roles (user_id, role) VALUES (%L, %L)', :repB, 'admin'),
  'admin added a role in another company');
SELECT t.refused(format('DELETE FROM public.user_roles WHERE user_id = %L', :super),
  'admin removed a super admin');
DO $$ DECLARE n int; BEGIN
  UPDATE public.user_roles SET role = 'manager' WHERE user_id = 'a0000000-0000-0000-0000-000000000004';
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM t.ok(n = 1, 'admin can still change roles inside their company');
END $$;

SELECT t.sign_in(:super);
UPDATE public.user_roles SET role = 'super_admin' WHERE user_id = :rep2A;
SELECT t.ok((SELECT role = 'super_admin' FROM public.user_roles WHERE user_id = :rep2A), 'super admin can grant super_admin');
SELECT t.sign_in(:adminA);
SELECT t.refused(format('UPDATE public.user_roles SET role = %L WHERE user_id = %L', 'sales_rep', :rep2A),
  'admin demoted a super admin in their company');
SELECT t.refused(format('DELETE FROM public.user_roles WHERE user_id = %L', :rep2A),
  'admin removed a super admin role in their company');
SELECT t.sign_in(:super);
UPDATE public.user_roles SET role = 'sales_rep' WHERE user_id = :rep2A;
SELECT t.ok((SELECT role = 'sales_rep' FROM public.user_roles WHERE user_id = :rep2A), 'super admin can remove super_admin');

-- ── Voice notes ───────────────────────────────────────────
SELECT t.sign_in(:adminA);
SELECT t.ok((SELECT array_agg(name ORDER BY name) = ARRAY[:repA || '/one.webm'] FROM storage.objects),
  'admin reads voice notes from their own company only');
SELECT t.sign_in(:managerA);
SELECT t.ok((SELECT array_agg(name ORDER BY name) = ARRAY[:repA || '/one.webm'] FROM storage.objects),
  'manager reads voice notes from their own company only');
SELECT t.sign_in(:adminB);
SELECT t.ok((SELECT array_agg(name ORDER BY name) = ARRAY[:repB || '/two.webm'] FROM storage.objects),
  'the other admin cannot read this company''s voice notes');
SELECT t.sign_in(:repA);
SELECT t.ok((SELECT count(*) = 1 FROM storage.objects), 'rep still reads their own voice note');

-- ── Contact submissions ───────────────────────────────────
SELECT t.sign_in(:adminA);
SELECT t.ok((SELECT count(*) = 0 FROM public.contact_submissions), 'company admin read contact submissions');
SELECT t.sign_in(:super);
SELECT t.ok((SELECT count(*) = 1 FROM public.contact_submissions), 'super admin reads contact submissions');

-- ── Notifications ─────────────────────────────────────────
SELECT t.sign_in(:repA);
INSERT INTO public.notifications (user_id, message) VALUES (:rep2A, 'same company');
SELECT t.refused(format('INSERT INTO public.notifications (user_id, message) VALUES (%L, %L)', :repB, 'x'),
  'notification sent to another company');
SELECT t.refused(format('INSERT INTO public.notifications (user_id, message) VALUES (%L, %L)', :loner, 'x'),
  'notification sent to someone with no company');
SELECT t.sign_in(:loner);
SELECT t.refused(format('INSERT INTO public.notifications (user_id, message) VALUES (%L, %L)', :repA, 'x'),
  'someone with no company sent a notification');
RESET ROLE;
-- A database trigger may still notify anyone.
CREATE TABLE t.ping (id int);
GRANT INSERT ON t.ping TO authenticated;
CREATE FUNCTION t.notify_on_ping() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  INSERT INTO public.notifications (user_id, message) VALUES ('b0000000-0000-0000-0000-000000000002', 'from trigger');
  RETURN NEW;
END $$;
CREATE TRIGGER ping_notify AFTER INSERT ON t.ping FOR EACH ROW EXECUTE FUNCTION t.notify_on_ping();
SET ROLE authenticated;
SELECT t.sign_in(:repA);
INSERT INTO t.ping VALUES (1);
SELECT t.sign_in(:repB);
SELECT t.ok((SELECT count(*) = 1 FROM public.notifications WHERE message = 'from trigger'), 'trigger notification arrived');

-- ── Company domain and status ─────────────────────────────
SELECT t.sign_in(:adminA);
SELECT t.refused(format('UPDATE public.organizations SET domain = %L WHERE id = %L', 'evil.test', :companyA),
  'company admin changed the domain');
SELECT t.refused(format('UPDATE public.organizations SET status = %L WHERE id = %L', 'pending', :companyA),
  'company admin changed the status');
UPDATE public.organizations SET name = 'Acme Renamed', proxycurl_api_key = 'made-up' WHERE id = :companyA;
SELECT t.ok((SELECT name = 'Acme Renamed' FROM public.organizations WHERE id = :companyA), 'admin can still edit other details');
SELECT t.sign_in(:super);
UPDATE public.organizations SET domain = 'acme2.test', status = 'pending' WHERE id = :companyA;
SELECT t.ok((SELECT domain = 'acme2.test' AND status = 'pending' FROM public.organizations WHERE id = :companyA),
  'super admin can change domain and status');
UPDATE public.organizations SET domain = 'acme.test', status = 'approved' WHERE id = :companyA;

-- ── Duplicate check ───────────────────────────────────────
\set check 'public.check_duplicate_lead(''LEAD@example.test'', ''555'', ''e0000000-0000-0000-0000-000000000001'', '
SELECT t.sign_in(:repA);
SELECT t.ok((SELECT (r->>'is_duplicate')::boolean AND (r->>'is_own')::boolean
  FROM :check :repA) r), 'own duplicate found');
SELECT t.sign_in(:rep2A);
SELECT t.ok((SELECT (r->>'is_duplicate')::boolean AND NOT (r->>'is_own')::boolean
  FROM :check :repA) r), 'colleague duplicate found, and a spoofed user id does not make it "own"');
SELECT t.sign_in(:repB);
SELECT t.ok((SELECT NOT (r->>'is_duplicate')::boolean FROM :check :repA) r), 'another company''s lead was revealed');
RESET ROLE;
SELECT t.sign_in('');
SET ROLE anon;
DO $$ BEGIN
  PERFORM public.check_duplicate_lead('lead@example.test', '555', 'e0000000-0000-0000-0000-000000000001', NULL);
  RAISE EXCEPTION 'FAIL: duplicate check ran without sign-in';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;

-- ── Same lead sent twice ──────────────────────────────────
SET ROLE authenticated;
SELECT t.sign_in(:repA);
INSERT INTO public.leads (id, name, captured_by, org_id)
  VALUES ('f0000000-0000-0000-0000-000000000002', 'Retry Lead', :repA, :companyA);
DO $$ BEGIN
  INSERT INTO public.leads (id, name, captured_by, org_id) VALUES
    ('f0000000-0000-0000-0000-000000000002', 'Retry Lead',
     'a0000000-0000-0000-0000-000000000003', 'aaaaaaaa-0000-0000-0000-000000000000');
  RAISE EXCEPTION 'FAIL: the same lead was stored twice';
EXCEPTION WHEN unique_violation THEN NULL;
END $$;
SELECT t.ok((SELECT count(*) = 1 FROM public.leads WHERE name = 'Retry Lead'), 'exactly one lead');
RESET ROLE;
