import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A made-up server: it stores leads by ID, like the real table's primary key.
const server = vi.hoisted(() => ({
  insert: vi.fn<(row: any) => Promise<{ error: any }>>(),
  leads: new Map<string, any>(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: { user: { id: "rep-1" } } } }) },
    from: () => ({ insert: (row: any) => ({ abortSignal: () => server.insert(row) }) }),
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import {
  getFailedLeads, getOfflineQueue, getQueuedLeadsCount, queueLeadOffline,
  syncOfflineQueue, UPLOAD_TIMEOUT_MS,
} from "./offlineQueue";

const who = { orgId: "org-1", userId: "rep-1" };
const lead = (n: number) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  name: `Made Up ${n}`,
  captured_by: "rep-1",
});
const store = async (row: any) => {
  if (server.leads.has(row.id)) return { error: { code: "23505", message: "duplicate key" } };
  server.leads.set(row.id, row);
  return { error: null };
};
const waiting = async () => (await getOfflineQueue("rep-1")).map((l) => l.name);

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  localStorage.clear();
  server.leads.clear();
  server.insert.mockReset().mockImplementation(store);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("waiting leads", () => {
  it("keeps a lead saved while a sync is running", async () => {
    await queueLeadOffline(lead(1), who);
    server.insert.mockImplementationOnce(async (row) => {
      await queueLeadOffline(lead(2), who); // the rep saves another mid-upload
      return store(row);
    });
    await syncOfflineQueue();
    expect(await waiting()).toEqual(["Made Up 2"]);
    await syncOfflineQueue();
    expect([...server.leads.values()].map((l) => l.name)).toEqual(["Made Up 1", "Made Up 2"]);
  });

  it("removes only the lead the server confirmed", async () => {
    await queueLeadOffline(lead(1), who);
    await queueLeadOffline(lead(2), who);
    server.insert.mockImplementation(async (row) =>
      row.name === "Made Up 1" ? { error: { message: "Failed to fetch" } } : store(row)
    );
    await syncOfflineQueue();
    expect(await waiting()).toEqual(["Made Up 1"]);
  });

  it("moves old waiting and failed leads without losing any", async () => {
    const old = (n: number, extra = {}) => ({ ...lead(n), org_id: "org-1", notes: `note ${n}`, ...extra });
    localStorage.setItem("kapture_offline_leads_rep-1", JSON.stringify([old(1), old(2)]));
    localStorage.setItem("kapture_offline_leads", JSON.stringify([old(3, { id: "1700000000-abc" })]));
    localStorage.setItem("kapture_failed_leads_rep-1", JSON.stringify([old(4, { _error: "event closed" })]));

    expect(await getQueuedLeadsCount("rep-1")).toBe(3);
    const queue = await getOfflineQueue("rep-1");
    expect(queue.map((l) => l.notes).sort()).toEqual(["note 1", "note 2", "note 3"]);
    expect(queue.find((l) => l.name === "Made Up 3")!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await getFailedLeads("rep-1")).toMatchObject([{ name: "Made Up 4", _error: "event closed" }]);
    expect(localStorage.length).toBe(0);
  });

  it("leaves the old list alone if the new storage cannot take it", async () => {
    const list = JSON.stringify([{ ...lead(1), org_id: "org-1" }]);
    localStorage.setItem("kapture_offline_leads_rep-1", list);
    vi.spyOn(indexedDB, "open").mockImplementation(() => { throw new Error("storage full"); });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(getQueuedLeadsCount("rep-1")).rejects.toThrow();
    expect(localStorage.getItem("kapture_offline_leads_rep-1")).toBe(list);
  });

  it("creates one lead when the same lead is sent twice", async () => {
    await queueLeadOffline(lead(1), who);
    await queueLeadOffline(lead(1), who);
    // The server stores it but the reply is lost, so the phone tries again.
    server.insert.mockImplementationOnce(async (row) => {
      await store(row);
      return { error: { message: "Failed to fetch" } };
    });
    await syncOfflineQueue();
    expect(await waiting()).toEqual(["Made Up 1"]);
    await syncOfflineQueue();
    expect(server.insert.mock.calls.map(([row]) => row.id)).toEqual([lead(1).id, lead(1).id]);
    expect(server.leads.size).toBe(1);
    expect(await waiting()).toEqual([]);
  });

  it("gives up on a stuck upload after 15 seconds and sends the rest", async () => {
    expect(UPLOAD_TIMEOUT_MS).toBe(15_000);
    await queueLeadOffline(lead(1), who);
    await new Promise((r) => setTimeout(r, 2));
    await queueLeadOffline(lead(2), who);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let stuck = false;
    server.insert.mockImplementationOnce(() => { stuck = true; return new Promise(() => {}); });
    const sync = syncOfflineQueue();
    await vi.waitFor(() => expect(stuck).toBe(true));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await sync).toEqual({ synced: 1, failed: 1 });
    expect(await waiting()).toEqual(["Made Up 1"]);
  });

  it("reports a failure when the phone cannot save the lead", async () => {
    vi.spyOn(indexedDB, "open").mockImplementation(() => { throw new Error("storage full"); });
    await expect(queueLeadOffline(lead(1), who)).rejects.toThrow("storage full");
  });
});
