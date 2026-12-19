import Alert, { type AlertColor } from "@mui/material/Alert";
import Box from "@mui/material/Box";
import CircularProgress from "@mui/material/CircularProgress";
import CssBaseline from "@mui/material/CssBaseline";
import Snackbar from "@mui/material/Snackbar";
import Stack from "@mui/material/Stack";
import { ThemeProvider } from "@mui/material/styles";
import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import type {
  AuthStatusResponse,
  FolderTreeItem,
  UserPublic,
} from "../shared/types.js";
import { getAuthStatus, getFolderTree, logout } from "./api.js";
import { AppShell, type AppSection } from "./components/AppShell.js";
import { theme } from "./theme.js";
import { AccountSettingsView } from "./views/AccountSettingsView.js";
import { AuthScreen } from "./views/AuthScreen.js";
import { DriveView } from "./views/DriveView.js";
import { MySharesView } from "./views/MySharesView.js";
import { PublicSharePage } from "./views/PublicSharePage.js";
import { SharedWithMeView } from "./views/SharedWithMeView.js";
import { TrashView } from "./views/TrashView.js";
import { WebDavSettingsView } from "./views/WebDavSettingsView.js";

const AdminConsoleView = lazy(() => import("./views/AdminConsoleView.js"));

interface ToastState {
  open: boolean;
  message: string;
  severity: AlertColor;
}

function extractPublicShareToken(): string | null {
  const path = window.location.pathname;
  if (!path.startsWith("/s/")) return null;
  const raw = path.slice(3).split("/")[0]?.trim() ?? "";
  return raw ? decodeURIComponent(raw) : null;
}

