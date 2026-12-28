import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { toast } from "sonner";
import { callFunction } from "@/lib/callFunction";

type LeadInsert = Database["public"]["Tables"]["leads"]["Insert"];

const LEGACY_QUEUE_KEY = "kapture_offline_leads";
const LEGACY_VOICE_QUEUE_KEY = "kapture_offline_voice_notes";

// Where earlier versions kept waiting leads. Only read now, to move them into IndexedDB.
const oldQueueKeyFor = (userId: string) => `kapture_offline_leads_${userId}`;
const oldFailedKeyFor = (userId: string) => `kapture_failed_leads_${userId}`;

export const UPLOAD_TIMEOUT_MS = 15_000;

type QueuedLead = LeadInsert & { id: string; org_id: string; _queuedAt?: string; _userId?: string };

interface LeadRecord {
  id: string;
  userId: string;
  status: "pending" | "failed";
  lead: QueuedLead;
  queuedAt: string;
  error?: string;
  failedAt?: string;
}

let isSyncing = false;
let pollInterval: ReturnType<typeof setInterval> | null = null;

export const QUEUE_EVENT = "kapture:queue-changed";
function emitQueueChanged() {
  try {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(QUEUE_EVENT));
    }
  } catch {}
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A lead's permanent ID, made on the phone and reused for every upload attempt. */
export function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (Number(c) ^ (Math.floor(Math.random() * 256) & (15 >> (Number(c) / 4)))).toString(16)
  );
}

// ── IndexedDB (leads are stored one record each) ──

const IDB_NAME = "kapture_offline";
const IDB_VERSION = 2;
const IDB_STORE = "voice_notes";
const LEAD_STORE = "leads";

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(LEAD_STORE)) {
        db.createObjectStore(LEAD_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("Phone storage is busy in another tab"));
  });
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Runs `work` in one transaction and resolves only once the phone has committed it. */
async function withLeadStore<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => T
): Promise<T> {
  const db = await openDB();
  try {
    const tx = db.transaction(LEAD_STORE, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("Phone storage write was cancelled"));
    });
    const result = work(tx.objectStore(LEAD_STORE));
    await done;
    return result;
  } finally {
    db.close();
  }
}

async function readRecords(): Promise<LeadRecord[]> {
  const request = await withLeadStore("readonly", (store) => store.getAll() as IDBRequest<LeadRecord[]>);
  return request.result.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
}

const putRecord = (record: LeadRecord) =>
  withLeadStore("readwrite", (store) => void store.put(record));

const deleteRecord = (id: string) =>
  withLeadStore("readwrite", (store) => void store.delete(id));

// ── Moving leads out of the old localStorage lists ──

function readOldList(key: string): any[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return []; // unreadable data is left where it is
  }
}

async function moveOldList(key: string, userId: string, status: LeadRecord["status"]) {
  let items = readOldList(key);
  if (items.length === 0) return;

  // Give every lead its permanent ID before copying, so a move that is
  // interrupted and repeated cannot create a second copy.
  if (items.some((item) => !UUID_PATTERN.test(item.id))) {
    items = items.map((item) => (UUID_PATTERN.test(item.id) ? item : { ...item, id: newId() }));
    localStorage.setItem(key, JSON.stringify(items));
  }

  await withLeadStore("readwrite", (store) => {
    for (const item of items) {
      const { _error, _failedAt, ...lead } = item;
      const existing = store.get(item.id);
      existing.onsuccess = () => {
        if (existing.result) return;
        store.add({
          id: item.id,
          userId,
          status,
          lead,
          queuedAt: item._queuedAt ?? new Date().toISOString(),
          error: _error,
          failedAt: _failedAt,
        } satisfies LeadRecord);
      };
    }
  });

  // Remove only what was copied; anything added meanwhile stays for next time.
  const moved = new Set(items.map((item) => item.id));
  const left = readOldList(key).filter((item) => !moved.has(item.id));
  if (left.length) localStorage.setItem(key, JSON.stringify(left));
  else localStorage.removeItem(key);
}

export async function migrateOldQueues(userId: string): Promise<void> {
  try {
    await moveOldList(oldQueueKeyFor(userId), userId, "pending");
    await moveOldList(LEGACY_QUEUE_KEY, userId, "pending");
    await moveOldList(oldFailedKeyFor(userId), userId, "failed");
  } catch (error) {
    // The old lists are only cleared after a successful copy, so nothing is lost.
    console.error("Could not move waiting leads yet:", error);
  }
}

// ── Lead queue ──

/** Rejects if the phone could not store the lead; the caller must then keep the form open. */
export async function queueLeadOffline(
  lead: LeadInsert,
  opts: { orgId: string; userId: string }
): Promise<void> {
  const id = lead.id || newId();
  const queuedAt = new Date().toISOString();
  await putRecord({
    id,
    userId: opts.userId,
    status: "pending",
    queuedAt,
    lead: { ...lead, id, org_id: opts.orgId, _queuedAt: queuedAt, _userId: opts.userId },
  });
  emitQueueChanged();
}

