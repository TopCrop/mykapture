-- Present in the live database but in none of the files under supabase/migrations.
CREATE POLICY "Admins can update their own org"
  ON public.organizations FOR UPDATE TO authenticated
  USING (id = public.get_user_org_id(auth.uid()) AND public.has_role(auth.uid(), 'admin'))
  WITH CHECK (id = public.get_user_org_id(auth.uid()) AND public.has_role(auth.uid(), 'admin'));
