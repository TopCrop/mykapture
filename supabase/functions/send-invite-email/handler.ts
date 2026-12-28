import { getCaller } from "../_shared/auth.ts";

// Invitation links are always built here, never taken from the request.
const APP_URL = "https://mykapture.lovable.app";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const caller = await getCaller(req);
    if (!caller) return json({ error: "Please sign in again." }, 401);
    const { user, client } = caller;

    // Everything below is read as the caller, so database access rules apply.
    const [{ data: roles }, { data: member }] = await Promise.all([
      client.from("user_roles").select("role").eq("user_id", user.id),
      client.from("org_members").select("org_id").eq("user_id", user.id).maybeSingle(),
    ]);
    const mayInvite = (roles ?? []).some((r: { role: string }) =>
      ["admin", "manager", "super_admin"].includes(r.role)
    );
    if (!mayInvite || !member?.org_id) {
      return json({ error: "Only an admin or manager can send invitations." }, 403);
    }

    // org_name and invite_url are still accepted from older screens, but ignored.
    const body = await req.json().catch(() => ({}));
    const requested = typeof body?.email === "string" ? body.email.trim() : "";
    if (!requested) return json({ error: "email is required" }, 400);

    const { data: invitations } = await client
      .from("invitations")
      .select("email")
      .eq("org_id", member.org_id)
      .eq("status", "pending")
      .gt("expires_at", new Date().toISOString())
      .in("email", [requested, requested.toLowerCase()])
      .limit(1);
    const email = invitations?.[0]?.email;
    if (!email) {
      return json({ error: "There is no pending invitation for this address in your company." }, 403);
    }

    const { data: org } = await client
      .from("organizations")
      .select("name")
      .eq("id", member.org_id)
      .single();
    if (!org?.name) return json({ error: "Company not found" }, 404);

    const orgName = org.name.replace(/[\r\n]+/g, " ");
    const htmlName = escapeHtml(orgName);
    const inviteUrl = `${APP_URL}/auth?invite=${member.org_id}`;

    const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
    if (!RESEND_API_KEY) {
      throw new Error("RESEND_API_KEY is not configured");
    }

    const htmlBody = `
      <div style="font-family: 'Space Grotesk', -apple-system, BlinkMacSystemFont, sans-serif; max-width: 520px; margin: 0 auto; padding: 40px 24px; background: #ffffff;">
        <div style="text-align: center; margin-bottom: 32px;">
          <h1 style="font-size: 24px; font-weight: 700; color: #1a1a2e; margin: 0;">Kapture</h1>
        </div>
        <div style="background: #f8fafb; border-radius: 12px; padding: 32px 24px; border: 1px solid #e8ecf0;">
          <h2 style="font-size: 20px; font-weight: 600; color: #1a1a2e; margin: 0 0 12px;">You're invited!</h2>
          <p style="font-size: 15px; color: #4a5568; line-height: 1.6; margin: 0 0 24px;">
            You've been invited to join <strong style="color: #1a1a2e;">${htmlName}</strong> on Kapture — the modern lead capture platform for B2B sales teams.
          </p>
          <a href="${inviteUrl}" style="display: inline-block; background: #1de8b5; color: #0a0c10; font-weight: 600; font-size: 15px; padding: 12px 28px; border-radius: 8px; text-decoration: none;">
            Accept Invitation
          </a>
          <p style="font-size: 13px; color: #8895a7; margin: 24px 0 0; line-height: 1.5;">
            This invitation expires in 7 days. If you didn't expect this email, you can safely ignore it.
          </p>
        </div>
        <p style="font-size: 12px; color: #a0aec0; text-align: center; margin-top: 24px;">
          Sent by Kapture · Lead Capture Platform
        </p>
      </div>
    `;

    const resendResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "Kapture <onboarding@resend.dev>",
        to: [email],
        subject: `You're invited to join ${orgName} on Kapture`,
        html: htmlBody,
      }),
    });

    const resendData = await resendResponse.json();

    if (!resendResponse.ok) {
      console.error("Resend API error:", resendResponse.status, JSON.stringify(resendData));
      throw new Error(`Resend API error [${resendResponse.status}]: ${JSON.stringify(resendData)}`);
    }

    return new Response(JSON.stringify({ success: true, id: resendData.id }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("send-invite-email error:", error);
    return new Response(JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
}
