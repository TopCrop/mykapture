# Architecture decisions

- Leads waiting to upload are one IndexedDB record each, removed only after the server confirms that lead's ID; rewriting a whole list loses leads saved mid-sync.
- Lead IDs are created on the device and reused on every retry, so the primary key rejects duplicates.
- Backend functions are called through `src/lib/callFunction.ts` when using `fetch`; it sends the user's token and retries once after a refresh.
- Access rules are tested by `supabase/tests/run.sh` against a throwaway Postgres (new files in `drizzle/migrations` are picked up); the live database is never a test target.
