import { afterEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  getSession: vi.fn(async () => ({ data: { session: { access_token: "old-token" } } })),
  refreshSession: vi.fn(),
}));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { auth } }));

import { callFunction } from "./callFunction";

const answer = (...statuses: number[]) => {
  const fetch = vi.fn();
  statuses.forEach((status) => fetch.mockResolvedValueOnce(new Response("{}", { status })));
  vi.stubGlobal("fetch", fetch);
  return () => fetch.mock.calls.map(([, init]) => init.headers.Authorization);
};

afterEach(() => vi.unstubAllGlobals());

describe("calling a backend function", () => {
  it("refreshes an expired sign-in and tries once more", async () => {
    const sent = answer(401, 200);
    auth.refreshSession.mockResolvedValueOnce({ data: { session: { access_token: "new-token" } } });
    expect((await callFunction("scan-business-card", {})).status).toBe(200);
    expect(sent()).toEqual(["Bearer old-token", "Bearer new-token"]);
  });

  it("stops after one retry", async () => {
    const sent = answer(401, 401);
    auth.refreshSession.mockResolvedValueOnce({ data: { session: { access_token: "new-token" } } });
    const onSignInExpired = vi.fn();
    const onSignInRestored = vi.fn();
    const res = await callFunction("scan-business-card", {}, { onSignInExpired, onSignInRestored });
    expect([res.status, sent().length]).toEqual([401, 2]);
    expect(onSignInExpired).toHaveBeenCalledOnce();
    expect(onSignInRestored).not.toHaveBeenCalled();
  });
});
