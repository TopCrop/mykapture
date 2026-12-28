import { createContext, useContext, useEffect, useRef, useState, ReactNode } from "react";
import { User, Session } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { useQueryClient } from "@tanstack/react-query";
import { countWaiting } from "@/lib/offlineQueue";

export type AppRole = "admin" | "sales_rep" | "manager" | "super_admin";

interface AuthContextType {
  user: User | null;
  session: Session | null;
  loading: boolean;
  userRole: AppRole | null;
  isAdmin: boolean;
  isManager: boolean;
  isSalesRep: boolean;
  isSuperAdmin: boolean;
  isPasswordRecovery: boolean;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  session: null,
  loading: true,
  userRole: null,
  isAdmin: false,
  isManager: false,
  isSalesRep: false,
  isSuperAdmin: false,
  isPasswordRecovery: false,
  signOut: async () => {},
});

export const useAuth = () => useContext(AuthContext);

const LAST_USER_KEY = "kapture_last_user";
const ROLE_TIMEOUT_MS = 8_000;
const roleKeyFor = (userId: string) => `kapture_role_${userId}`;

/**
 * Removes what the app remembers about the signed-in person's leads and company.
 * Leads and voice notes still waiting to upload, and a lead set aside
 * mid-capture, are kept: they belong to one person and upload when they sign in again.
 */
function forgetSignedInData() {
  for (const key of Object.keys(localStorage)) {
    if (["kapture_query_cache", "kapture_org_cache", LAST_USER_KEY].includes(key) || key.startsWith("kapture_role_")) {
      localStorage.removeItem(key);
    }
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [userRole, setUserRole] = useState<AppRole | null>(null);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState(false);

  const queryClient = useQueryClient();
  const currentUserRef = useRef<string | null>(null);

  // The remembered role only decides which screens show. The server checks every request itself.
  const fetchRole = async (userId: string) => {
    const remembered = localStorage.getItem(roleKeyFor(userId)) as AppRole | null;
    if (remembered) setUserRole(remembered);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ROLE_TIMEOUT_MS);
    const { data, error } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .abortSignal(controller.signal)
      .maybeSingle();
    clearTimeout(timer);
    if (currentUserRef.current !== userId) return;
    if (error) {
      // On a weak signal, keep the last known role instead of demoting an admin.
      if (!remembered) setUserRole("sales_rep");
      return;
    }
    const role = (data?.role as AppRole) ?? "sales_rep";
    localStorage.setItem(roleKeyFor(userId), role);
    setUserRole(role);
  };

  const rememberUser = (userId: string | null) => {
    const last = localStorage.getItem(LAST_USER_KEY);
    if (userId && last && last !== userId) {
      forgetSignedInData();
      queryClient.clear();
    }
    if (userId) localStorage.setItem(LAST_USER_KEY, userId);
    if (currentUserRef.current && currentUserRef.current !== userId) setUserRole(null);
    currentUserRef.current = userId;
  };

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY") {
        setIsPasswordRecovery(true);
      }
      if (event === "SIGNED_OUT") {
        queryClient.clear();
        forgetSignedInData();
      }
      rememberUser(session?.user?.id ?? null);
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) {
        // Defer role fetch to avoid Supabase auth deadlock
        setTimeout(() => fetchRole(session.user.id), 0);
      } else {
        setUserRole(null);
        setLoading(false);
      }
    });

    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setUser(session?.user ?? null);
      // The listener above loads the role; signed-out visitors have nothing to wait for.
      if (!session?.user) setLoading(false);
    });

    return () => subscription.unsubscribe();
  }, []);

  // Set loading false once role is fetched (for onAuthStateChange path)
  useEffect(() => {
    if (user && userRole !== null) {
      setLoading(false);
    }
  }, [user, userRole]);

  const signOut = async () => {
    const waiting = user ? await countWaiting(user.id).catch(() => 0) : 0;
    if (
      waiting > 0 &&
      !window.confirm(
        `Still waiting to upload: ${waiting}. Anything waiting stays on this phone and uploads when you next sign in here. Sign out anyway?`
      )
    ) {
      return;
    }
    const { error } = await supabase.auth.signOut();
    if (error) {
      // No signal: the server can't be told, but this phone must still forget the sign-in.
      for (const key of Object.keys(localStorage)) {
        if (/^sb-.+-auth-token/.test(key)) localStorage.removeItem(key);
      }
      queryClient.clear();
      forgetSignedInData();
      window.location.assign("/auth");
    }
  };

  const isAdmin = userRole === "admin" || userRole === "super_admin";
  const isManager = userRole === "manager";
  const isSalesRep = userRole === "sales_rep";
  const isSuperAdmin = userRole === "super_admin";

  return (
    <AuthContext.Provider value={{ user, session, loading, userRole, isAdmin, isManager, isSalesRep, isSuperAdmin, isPasswordRecovery, signOut }}>
      {children}
    </AuthContext.Provider>
  );
}