async function recordsFor(userId: string, status: LeadRecord["status"]): Promise<LeadRecord[]> {
  await migrateOldQueues(userId);
  return (await readRecords()).filter((r) => r.userId === userId && r.status === status);
}

export async function getOfflineQueue(userId: string): Promise<QueuedLead[]> {
  return (await recordsFor(userId, "pending")).map((r) => r.lead);
}

export async function getQueuedLeadsCount(userId: string): Promise<number> {
  const stored = (await recordsFor(userId, "pending")).length;
  // Anything that could not be moved yet is still waiting too.
  return stored + readOldList(oldQueueKeyFor(userId)).length + readOldList(LEGACY_QUEUE_KEY).length;
}

/** Leads and voice notes of this person that are only on this phone. */
export async function countWaiting(userId: string): Promise<number> {
  const notes = (await getAllVoiceNotes()).filter((note) => note.userId === userId);
  return (await getQueuedLeadsCount(userId)) + (await recordsFor(userId, "failed")).length + notes.length;
}

export interface FailedLead {
  id: string;
  name?: string | null;
  company?: string | null;
  _error?: string;
  _failedAt?: string;
  [k: string]: any;
}

export async function getFailedLeads(userId: string): Promise<FailedLead[]> {
  return (await recordsFor(userId, "failed")).map((r) => ({
    ...r.lead,
    _error: r.error,
    _failedAt: r.failedAt,
  }));
}

export async function retryFailedLead(userId: string, id: string): Promise<void> {
  const record = (await recordsFor(userId, "failed")).find((r) => r.id === id);
  if (!record) return;
  const { error, failedAt, ...rest } = record;
  await putRecord({ ...rest, status: "pending" });
  emitQueueChanged();
}

export async function discardFailedLead(userId: string, id: string): Promise<void> {
  const record = (await recordsFor(userId, "failed")).find((r) => r.id === id);
  if (!record) return;
  await deleteRecord(id);
  emitQueueChanged();
}

function isUniqueViolation(err: any) {
  return err?.code === "23505";
}
function isRlsError(err: any) {
  return (
    err?.code === "42501" ||
    (typeof err?.message === "string" &&
      err.message.toLowerCase().includes("row-level security"))
  );
}

/** One upload with a hard time limit. Returns null once the server has the lead. */
async function uploadLead(lead: QueuedLead): Promise<any> {
  const { _queuedAt, _userId, ...payload } = lead;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<{ error: unknown }>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ error: new Error("Upload timed out") });
    }, UPLOAD_TIMEOUT_MS);
  });
  try {
    const { error } = await Promise.race([
      supabase.from("leads").insert(payload as any).abortSignal(controller.signal),
      timedOut,
    ]);
    return error;
  } catch (error) {
    return error;
  } finally {
    clearTimeout(timer!);
  }
}

export async function syncOfflineQueue(): Promise<{ synced: number; failed: number }> {
  if (isSyncing) return { synced: 0, failed: 0 };
  isSyncing = true;
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const session = sessionData?.session;
    if (!session) return { synced: 0, failed: 0 };

    const queue = await recordsFor(session.user.id, "pending");
    if (queue.length === 0) return { synced: 0, failed: 0 };

    let synced = 0;
    let failed = 0;
    let permanentFailures = 0;

    // Each lead is updated on its own, so leads saved while this runs are untouched.
    for (const record of queue) {
      const error = await uploadLead(record.lead);
      if (!error || isUniqueViolation(error)) {
        // A duplicate ID means the server already has this lead.
        await deleteRecord(record.id);
        synced++;
      } else if (isRlsError(error)) {
        // Refused because the person signed out meanwhile: leave it waiting for them.
        const { data: now } = await supabase.auth.getSession();
        if (now?.session?.user.id !== session.user.id) break;
        permanentFailures++;
        await putRecord({ ...record, status: "failed", error: error.message, failedAt: new Date().toISOString() });
      } else {
        failed++;
      }
    }

    if (permanentFailures > 0) {
      toast.error(
        `${permanentFailures} lead${permanentFailures !== 1 ? "s" : ""} couldn't sync (event may be closed). Check Leads > Pending.`
      );
    }
    if (synced > 0) toast.success(`${synced} offline lead${synced !== 1 ? "s" : ""} synced`);
    if (failed > 0) toast.warning(`${failed} lead${failed !== 1 ? "s" : ""} couldn't sync — will retry on next reconnect`);

    return { synced, failed: failed + permanentFailures };
  } finally {
    isSyncing = false;
    emitQueueChanged();
  }
}

// ── Voice note offline queue (IndexedDB, stores Blobs) ──

export interface QueuedVoiceNote {
  id: string;
  leadClientId: string;
  userId: string;
  blob: Blob;
  createdAt: string;
}

/** The recording's kind ("webm" or "mp4"), used for its file name and for transcription. */
export const audioFormat = (blob: Blob) => (blob.type.includes("mp4") ? "mp4" : "webm");

/** Each recording has its own file, so sending it twice can never replace another one. */
export const voiceNotePath = (userId: string, leadClientId: string, noteId: string, blob: Blob) =>
  `${userId}/${leadClientId}-${noteId}.${audioFormat(blob)}`;

