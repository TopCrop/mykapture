import { createClient } from "npm:@supabase/supabase-js@2";

/**
 * Whether scan-business-card and transcribe-voice require a signed-in company member.
 * Stays false until the screens that send the user's token are published, because the
 * screens published today call both functions with the public key.
 */
export const REQUIRE_SIGN_IN = false;

/** The signed-in caller and a client that acts as them, or null. The public key is not a user. */
export async function getCaller(req: Request) {
  const header = req.headers.get("Authorization") ?? "";
  if (!header.startsWith("Bearer ")) return null;
  const client = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    {
      global: { headers: { Authorization: header } },
      auth: { persistSession: false, autoRefreshToken: false },
    },
  );
  const { data, error } = await client.auth.getUser(header.slice("Bearer ".length));
  if (error || !data?.user) return null;
  return { user: data.user, client };
}

/** Null when the caller is signed in and belongs to a company, otherwise why not. */
export async function refusalForNonMember(
  req: Request,
): Promise<{ status: 401 | 403; error: string } | null> {
  const caller = await getCaller(req);
  if (!caller) return { status: 401, error: "Please sign in again." };
  const { data } = await caller.client
    .from("org_members")
    .select("org_id")
    .eq("user_id", caller.user.id)
    .maybeSingle();
  if (!data?.org_id) return { status: 403, error: "Your account is not part of a company." };
  return null;
}
