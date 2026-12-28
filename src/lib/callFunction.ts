import { supabase } from "@/integrations/supabase/client";

interface Options {
  signal?: AbortSignal;
  /** Called before the sign-in is refreshed, which can sign the user out if it fails. */
  onSignInExpired?: () => void;
  /** Called when the retry after a refresh got through. */
  onSignInRestored?: () => void;
}

/**
 * Calls a backend function as the signed-in user. If the sign-in has expired,
 * refreshes it and tries once more.
 */
export async function callFunction(name: string, body: unknown, options: Options = {}): Promise<Response> {
  const publicKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  const payload = JSON.stringify(body);
  const send = (token?: string) =>
    fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: publicKey,
        Authorization: `Bearer ${token ?? publicKey}`,
      },
      body: payload,
      signal: options.signal,
    });

  const { data } = await supabase.auth.getSession();
  const response = await send(data.session?.access_token);
  if (response.status !== 401) return response;

  options.onSignInExpired?.();
  const { data: refreshed } = await supabase.auth.refreshSession();
  if (!refreshed.session) return response;
  const retry = await send(refreshed.session.access_token);
  if (retry.status !== 401) options.onSignInRestored?.();
  return retry;
}
