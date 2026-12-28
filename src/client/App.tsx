import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded";
import Alert, { type AlertColor } from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import CssBaseline from "@mui/material/CssBaseline";
import Skeleton from "@mui/material/Skeleton";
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
import { S3SettingsView } from "./views/S3SettingsView.js";
import { SharedWithMeView } from "./views/SharedWithMeView.js";
import { TrashView } from "./views/TrashView.js";
import { WebDavSettingsView } from "./views/WebDavSettingsView.js";

const AdminConsoleView = lazy(() => import("./views/AdminConsoleView.js"));

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

interface ToastState {
  open: boolean;
  message: string;
  severity: AlertColor;
  action?: ToastAction;
}

const VALID_SECTIONS = new Set<AppSection>([
  "drive",
  "shared",
  "my-shares",
  "trash",
  "webdav",
  "s3",
  "settings",
  "admin",
]);

function readLocationNavState(): { section: AppSection; folderId: string | null } {
  const params = new URLSearchParams(window.location.search);
  const rawView = params.get("view") as AppSection | null;
  const section: AppSection = rawView && VALID_SECTIONS.has(rawView) ? rawView : "drive";
  const folderId = section === "drive" ? params.get("folder") || null : null;
  return { section, folderId };
}

function writeLocationNavState(section: AppSection, folderId: string | null, replace = false): void {
  const url = new URL(window.location.href);
  if (section === "drive") {
    url.searchParams.delete("view");
    if (folderId) {
      url.searchParams.set("folder", folderId);
    } else {
      url.searchParams.delete("folder");
    }
  } else {
    url.searchParams.set("view", section);
    url.searchParams.delete("folder");
  }
  const nextHref = `${url.pathname}${url.search}${url.hash}`;
  const currHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextHref !== currHref) {
    if (replace) {
      window.history.replaceState(null, "", nextHref);
    } else {
      window.history.pushState(null, "", nextHref);
    }
  }
}

function extractPublicShareToken(): string | null {
  const path = window.location.pathname;
  if (!path.startsWith("/s/")) return null;
  const raw = path.slice(3).split("/")[0]?.trim() ?? "";
  return raw ? decodeURIComponent(raw) : null;
}