function AuthenticatedApp() {
  const [auth, setAuth] = useState<AuthStatusResponse | null>(null);
  const [bootLoading, setBootLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);

  const [section, setSection] = useState<AppSection>("drive");
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [folderTree, setFolderTree] = useState<FolderTreeItem[]>([]);
  const [searchQuery, setSearchQuery] = useState("");

  const [uploadSignal, setUploadSignal] = useState(0);
  const [newFolderSignal, setNewFolderSignal] = useState(0);

  const [toast, setToast] = useState<ToastState>({
    open: false,
    message: "",
    severity: "info",
  });

  const notify = useCallback(
    (message: string, severity: "success" | "error" | "info" = "info") => {
      setToast({ open: true, message, severity });
    },
    []
  );

  const refreshAuth = useCallback(async () => {
    try {
      const status = await getAuthStatus();
      setAuth(status);
      setBootError(null);
      return status;
    } catch (err) {
      setBootError(err instanceof Error ? err.message : "Không thể kết nối tới máy chủ");
      return null;
    } finally {
      setBootLoading(false);
    }
  }, []);

  const refreshTree = useCallback(async () => {
    try {
      const res = await getFolderTree();
      setFolderTree(res.folders);
    } catch {
      // ignore tree fetch error when logged out
    }
  }, []);

  useEffect(() => {
    void refreshAuth();
  }, [refreshAuth]);

  useEffect(() => {
    if (auth?.user) {
      void refreshTree();
    } else {
      setFolderTree([]);
    }
  }, [auth?.user?.id, refreshTree]);

  const handleAuthenticated = useCallback(
    (user: UserPublic) => {
      setAuth((prev) =>
        prev
          ? { ...prev, needsSetup: false, user }
          : {
              needsSetup: false,
              allowPublicSignup: false,
              allowUserByoWebhook: true,
              user,
            }
      );
      setSection("drive");
      setActiveFolderId(null);
      setSearchQuery("");
      void refreshAuth();
      void refreshTree();
    },
    [refreshAuth, refreshTree]
  );

  const handleLogout = useCallback(async () => {
    try {
      await logout();
    } catch {
      // ignore network error on logout
    }
    setActiveFolderId(null);
    setSearchQuery("");
    setSection("drive");
    await refreshAuth();
    notify("Đã đăng xuất", "info");
  }, [notify, refreshAuth]);

  const handleDataMutated = useCallback(() => {
    void refreshTree();
    void refreshAuth();
  }, [refreshAuth, refreshTree]);

  const handleSearchChange = useCallback((q: string) => {
    setSearchQuery(q);
    if (q.trim().length > 0) {
      setSection("drive");
    }
  }, []);

  const handleSelectSection = useCallback((next: AppSection) => {
    setSection(next);
    if (next === "drive") {
      setSearchQuery("");
      setActiveFolderId(null);
    }
  }, []);

  const handleTriggerUpload = useCallback(() => {
    setSection("drive");
    setSearchQuery("");
    // Allow DriveView to mount before dispatching signal if switching tabs
    window.setTimeout(() => setUploadSignal((n) => n + 1), 0);
  }, []);

  const handleTriggerNewFolder = useCallback(() => {
    setSection("drive");
    setSearchQuery("");
    window.setTimeout(() => setNewFolderSignal((n) => n + 1), 0);
  }, []);

  const handleOpenSharedFolder = useCallback((folderId: string) => {
    setSearchQuery("");
    setActiveFolderId(folderId);
    setSection("drive");
  }, []);

  if (bootLoading) {
    return (
      <Stack sx={{ alignItems: "center", justifyContent: "center", minHeight: "100vh" }}>
        <CircularProgress />
      </Stack>
    );
  }

  if (bootError || !auth) {
    return (
      <Stack sx={{ alignItems: "center", justifyContent: "center", minHeight: "100vh", p: 3 }}>
        <Alert severity="error" sx={{ maxWidth: 460, borderRadius: 3 }}>
          {bootError || "Không thể khởi tạo phiên làm việc với DiscordVault."}
        </Alert>
      </Stack>
    );
  }

  if (!auth.user) {
    return (
      <AuthScreen
        needsSetup={auth.needsSetup}
        allowPublicSignup={auth.allowPublicSignup}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  const user = auth.user;

  return (
    <>
      <AppShell
        user={user}
        section={section}
        activeFolderId={activeFolderId}
        folderTree={folderTree}
        searchQuery={searchQuery}
        onSelectSection={handleSelectSection}
        onSelectFolder={(id) => {
          setSearchQuery("");
          setActiveFolderId(id);
        }}
        onSearchChange={handleSearchChange}
        onTriggerUpload={handleTriggerUpload}
        onTriggerNewFolder={handleTriggerNewFolder}
        onLogout={() => void handleLogout()}
      >
        {section === "drive" && (
          <DriveView
            folderId={activeFolderId}
            searchQuery={searchQuery}
            folderTree={folderTree}
            uploadSignal={uploadSignal}
            newFolderSignal={newFolderSignal}
            onSelectFolder={setActiveFolderId}
            onClearSearch={() => setSearchQuery("")}
            onDataMutated={handleDataMutated}
            onNotify={notify}
          />
        )}

        {section === "shared" && (
          <SharedWithMeView
            onOpenSharedFolder={handleOpenSharedFolder}
            onNotify={notify}
          />
        )}

        {section === "my-shares" && <MySharesView onNotify={notify} />}

        {section === "trash" && (
          <TrashView onDataMutated={handleDataMutated} onNotify={notify} />
        )}

        {section === "webdav" && <WebDavSettingsView user={user} onNotify={notify} />}

        {section === "settings" && (
          <AccountSettingsView
            user={user}
            allowUserByoWebhook={auth.allowUserByoWebhook}
            onUserUpdated={(updated) =>
              setAuth((prev) => (prev ? { ...prev, user: updated } : prev))
            }
            onNotify={notify}
          />
        )}

        {section === "admin" && user.role === "admin" && (
          <Suspense
            fallback={
              <Box sx={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
                <CircularProgress />
              </Box>
            }
          >
            <AdminConsoleView
              currentUser={user}
              onSettingsChanged={() => void refreshAuth()}
              onNotify={notify}
            />
          </Suspense>
        )}
      </AppShell>

      <Snackbar
        open={toast.open}
        autoHideDuration={4000}
        onClose={() => setToast((t) => ({ ...t, open: false }))}
        anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
      >
        <Alert
          severity={toast.severity}
          variant="filled"
          onClose={() => setToast((t) => ({ ...t, open: false }))}
          sx={{ borderRadius: 3 }}
        >
          {toast.message}
        </Alert>
      </Snackbar>
    </>
  );
}

export function App() {
  const publicToken = extractPublicShareToken();

  return (
    <ThemeProvider theme={theme} defaultMode="light">
      <CssBaseline />
      {publicToken ? <PublicSharePage token={publicToken} /> : <AuthenticatedApp />}
    </ThemeProvider>
  );
}
