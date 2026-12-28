import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { type FakeData, fakeBackend, post, PUBLIC_KEY, USER_TOKEN } from "../_shared/fake_backend.ts";
import { handler } from "./handler.ts";

// What the screens published today send.
const oldRequest = {
  email: "new@acme.test",
  org_name: "Somebody Else Ltd",
  invite_url: "https://evil.example/steal",
};

async function run(data: FakeData, token?: string) {
  const fake = fakeBackend(data);
  try {
    const res = await handler(post(oldRequest, token));
    await res.text();
    const mail = fake.calls.find((c) => c.url.hostname === "api.resend.com");
    return { status: res.status, calls: fake.calls, mail: mail && JSON.parse(mail.body) };
  } finally {
    fake.restore();
  }
}

const invited = [{ org_id: "org-a", email: "new@acme.test" }];

Deno.test("refuses a caller who is not signed in", async () => {
  const none = await run({ role: "admin", invitations: invited });
  assertEquals([none.status, none.calls.length], [401, 0]);
  const publicKeyOnly = await run({ role: "admin", invitations: invited }, PUBLIC_KEY);
  assertEquals([publicKeyOnly.status, publicKeyOnly.mail], [401, undefined]);
});

Deno.test("refuses a sales rep", async () => {
  const res = await run({ role: "sales_rep", invitations: invited }, USER_TOKEN);
  assertEquals([res.status, res.mail], [403, undefined]);
});

Deno.test("refuses an address invited only by another company", async () => {
  const res = await run(
    { role: "admin", invitations: [{ org_id: "org-b", email: "new@acme.test" }] },
    USER_TOKEN,
  );
  assertEquals([res.status, res.mail], [403, undefined]);
});

Deno.test("uses the stored company name and a server-built link", async () => {
  const res = await run({ role: "manager", invitations: invited }, USER_TOKEN);
  assertEquals(res.status, 200);
  assertEquals(res.mail.to, ["new@acme.test"]);
  assertEquals(res.mail.subject, "You're invited to join Acme <Test> on Kapture");
  assert(res.mail.html.includes('href="https://mykapture.lovable.app/auth?invite=org-a"'));
  assert(res.mail.html.includes("Acme &#60;Test&#62;"));
  assert(!res.mail.html.includes("evil.example") && !res.mail.html.includes("Somebody Else"));
});