function AuthenticatedApp() {
  const initialNav = readLocationNavState();
  const [auth, setAuth] = useState<AuthStatusResponse | null>(null);
  const [bootLoading, setBootLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);

  const [section, setSection] = useState<AppSection>(initialNav.section);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(initialNav.folderId);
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
    (
      message: string,
      severity: "success" | "error" | "info" = "info",
      action?: ToastAction
    ) => {
      setToast({ open: true, message, severity, action });
    },
    []
  );

  const refreshAuth = useCallback(async () => {
    setBootError(null);
    try {
      const status = await getAuthStatus();
      setAuth(status);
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

  useEffect(() => {
    if (auth?.user && section === "admin" && auth.user.role !== "admin") {
      setSection("drive");
      writeLocationNavState("drive", null, true);
    }
  }, [auth?.user?.role, section]);

  // Sync browser back/forward navigation with app section & folder state
  useEffect(() => {
    const handlePopState = () => {
      const next = readLocationNavState();
      setSearchQuery("");
      setSection(next.section);
      setActiveFolderId(next.folderId);
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const navigateTo = useCallback((nextSection: AppSection, nextFolderId: string | null = null) => {
    setSection(nextSection);
    setActiveFolderId(nextFolderId);
    writeLocationNavState(nextSection, nextFolderId);
  }, []);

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
      setSearchQuery("");
      const target = readLocationNavState();
      const safeSection: AppSection =
        target.section === "admin" && user.role !== "admin" ? "drive" : target.section;
      const safeFolderId = safeSection === "drive" ? target.folderId : null;
      setSection(safeSection);
      setActiveFolderId(safeFolderId);
      writeLocationNavState(safeSection, safeFolderId, true);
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
    setSearchQuery("");
    setSection("drive");
    setActiveFolderId(null);
    writeLocationNavState("drive", null, true);
    await refreshAuth();
    notify("Đã đăng xuất", "info");
  }, [notify, refreshAuth]);

  const handleDataMutated = useCallback(() => {
    void refreshTree();
    void refreshAuth();
  }, [refreshAuth, refreshTree]);

  const handleSearchChange = useCallback((q: string) => {
    setSearchQuery(q);
    if (q.trim().length > 0 && section !== "drive") {
      navigateTo("drive", activeFolderId);
    }
  }, [activeFolderId, navigateTo, section]);

  const handleSelectSection = useCallback(
    (next: AppSection) => {
      if (next === "drive") {
        setSearchQuery("");
      }
      navigateTo(next, null);
    },
    [navigateTo]
  );

  const handleSelectFolder = useCallback(
    (folderId: string | null) => {
      setSearchQuery("");
      navigateTo("drive", folderId);
    },
    [navigateTo]
  );

  const handleTriggerUpload = useCallback(() => {
    setSearchQuery("");
    if (section !== "drive") {
      navigateTo("drive", activeFolderId);
    }
    window.setTimeout(() => setUploadSignal((n) => n + 1), 0);
  }, [activeFolderId, navigateTo, section]);

  const handleTriggerNewFolder = useCallback(() => {
    setSearchQuery("");
    if (section !== "drive") {
      navigateTo("drive", activeFolderId);
    }
    window.setTimeout(() => setNewFolderSignal((n) => n + 1), 0);
  }, [activeFolderId, navigateTo, section]);

  const handleOpenSharedFolder = useCallback(
    (folderId: string) => {
      setSearchQuery("");
      navigateTo("drive", folderId);
    },
    [navigateTo]
  );

  if (bootLoading) {
    return (
      <Stack
        role="status"
        aria-live="polite"
        aria-label="Đang tải DiscordVault"
        spacing={2}
        sx={{ alignItems: "center", justifyContent: "center", minHeight: "100dvh", bgcolor: "background.default" }}
      >
        <CircularProgress />
      </Stack>
    );
  }

  if (bootError || !auth) {
    return (
      <Stack
        spacing={2}
        sx={{ alignItems: "center", justifyContent: "center", minHeight: "100dvh", p: 3, bgcolor: "background.default" }}
      >
        <Alert
          severity="error"
          sx={{ maxWidth: 460, width: "100%", borderRadius: 3 }}
          action={
            <Button
              color="inherit"
              size="small"
              startIcon={<RefreshRoundedIcon />}
              onClick={() => {
                setBootLoading(true);
                void refreshAuth();
              }}
            >
              Thử lại
            </Button>
          }
        >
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
        onSelectFolder={handleSelectFolder}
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
            onSelectFolder={handleSelectFolder}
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

        {section === "s3" && (
          <S3SettingsView user={user} folderTree={folderTree} onNotify={notify} />
        )}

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
              <Box sx={{ p: 3 }} aria-busy="true" aria-label="Đang tải bảng điều khiển quản trị">
                <Skeleton variant="text" width={240} height={36} sx={{ mb: 2 }} />
                <Box
                  sx={{
                    display: "grid",
                    gridTemplateColumns: { xs: "1fr", sm: "repeat(2, 1fr)", lg: "repeat(4, 1fr)" },
                    gap: 2,
                    mb: 3,
                  }}
                >
                  {[0, 1, 2, 3].map((k) => (
                    <Skeleton key={k} variant="rounded" height={112} sx={{ borderRadius: 2 }} />
                  ))}
                </Box>
                <Skeleton variant="rounded" height={280} sx={{ borderRadius: 2 }} />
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
        autoHideDuration={toast.action ? 6000 : 4000}
        onClose={() => setToast((t) => ({ ...t, open: false }))}
        anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
      >
        <Alert
          severity={toast.severity}
          variant="filled"
          role="status"
          aria-live="polite"
          onClose={() => setToast((t) => ({ ...t, open: false }))}
          action={
            toast.action ? (
              <Button
                color="inherit"
                size="small"
                onClick={() => {
                  const fn = toast.action?.onClick;
                  setToast((t) => ({ ...t, open: false }));
                  void fn?.();
                }}
                sx={{ fontWeight: 700 }}
              >
                {toast.action.label}
              </Button>
            ) : undefined
          }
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
      <CssBaseline enableColorScheme />
      {publicToken ? <PublicSharePage token={publicToken} /> : <AuthenticatedApp />}
    </ThemeProvider>
  );
}