export const wasAlreadyUploaded = (error: any) =>
  String(error?.statusCode ?? error?.status) === "409" || error?.error === "Duplicate";

export async function queueVoiceNoteOffline(
  blob: Blob,
  userId: string,
  leadClientId: string,
  id: string = newId()
): Promise<string> {
  const db = await openDB();
  const record: QueuedVoiceNote = {
    id,
    leadClientId,
    userId,
    blob,
    createdAt: new Date().toISOString(),
  };
  const tx = db.transaction(IDB_STORE, "readwrite");
  tx.objectStore(IDB_STORE).put(record);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  // Best-effort: clear any legacy localStorage queue to free space
  try { localStorage.removeItem(LEGACY_VOICE_QUEUE_KEY); } catch {}
  return id;
}

async function getAllVoiceNotes(): Promise<QueuedVoiceNote[]> {
  try {
    const db = await openDB();
    const tx = db.transaction(IDB_STORE, "readonly");
    const all = await idbReq(tx.objectStore(IDB_STORE).getAll() as IDBRequest<QueuedVoiceNote[]>);
    db.close();
    return all || [];
  } catch {
    return [];
  }
}

async function deleteVoiceNote(id: string): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(IDB_STORE, "readwrite");
  tx.objectStore(IDB_STORE).delete(id);
  await new Promise<void>((resolve) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
  db.close();
}

function blobToBase64Async(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function syncOfflineVoiceNotes(): Promise<{ synced: number; failed: number }> {
  const { data: sessionData } = await supabase.auth.getSession();
  const userId = sessionData?.session?.user.id;
  // On a shared phone, only the person who recorded a note can upload it.
  const notes = (await getAllVoiceNotes()).filter((note) => note.userId === userId);
  if (notes.length === 0) return { synced: 0, failed: 0 };

  let synced = 0;
  let failed = 0;

  for (const note of notes) {
    try {
      // Verify the lead row exists; if not, skip and retry next pass.
      const { data: leadRow, error: leadErr } = await supabase
        .from("leads")
        .select("id")
        .eq("id", note.leadClientId)
        .maybeSingle();
      if (leadErr || !leadRow) {
        failed++;
        continue;
      }

      const fileName = voiceNotePath(note.userId, note.leadClientId, note.id, note.blob);
      const { error: upErr } = await supabase.storage
        .from("voice-notes")
        .upload(fileName, note.blob, { contentType: note.blob.type || "audio/webm" });
      if (upErr && !wasAlreadyUploaded(upErr)) {
        failed++;
        continue;
      }

      const { data: signed } = await supabase.storage
        .from("voice-notes")
        .createSignedUrl(fileName, 60 * 60 * 24 * 365);
      const signedUrl = signed?.signedUrl || fileName;

      const { error: updErr } = await supabase
        .from("leads")
        .update({ voice_note_url: signedUrl } as any)
        .eq("id", note.leadClientId);
      if (updErr) {
        failed++;
        continue;
      }

      // Transcribe (best-effort — don't block deletion if it fails)
      try {
        const audioBase64 = await blobToBase64Async(note.blob);
        const response = await callFunction("transcribe-voice", { audioBase64, format: audioFormat(note.blob) });
        if (response.ok) {
          const result = await response.json();
          if (result?.transcription) {
            await supabase
              .from("leads")
              .update({ transcription: result.transcription } as any)
              .eq("id", note.leadClientId);
          }
        }
      } catch {
        // ignore — voice_note_url already saved; transcription can be retried manually
      }

      await deleteVoiceNote(note.id);
      synced++;
    } catch {
      failed++;
    }
  }

  return { synced, failed };
}

// ── Auto-sync triggers ──

async function hasAnyQueuedLeads(): Promise<boolean> {
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && (k === LEGACY_QUEUE_KEY || k.startsWith("kapture_offline_leads_"))) {
      if (readOldList(k).length > 0) return true;
    }
  }
  try {
    return (await readRecords()).some((r) => r.status === "pending");
  } catch {
    return false;
  }
}

export function initOfflineSync(onSync?: (result: { synced: number; failed: number }) => void) {
  const run = async () => {
    // Leads MUST sync first so voice notes can attach to existing lead rows
    const leadResult = await syncOfflineQueue();
    const voiceResult = await syncOfflineVoiceNotes();
    const combined = {
      synced: leadResult.synced + voiceResult.synced,
      failed: leadResult.failed + voiceResult.failed,
    };
    if (combined.synced > 0 || combined.failed > 0) onSync?.(combined);

    const voiceRemaining = (await getAllVoiceNotes()).length > 0;
    if ((await hasAnyQueuedLeads()) || voiceRemaining) {
      if (!pollInterval) {
        pollInterval = setInterval(run, 60_000);
      }
    } else if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  };

  const onOnline = () => run();
  const onVisibility = () => {
    if (document.visibilityState === "visible") run();
  };

  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisibility);

  const startupTimer = setTimeout(run, 3000);

  return () => {
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisibility);
    clearTimeout(startupTimer);
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  };
}
