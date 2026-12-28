// Test helper: replaces fetch with a made-up backend, so tests send no email and reach no network.
export interface Fake {
  calls: { url: URL; body: string }[];
  restore: () => void;
}

export interface FakeData {
  role?: "admin" | "manager" | "sales_rep";
  orgId?: string | null;
  invitations?: { org_id: string; email: string }[];
  visibleLead?: Record<string, unknown> | null;
}

export const USER_TOKEN = "made-up-user-token";
export const PUBLIC_KEY = "made-up-public-key";

export function fakeBackend(data: FakeData = {}): Fake {
  Deno.env.set("SUPABASE_URL", "http://backend.test");
  Deno.env.set("SUPABASE_ANON_KEY", PUBLIC_KEY);
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "made-up-service-key");
  Deno.env.set("LOVABLE_API_KEY", "made-up-ai-key");
  Deno.env.set("RESEND_API_KEY", "made-up-mail-key");

  const real = globalThis.fetch;
  const calls: Fake["calls"] = [];
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    calls.push({ url, body: request.method === "GET" ? "" : await request.text() });

    if (url.hostname === "api.resend.com") return reply({ id: "fake-mail" });
    if (url.pathname === "/auth/v1/user") {
      return request.headers.get("Authorization") === `Bearer ${USER_TOKEN}`
        ? reply({ id: "user-1", aud: "authenticated", email: "someone@acme.test" })
        : reply({ message: "invalid token" }, 401);
    }
    const orgId = data.orgId === undefined ? "org-a" : data.orgId;
    switch (url.pathname) {
      case "/rest/v1/user_roles":
        return reply([{ role: data.role ?? "sales_rep" }]);
      case "/rest/v1/org_members":
        return reply(orgId ? [{ org_id: orgId }] : []);
      case "/rest/v1/invitations": {
        const wanted = url.searchParams.get("org_id");
        return reply((data.invitations ?? []).filter((i) =>
          wanted === `eq.${i.org_id}` && url.searchParams.get("email")?.includes(i.email)
        ));
      }
      case "/rest/v1/organizations":
        return reply({ name: "Acme <Test>" });
      case "/rest/v1/leads":
        return data.visibleLead ? reply(data.visibleLead) : reply({ message: "no rows" }, 406);
      default:
        return reply({ message: `unexpected call ${url}` }, 500);
    }
  }) as typeof fetch;

  return { calls, restore: () => { globalThis.fetch = real; } };
}

export const post = (body: unknown, token?: string) =>
  new Request("http://functions.test/fn", {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  });
