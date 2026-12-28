import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fakeBackend, post, PUBLIC_KEY, USER_TOKEN } from "../_shared/fake_backend.ts";
import { handler } from "./handler.ts";

Deno.test("refuses a caller who is not signed in", async () => {
  const fake = fakeBackend();
  try {
    const none = await handler(post({ leadId: "lead-1" }));
    assertEquals(none.status, 401);
    assertEquals(fake.calls.length, 0);

    const publicKeyOnly = await handler(post({ leadId: "lead-1" }, PUBLIC_KEY));
    assertEquals(publicKeyOnly.status, 401);
    assertEquals(fake.calls.map((c) => c.url.pathname), ["/auth/v1/user"]);
    await none.text();
    await publicKeyOnly.text();
  } finally {
    fake.restore();
  }
});

Deno.test("refuses a lead the signed-in user may not see", async () => {
  const fake = fakeBackend({ visibleLead: null });
  try {
    const res = await handler(post({ leadId: "someone-elses" }, USER_TOKEN));
    assertEquals(res.status, 404);
    await res.text();
    // Nothing is written by the AI and nothing is marked as sent.
    assertEquals(fake.calls.map((c) => c.url.pathname), ["/auth/v1/user", "/rest/v1/leads"]);
  } finally {
    fake.restore();
  }
});
