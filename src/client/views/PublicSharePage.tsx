import ArrowBackRoundedIcon from "@mui/icons-material/ArrowBackRounded";
import CloudQueueRoundedIcon from "@mui/icons-material/CloudQueueRounded";
import DarkModeRoundedIcon from "@mui/icons-material/DarkModeRounded";
import DownloadRoundedIcon from "@mui/icons-material/DownloadRounded";
import LightModeRoundedIcon from "@mui/icons-material/LightModeRounded";
import LockRoundedIcon from "@mui/icons-material/LockRounded";
import NavigateNextRoundedIcon from "@mui/icons-material/NavigateNextRounded";
import ScheduleRoundedIcon from "@mui/icons-material/ScheduleRounded";
import VisibilityOffRoundedIcon from "@mui/icons-material/VisibilityOffRounded";
import VisibilityRoundedIcon from "@mui/icons-material/VisibilityRounded";
import Alert from "@mui/material/Alert";
import AppBar from "@mui/material/AppBar";
import Box from "@mui/material/Box";
import Breadcrumbs from "@mui/material/Breadcrumbs";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Container from "@mui/material/Container";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import Link from "@mui/material/Link";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Toolbar from "@mui/material/Toolbar";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useColorScheme } from "@mui/material/styles";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { PublicLinkInfoResponse } from "../../shared/types.js";
import {
  getPublicLinkInfo,
  publicLinkContentUrl,
  unlockPublicLink,
} from "../api.js";
import { FileIcon } from "../components/FileIcon.js";
import { PreviewDialog, type PreviewTarget } from "../components/PreviewDialog.js";
import { formatBytes, formatDate, getPreviewKind } from "../utils/format.js";

const MAX_INLINE_TEXT_BYTES = 1024 * 1024;

interface FolderCrumb {
  id?: string;
  name: string;
}

export interface PublicSharePageProps {
  token: string;
}

