import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { refusalForNonMember } from "./auth.ts";
import { fakeBackend, post, PUBLIC_KEY, USER_TOKEN } from "./fake_backend.ts";

// The check scan-business-card and transcribe-voice will apply once REQUIRE_SIGN_IN is on.
Deno.test("only a signed-in company member passes", async () => {
  let fake = fakeBackend();
  try {
    assertEquals((await refusalForNonMember(post({}, PUBLIC_KEY)))?.status, 401);
    assertEquals(await refusalForNonMember(post({}, USER_TOKEN)), null);
    fake.restore();
    fake = fakeBackend({ orgId: null });
    assertEquals((await refusalForNonMember(post({}, USER_TOKEN)))?.status, 403);
  } finally {
    fake.restore();
  }
});
