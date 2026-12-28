import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient } from "@tanstack/react-query";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import { createSyncStoragePersister } from "@tanstack/query-sync-storage-persister";
import { BrowserRouter, Routes, Route } from "react-router-dom";

import { AuthProvider } from "@/hooks/useAuth";
import { OrgProvider } from "@/hooks/useOrg";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import LandingPage from "./pages/Landing";
import Index from "./pages/Index";
import AuthPage from "./pages/Auth";
import { Suspense, useEffect } from "react";
import { Loader2 } from "lucide-react";
import { initOfflineSync } from "@/lib/offlineQueue";
import { lazyPage } from "@/lib/lazyPage";
import { toast } from "sonner";

// Only the first screens load at start; the rest load when they are opened.
const LeadsPage = lazyPage(() => import("./pages/Leads"));
const EventsPage = lazyPage(() => import("./pages/Events"));
const SettingsPage = lazyPage(() => import("./pages/Settings"));
const DocumentationPage = lazyPage(() => import("./pages/Documentation"));
const ResetPassword = lazyPage(() => import("./pages/ResetPassword"));
const NotFound = lazyPage(() => import("./pages/NotFound"));
const BrandGuidelines = lazyPage(() => import("./pages/BrandGuidelines"));
const DownloadDeck = lazyPage(() => import("./pages/DownloadDeck"));
const OrgSetupPage = lazyPage(() => import("./pages/OrgSetup"));
const SuperAdminPage = lazyPage(() => import("./pages/SuperAdmin"));
const OrgPendingPage = lazyPage(() => import("./pages/OrgPending"));
const AnalyticsPage = lazyPage(() => import("./pages/Analytics"));

const pageSpinner = (
  <div className="flex items-center justify-center h-screen">
    <Loader2 className="h-8 w-8 animate-spin text-primary" />
  </div>
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      gcTime: 24 * 60 * 60 * 1000,
      staleTime: 2 * 60 * 1000,
    },
  },
});

const persister = createSyncStoragePersister({
  storage: window.localStorage,
  key: "kapture_query_cache",
});

const persistOptions = {
  persister,
  maxAge: 24 * 60 * 60 * 1000, // 24 hours
  buster: "kapture-v1",
  dehydrateOptions: {
    shouldDehydrateMutation: () => false,
  },
};


function OfflineSyncInit() {
  useEffect(() => {
    return initOfflineSync((result) => {
      if (result.synced > 0) {
        toast.success(`${result.synced} offline lead(s) synced!`);
        queryClient.invalidateQueries({ queryKey: ["leads"] });
      }
      if (result.failed > 0) {
        toast.error(`${result.failed} lead(s) failed to sync.`);
      }
    });
  }, []);
  return null;
}

const App = () => (
  <ErrorBoundary>
  <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
    <TooltipProvider>
      <Toaster />
      <Sonner duration={3000} closeButton={true} visibleToasts={3} position="top-center" richColors style={{ zIndex: 9999 }} />
      <AuthProvider>
        <OrgProvider>
          <BrowserRouter>
            <OfflineSyncInit />
            <Suspense fallback={pageSpinner}>
            <Routes>
              <Route path="/" element={<LandingPage />} />
              <Route path="/auth" element={<AuthPage />} />
              <Route path="/reset-password" element={<ResetPassword />} />
              <Route path="/org-setup" element={<ProtectedRoute><OrgSetupPage /></ProtectedRoute>} />
              <Route path="/org-pending" element={<ProtectedRoute><OrgPendingPage /></ProtectedRoute>} />
              <Route path="/dashboard" element={<ProtectedRoute><Index /></ProtectedRoute>} />
              <Route path="/leads" element={<ProtectedRoute><LeadsPage /></ProtectedRoute>} />
              <Route path="/events" element={<ProtectedRoute><EventsPage /></ProtectedRoute>} />
              <Route path="/analytics" element={<ProtectedRoute allowedRoles={["admin", "manager", "super_admin"]}><AnalyticsPage /></ProtectedRoute>} />
              <Route path="/settings" element={<ProtectedRoute><SettingsPage /></ProtectedRoute>} />
              <Route path="/docs" element={<ProtectedRoute allowedRoles={["admin", "super_admin"]}><DocumentationPage /></ProtectedRoute>} />
              <Route path="/super-admin" element={<ProtectedRoute allowedRoles={["super_admin"]}><SuperAdminPage /></ProtectedRoute>} />
              <Route path="/brand" element={<BrandGuidelines />} />
              <Route path="/download-deck" element={<DownloadDeck />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
            </Suspense>
          </BrowserRouter>
        </OrgProvider>
      </AuthProvider>
    </TooltipProvider>
  </PersistQueryClientProvider>
  </ErrorBoundary>
);

export default App;