export function PublicSharePage({ token }: PublicSharePageProps) {
  const { mode, systemMode, setMode } = useColorScheme();
  const effectiveMode = mode === "system" ? systemMode ?? "light" : mode ?? "light";

  const [info, setInfo] = useState<PublicLinkInfoResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);

  const [folderStack, setFolderStack] = useState<FolderCrumb[]>([]);
  const [currentFolderId, setCurrentFolderId] = useState<string | undefined>(undefined);

  // Inline text preview for single-file shares
  const [inlineText, setInlineText] = useState<string | null>(null);
  const [inlineTextLoading, setInlineTextLoading] = useState(false);

  // Dialog preview for files inside shared folder
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);

  const loadInfo = useCallback(
    async (folderId?: string) => {
      setLoading(true);
      setError(null);
      try {
        const res = await getPublicLinkInfo(token, folderId);
        setInfo(res);
        if (!folderId) {
          setFolderStack([{ id: undefined, name: res.nodeName }]);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Không thể tải liên kết chia sẻ");
      } finally {
        setLoading(false);
      }
    },
    [token]
  );

  useEffect(() => {
    void loadInfo(currentFolderId);
  }, [loadInfo, currentFolderId]);

  const singleFileKind =
    info && info.unlocked && info.nodeType === "file"
      ? getPreviewKind(info.mimeType, info.nodeName)
      : "unsupported";

  useEffect(() => {
    if (!info || !info.unlocked || info.nodeType !== "file" || singleFileKind !== "text") {
      setInlineText(null);
      setInlineTextLoading(false);
      return;
    }
    let cancelled = false;
    setInlineTextLoading(true);
    const headers: Record<string, string> = {};
    if (info.size > MAX_INLINE_TEXT_BYTES) {
      headers["Range"] = `bytes=0-${MAX_INLINE_TEXT_BYTES - 1}`;
    }
    const pubUrl = publicLinkContentUrl(token);
    const sep = pubUrl.includes("?") ? "&" : "?";
    fetch(`${pubUrl}${sep}preview=text`, { credentials: "include", headers })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const capped =
          buf.byteLength > MAX_INLINE_TEXT_BYTES ? buf.slice(0, MAX_INLINE_TEXT_BYTES) : buf;
        const text = new TextDecoder("utf-8", { fatal: false }).decode(capped);
        if (!cancelled) setInlineText(text);
      })
      .catch(() => {
        if (!cancelled) setInlineText(null);
      })
      .finally(() => {
        if (!cancelled) setInlineTextLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [info, singleFileKind, token]);

  const handleUnlock = async (e: FormEvent) => {
    e.preventDefault();
    setUnlockError(null);
    setUnlocking(true);
    try {
      await unlockPublicLink(token, password);
      setPassword("");
      await loadInfo(currentFolderId);
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : "Mật khẩu không chính xác");
    } finally {
      setUnlocking(false);
    }
  };

  const handleOpenSubfolder = (childId: string, childName: string) => {
    setFolderStack((prev) => [...prev, { id: childId, name: childName }]);
    setCurrentFolderId(childId);
  };

  const handleJumpCrumb = (idx: number) => {
    const target = folderStack[idx];
    if (!target) return;
    setFolderStack((prev) => prev.slice(0, idx + 1));
    setCurrentFolderId(target.id);
  };

  const handleGoBack = () => {
    if (folderStack.length <= 1) return;
    handleJumpCrumb(folderStack.length - 2);
  };

  return (
    <Box sx={{ minHeight: "100dvh", bgcolor: "background.default", display: "flex", flexDirection: "column" }}>
      <AppBar position="sticky">
        <Toolbar sx={{ justifyContent: "space-between" }}>
          <Stack direction="row" spacing={1.25} sx={{ alignItems: "center" }}>
            <Box
              sx={{
                width: 34,
                height: 34,
                borderRadius: 2.5,
                bgcolor: "primary.main",
                color: "primary.contrastText",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <CloudQueueRoundedIcon fontSize="small" />
            </Box>
            <Typography variant="subtitle1" translate="no">
              DiscordVault
            </Typography>
            <Chip size="small" label="Chia sẻ công khai" variant="outlined" />
          </Stack>

          <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <Button size="small" href="/">
              Mở ứng dụng
            </Button>
            <Tooltip title={effectiveMode === "dark" ? "Chế độ sáng" : "Chế độ tối"}>
              <IconButton
                onClick={() => setMode(effectiveMode === "dark" ? "light" : "dark")}
                aria-label="Đổi giao diện sáng tối"
              >
                {effectiveMode === "dark" ? <LightModeRoundedIcon /> : <DarkModeRoundedIcon />}
              </IconButton>
            </Tooltip>
          </Stack>
        </Toolbar>
      </AppBar>

      <Container maxWidth="md" sx={{ py: { xs: 3, md: 5 }, flex: 1 }}>
        {loading ? (
          <Stack sx={{ alignItems: "center", py: 10 }}>
            <CircularProgress />
          </Stack>
        ) : error || !info ? (
          <Card sx={{ borderRadius: 2, p: 4, textAlign: "center" }}>
            <Alert severity="error" sx={{ mb: 2, borderRadius: 2 }}>
              {error || "Liên kết chia sẻ không tồn tại hoặc đã hết hạn."}
            </Alert>
            <Button variant="outlined" href="/">
              Quay về trang chủ
            </Button>
          </Card>
        ) : info.requiresPassword && !info.unlocked ? (
          <Card
            sx={{
              maxWidth: 440,
              mx: "auto",
              borderRadius: 2,
              boxShadow: "0 8px 28px rgba(0, 0, 0, 0.08)",
            }}
          >
            <CardContent sx={{ p: 4 }}>
              <Stack spacing={1.5} sx={{ alignItems: "center", mb: 3 }}>
                <Box
                  sx={{
                    width: 56,
                    height: 56,
                    borderRadius: 3,
                    bgcolor: "primaryContainer",
                    color: "onPrimaryContainer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <LockRoundedIcon sx={{ fontSize: 28 }} />
                </Box>
                <Typography component="h1" variant="h6" align="center">
                  Liên kết được bảo vệ bằng mật khẩu
                </Typography>
                <Typography variant="body2" color="text.secondary" align="center">
                  Nhập mật khẩu để mở "{info.nodeName}"
                </Typography>
              </Stack>

              {unlockError && (
                <Alert severity="error" sx={{ mb: 2, borderRadius: 3 }}>
                  {unlockError}
                </Alert>
              )}

              <Box component="form" onSubmit={handleUnlock}>
                <Stack spacing={2}>
                  <TextField
                    fullWidth
                    autoFocus
                    type={showPassword ? "text" : "password"}
                    label="Mật khẩu chia sẻ"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    slotProps={{
                      htmlInput: { "data-testid": "public-password-input" },
                      input: {
                        endAdornment: (
                          <InputAdornment position="end">
                            <IconButton
                              edge="end"
                              size="small"
                              onClick={() => setShowPassword((v) => !v)}
                              aria-label={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                            >
                              {showPassword ? (
                                <VisibilityOffRoundedIcon fontSize="small" />
                              ) : (
                                <VisibilityRoundedIcon fontSize="small" />
                              )}
                            </IconButton>
                          </InputAdornment>
                        ),
                      },
                    }}
                  />
                  <Button
                    type="submit"
                    variant="contained"
                    size="large"
                    fullWidth
                    disabled={unlocking || !password}
                    startIcon={unlocking ? <CircularProgress size={18} color="inherit" /> : undefined}
                    data-testid="public-unlock-btn"
                  >
                    {unlocking ? "Đang xác thực…" : "Mở khóa"}
                  </Button>
                </Stack>
              </Box>
            </CardContent>
          </Card>
        ) : (
          <Card sx={{ borderRadius: 2, overflow: "hidden" }}>
            <CardContent sx={{ p: { xs: 2.5, md: 3.5 } }}>
              {/* Header */}
              <Stack
                direction={{ xs: "column", sm: "row" }}
                spacing={2}
                sx={{
                  alignItems: { xs: "flex-start", sm: "center" },
                  justifyContent: "space-between",
                  mb: 2,
                }}
              >
                <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", minWidth: 0 }}>
                  <FileIcon
                    type={info.nodeType}
                    mimeType={info.mimeType}
                    name={info.nodeName}
                    sx={{ fontSize: 36, flexShrink: 0 }}
                  />
                  <Box sx={{ minWidth: 0 }}>
                    <Typography component="h1" variant="h5" noWrap data-testid="public-node-name">
                      {info.nodeName}
                    </Typography>
                    <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap", mt: 0.5 }}>
                      {info.nodeType === "file" && (
                        <>
                          <Chip size="small" label={formatBytes(info.size)} />
                          <Chip size="small" variant="outlined" label={info.mimeType} />
                        </>
                      )}
                      {info.expiresAt && (
                        <Chip
                          size="small"
                          icon={<ScheduleRoundedIcon />}
                          label={`Hết hạn: ${formatDate(info.expiresAt)}`}
                        />
                      )}
                    </Stack>
                  </Box>
                </Stack>

                {info.nodeType === "file" && (
                  <Button
                    variant="contained"
                    startIcon={<DownloadRoundedIcon />}
                    component="a"
                    href={publicLinkContentUrl(token, { download: true })}
                    download={info.nodeName}
                    data-testid="public-download-btn"
                  >
                    Tải xuống
                  </Button>
                )}
              </Stack>

              <Divider sx={{ my: 2 }} />

              {/* Body: Single File Preview OR Folder Listing */}
              {info.nodeType === "file" ? (
                <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
                  {singleFileKind === "video" ? (
                    <Box
                      component="video"
                      controls
                      src={publicLinkContentUrl(token)}
                      sx={{ width: "100%", maxHeight: "65vh", borderRadius: 3, bgcolor: "#000" }}
                    />
                  ) : singleFileKind === "audio" ? (
                    <Box
                      sx={{
                        width: "100%",
                        p: 4,
                        borderRadius: 2,
                        bgcolor: "surfaceContainer",
                        display: "flex",
                        justifyContent: "center",
                      }}
                    >
                      <Box
                        component="audio"
                        controls
                        src={publicLinkContentUrl(token)}
                        sx={{ width: "100%", maxWidth: 500 }}
                      />
                    </Box>
                  ) : singleFileKind === "image" ? (
                    <Box
                      component="img"
                      src={publicLinkContentUrl(token)}
                      alt={info.nodeName}
                      sx={{ maxWidth: "100%", maxHeight: "65vh", objectFit: "contain", borderRadius: 3 }}
                    />
                  ) : singleFileKind === "pdf" ? (
                    <Box
                      component="iframe"
                      src={publicLinkContentUrl(token)}
                      title={info.nodeName}
                      sandbox=""
                      referrerPolicy="no-referrer"
                      sx={{ width: "100%", height: "65vh", border: "none", borderRadius: 3 }}
                    />
                  ) : singleFileKind === "text" ? (
                    <Box sx={{ width: "100%" }}>
                      {inlineTextLoading ? (
                        <Stack sx={{ alignItems: "center", py: 4 }}>
                          <CircularProgress size={28} />
                        </Stack>
                      ) : (
                        <Box
                          component="pre"
                          data-testid="public-text-preview"
                          sx={{
                            m: 0,
                            p: 2.5,
                            borderRadius: 3,
                            bgcolor: "surfaceContainer",
                            overflow: "auto",
                            maxHeight: "60vh",
                            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                            fontSize: "0.85rem",
                            whiteSpace: "pre-wrap",
                            wordBreak: "break-word",
                          }}
                        >
                          {inlineText ?? ""}
                        </Box>
                      )}
                    </Box>
                  ) : (
                    <Stack
                      spacing={1.5}
                      sx={{ alignItems: "center", py: 5, px: 3, borderRadius: 2, bgcolor: "surfaceContainer", width: "100%" }}
                    >
                      <FileIcon
                        type="file"
                        mimeType={info.mimeType}
                        name={info.nodeName}
                        sx={{ fontSize: 56 }}
                      />
                      <Typography variant="body1" sx={{ fontWeight: 500 }}>
                        Nhấn nút Tải xuống để lưu tệp này về thiết bị của bạn.
                      </Typography>
                    </Stack>
                  )}
                </Box>
              ) : (
                <Box>
                  {/* Folder breadcrumbs */}
                  <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
                    {folderStack.length > 1 && (
                      <IconButton size="small" onClick={handleGoBack} aria-label="Quay lại thư mục cha">
                        <ArrowBackRoundedIcon fontSize="small" />
                      </IconButton>
                    )}
                    <Breadcrumbs separator={<NavigateNextRoundedIcon fontSize="small" />}>
                      {folderStack.map((crumb, idx) => {
                        const isLast = idx === folderStack.length - 1;
                        return isLast ? (
                          <Typography key={`${crumb.id ?? "root"}-${idx}`} variant="subtitle2">
                            {crumb.name}
                          </Typography>
                        ) : (
                          <Link
                            key={`${crumb.id ?? "root"}-${idx}`}
                            component="button"
                            underline="hover"
                            color="text.secondary"
                            onClick={() => handleJumpCrumb(idx)}
                          >
                            {crumb.name}
                          </Link>
                        );
                      })}
                    </Breadcrumbs>
                  </Stack>

                  {!info.children || info.children.length === 0 ? (
                    <Typography variant="body2" color="text.secondary" sx={{ py: 4, textAlign: "center" }}>
                      Thư mục này đang trống.
                    </Typography>
                  ) : (
                    <List disablePadding>
                      {info.children.map((child) => (
                        <ListItem
                          key={child.id}
                          disablePadding
                          secondaryAction={
                            child.type === "file" ? (
                              <Stack direction="row" spacing={0.5}>
                                <Tooltip title="Xem trước">
                                  <IconButton
                                    size="small"
                                    aria-label={`Xem trước ${child.name}`}
                                    onClick={() =>
                                      setPreviewTarget({
                                        name: child.name,
                                        mimeType: child.mimeType,
                                        size: child.size,
                                        updatedAt: child.updatedAt,
                                        contentUrl: publicLinkContentUrl(token, { nodeId: child.id }),
                                        downloadUrl: publicLinkContentUrl(token, {
                                          nodeId: child.id,
                                          download: true,
                                        }),
                                      })
                                    }
                                  >
                                    <VisibilityRoundedIcon fontSize="small" />
                                  </IconButton>
                                </Tooltip>
                                <Tooltip title="Tải xuống">
                                  <IconButton
                                    size="small"
                                    component="a"
                                    aria-label={`Tải xuống ${child.name}`}
                                    href={publicLinkContentUrl(token, {
                                      nodeId: child.id,
                                      download: true,
                                    })}
                                    download={child.name}
                                  >
                                    <DownloadRoundedIcon fontSize="small" />
                                  </IconButton>
                                </Tooltip>
                              </Stack>
                            ) : undefined
                          }
                        >
                          <ListItemButton
                            onClick={() => {
                              if (child.type === "folder") {
                                handleOpenSubfolder(child.id, child.name);
                              } else {
                                setPreviewTarget({
                                  name: child.name,
                                  mimeType: child.mimeType,
                                  size: child.size,
                                  updatedAt: child.updatedAt,
                                  contentUrl: publicLinkContentUrl(token, { nodeId: child.id }),
                                  downloadUrl: publicLinkContentUrl(token, {
                                    nodeId: child.id,
                                    download: true,
                                  }),
                                });
                              }
                            }}
                            sx={{ borderRadius: 3, pr: 11 }}
                          >
                            <ListItemIcon sx={{ minWidth: 38 }}>
                              <FileIcon
                                type={child.type}
                                mimeType={child.mimeType}
                                name={child.name}
                              />
                            </ListItemIcon>
                            <ListItemText
                              primary={child.name}
                              secondary={
                                child.type === "folder"
                                  ? `Thư mục · ${formatDate(child.updatedAt)}`
                                  : `${formatBytes(child.size)} · ${formatDate(child.updatedAt)}`
                              }
                            />
                          </ListItemButton>
                        </ListItem>
                      ))}
                    </List>
                  )}
                </Box>
              )}
            </CardContent>
          </Card>
        )}
      </Container>

      <PreviewDialog
        open={Boolean(previewTarget)}
        target={previewTarget}
        onClose={() => setPreviewTarget(null)}
      />
    </Box>
  );
}
