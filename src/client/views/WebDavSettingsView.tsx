import ContentCopyRoundedIcon from "@mui/icons-material/ContentCopyRounded";
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import KeyRoundedIcon from "@mui/icons-material/KeyRounded";
import LaptopMacRoundedIcon from "@mui/icons-material/LaptopMacRounded";
import PlayCircleOutlineRoundedIcon from "@mui/icons-material/PlayCircleOutlineRounded";
import TerminalRoundedIcon from "@mui/icons-material/TerminalRounded";
import WindowRoundedIcon from "@mui/icons-material/WindowRounded";
import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Divider from "@mui/material/Divider";
import FormControl from "@mui/material/FormControl";
import IconButton from "@mui/material/IconButton";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { DataGrid, type GridColDef } from "@mui/x-data-grid";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import type { AppPasswordDto, AppPasswordScope, UserPublic } from "../../shared/types.js";
import {
  createWebDavPassword,
  listWebDavPasswords,
  revokeWebDavPassword,
} from "../api.js";
import { copyToClipboard, formatDate } from "../utils/format.js";

export interface WebDavSettingsViewProps {
  user: UserPublic;
  onNotify: (message: string, severity?: "success" | "error" | "info") => void;
}

export function WebDavSettingsView({ user, onNotify }: WebDavSettingsViewProps) {
  const davEndpoint = `${window.location.origin}/dav/`;
  const sharedDavEndpoint = `${window.location.origin}/dav/_Shared/`;

  const [guideTab, setGuideTab] = useState(0);
  const [passwords, setPasswords] = useState<AppPasswordDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<AppPasswordScope>("write");
  const [creating, setCreating] = useState(false);
  const [newSecret, setNewSecret] = useState<{ label: string; secret: string } | null>(null);

  const loadPasswords = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listWebDavPasswords();
      setPasswords(res.appPasswords);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tải danh sách App Password");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPasswords();
  }, [loadPasswords]);

  const handleCopy = async (text: string, msg: string) => {
    const ok = await copyToClipboard(text);
    onNotify(ok ? msg : "Không thể sao chép", ok ? "success" : "error");
  };

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = label.trim();
    if (!trimmed) return;
    setCreating(true);
    setError(null);
    try {
      const res = await createWebDavPassword(trimmed, scope);
      setPasswords((prev) => [res.appPassword, ...prev]);
      setNewSecret({ label: res.appPassword.label, secret: res.secret });
      setLabel("");
      onNotify("Đã tạo App Password WebDAV mới", "success");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tạo App Password");
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = useCallback(
    async (id: string) => {
      try {
        await revokeWebDavPassword(id);
        setPasswords((prev) => prev.filter((p) => p.id !== id));
        onNotify("Đã thu hồi App Password", "info");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Không thể thu hồi token", "error");
      }
    },
    [onNotify]
  );

  const columns: GridColDef<AppPasswordDto>[] = useMemo(
    () => [
      {
        field: "label",
        headerName: "Nhãn thiết bị",
        flex: 1.5,
        minWidth: 160,
      },
      {
        field: "prefix",
        headerName: "Tiền tố",
        width: 140,
        renderCell: (params) => (
          <Typography
            variant="body2"
            sx={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}
          >
            {params.row.prefix}…
          </Typography>
        ),
      },
      {
        field: "scope",
        headerName: "Quyền",
        width: 130,
        renderCell: (params) => (
          <Chip
            size="small"
            color={params.row.scope === "write" ? "primary" : "default"}
            label={params.row.scope === "write" ? "Đọc & Ghi" : "Chỉ đọc"}
          />
        ),
      },
      {
        field: "lastUsedAt",
        headerName: "Dùng gần nhất",
        width: 165,
        valueFormatter: (value) => (value ? formatDate(value as string) : "Chưa dùng"),
      },
      {
        field: "createdAt",
        headerName: "Ngày tạo",
        width: 165,
        valueFormatter: (value) => formatDate(value as string),
      },
      {
        field: "actions",
        headerName: "Thu hồi",
        width: 90,
        sortable: false,
        align: "right",
        headerAlign: "right",
        renderCell: (params) => (
          <Tooltip title="Thu hồi App Password">
            <IconButton
              size="small"
              tabIndex={params.tabIndex}
              color="error"
              onClick={() => void handleRevoke(params.row.id)}
              aria-label={`Thu hồi ${params.row.label}`}
            >
              <DeleteOutlineRoundedIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        ),
      },
    ],
    [handleRevoke]
  );

  return (
    <Box sx={{ flex: 1, overflow: "auto", p: { xs: 2, md: 3 } }}>
      <Stack spacing={3} sx={{ maxWidth: 1000 }}>
        <Box>
          <Typography component="h1" variant="h6">
            WebDAV & App Password
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Gắn kết DiscordVault như ổ đĩa mạng trên máy tính hoặc phát video trực tiếp từ VLC / Infuse.
          </Typography>
        </Box>

        {/* WebDAV Endpoint Card */}
        <Card sx={{ bgcolor: "surfaceContainer" }}>
          <CardContent sx={{ p: 2.5 }}>
            <Typography variant="subtitle1" sx={{ mb: 1.5 }}>
              Thông tin kết nối WebDAV
            </Typography>
            <Stack spacing={1.5}>
              <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5} sx={{ alignItems: { sm: "center" } }}>
                <TextField
                  size="small"
                  fullWidth
                  label="Địa chỉ WebDAV Endpoint"
                  value={davEndpoint}
                  slotProps={{ input: { readOnly: true } }}
                />
                <Button
                  variant="contained"
                  startIcon={<ContentCopyRoundedIcon />}
                  onClick={() => void handleCopy(davEndpoint, "Đã sao chép địa chỉ WebDAV")}
                  sx={{ flexShrink: 0 }}
                >
                  Sao chép URL
                </Button>
              </Stack>
              <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap" }}>
                <Chip size="small" label={`Tài khoản (Username): ${user.username}`} />
                <Chip
                  size="small"
                  variant="outlined"
                  label={`Thư mục được chia sẻ: ${sharedDavEndpoint}`}
                />
              </Stack>
            </Stack>

            <Divider sx={{ my: 2 }} />

            {/* Client Quick Guides */}
            <Tabs
              value={guideTab}
              onChange={(_, v) => setGuideTab(v)}
              variant="scrollable"
              scrollButtons="auto"
              sx={{ mb: 1.5 }}
            >
              <Tab icon={<LaptopMacRoundedIcon fontSize="small" />} iconPosition="start" label="macOS Finder" />
              <Tab icon={<WindowRoundedIcon fontSize="small" />} iconPosition="start" label="Windows Explorer" />
              <Tab icon={<TerminalRoundedIcon fontSize="small" />} iconPosition="start" label="rclone" />
              <Tab icon={<PlayCircleOutlineRoundedIcon fontSize="small" />} iconPosition="start" label="VLC / Infuse" />
            </Tabs>

            <Box
              sx={{
                p: 2,
                borderRadius: 2,
                bgcolor: "background.paper",
                border: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
              }}
            >
              {guideTab === 0 && (
                <Stack spacing={0.75}>
                  <Typography variant="body2">
                    1. Mở <strong>Finder</strong> và nhấn tổ hợp <strong>Cmd + K</strong> (Connect to Server).
                  </Typography>
                  <Typography variant="body2">
                    2. Nhập địa chỉ <code>{davEndpoint}</code> rồi nhấn <strong>Connect</strong>.
                  </Typography>
                  <Typography variant="body2">
                    3. Đăng nhập với Username <code>{user.username}</code> và mật khẩu là <strong>App Password</strong> vừa tạo bên dưới. Các mục người khác chia sẻ nằm trong thư mục ảo <code>_Shared</code>.
                  </Typography>
                </Stack>
              )}
              {guideTab === 1 && (
                <Stack spacing={0.75}>
                  <Typography variant="body2">
                    1. Mở <strong>File Explorer</strong> → <strong>This PC</strong> → <strong>Map network drive</strong>.
                  </Typography>
                  <Typography variant="body2">
                    2. Dán địa chỉ <code>{davEndpoint}</code> và tích chọn <em>Connect using different credentials</em>.
                  </Typography>
                  <Typography variant="body2">
                    3. Nhập <code>{user.username}</code> cùng App Password. (Khuyên dùng HTTPS hoặc công cụ như RaiDrive / rclone cho tệp lớn hơn 50 MB trên Windows; thư mục chia sẻ nằm ở <code>/dav/_Shared/</code>).
                  </Typography>
                </Stack>
              )}
              {guideTab === 2 && (
                <Box
                  component="pre"
                  sx={{
                    m: 0,
                    fontSize: "0.82rem",
                    overflowX: "auto",
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  }}
                >
{`rclone config create discordvault webdav \\
  url="${davEndpoint}" \\
  vendor="other" \\
  user="${user.username}" \\
  pass="<APP_PASSWORD>"

# Gắn kết ổ đĩa (bao gồm cả thư mục _Shared/)
rclone mount discordvault: ~/DiscordVault --vfs-cache-mode writes`}
                </Box>
              )}
              {guideTab === 3 && (
                <Stack spacing={0.75}>
                  <Typography variant="body2">
                    1. Trong <strong>Infuse</strong> hoặc <strong>VLC</strong>, chọn <strong>Add Share → WebDAV</strong>.
                  </Typography>
                  <Typography variant="body2">
                    2. Điền địa chỉ máy chủ <code>{window.location.host}</code>, đường dẫn <code>/dav/</code> (hoặc <code>/dav/_Shared/</code> cho kho phim được chia sẻ).
                  </Typography>
                  <Typography variant="body2">
                    3. Dùng tài khoản <code>{user.username}</code> và App Password (nên chọn quyền <em>Chỉ đọc</em> cho thiết bị phát media). Hỗ trợ tua HTTP Range streaming tức thì!
                  </Typography>
                </Stack>
              )}
            </Box>
          </CardContent>
        </Card>

        {/* Create App Password Card */}
        <Card>
          <CardContent sx={{ p: 2.5 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
              <KeyRoundedIcon color="primary" />
              <Typography variant="subtitle1">Quản lý App Password</Typography>
            </Stack>

            {error && (
              <Alert severity="error" sx={{ mb: 2, borderRadius: 3 }} onClose={() => setError(null)}>
                {error}
              </Alert>
            )}

            {newSecret && (
              <Alert
                severity="success"
                sx={{ mb: 2.5, borderRadius: 3 }}
                onClose={() => setNewSecret(null)}
                action={
                  <Button
                    color="inherit"
                    size="small"
                    startIcon={<ContentCopyRoundedIcon />}
                    onClick={() =>
                      void handleCopy(newSecret.secret, "Đã sao chép App Password")
                    }
                  >
                    Sao chép
                  </Button>
                }
              >
                <AlertTitle>App Password mới cho "{newSecret.label}" (chỉ hiển thị một lần)</AlertTitle>
                <Box
                  component="code"
                  data-testid="webdav-secret-value"
                  sx={{
                    display: "inline-block",
                    px: 1.25,
                    py: 0.5,
                    mt: 0.5,
                    borderRadius: 2,
                    bgcolor: "background.paper",
                    color: "text.primary",
                    border: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                    fontWeight: 700,
                    wordBreak: "break-all",
                  }}
                >
                  {newSecret.secret}
                </Box>
              </Alert>
            )}

            <Box component="form" onSubmit={handleCreate} sx={{ mb: 2.5 }}>
              <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5}>
                <TextField
                  size="small"
                  fullWidth
                  label="Nhãn thiết bị / ứng dụng"
                  placeholder="VD: MacBook Finder, Infuse Apple TV, rclone…"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  slotProps={{
                    htmlInput: { "data-testid": "webdav-label-input", autoComplete: "off" },
                  }}
                />
                <FormControl size="small" sx={{ minWidth: 160 }}>
                  <InputLabel id="webdav-scope-label">Quyền hạn</InputLabel>
                  <Select
                    labelId="webdav-scope-label"
                    value={scope}
                    label="Quyền hạn"
                    onChange={(e) => setScope(e.target.value as AppPasswordScope)}
                    data-testid="webdav-scope-select"
                  >
                    <MenuItem value="write">Đọc & Ghi (Write)</MenuItem>
                    <MenuItem value="read">Chỉ đọc (Read)</MenuItem>
                  </Select>
                </FormControl>
                <Button
                  type="submit"
                  variant="contained"
                  disabled={creating || !label.trim()}
                  startIcon={creating ? <CircularProgress size={16} color="inherit" /> : undefined}
                  data-testid="webdav-create-btn"
                  sx={{ flexShrink: 0 }}
                >
                  {creating ? "Đang tạo…" : "Tạo mật khẩu"}
                </Button>
              </Stack>
            </Box>

            {loading ? (
              <Stack spacing={1.25} aria-busy="true" aria-label="Đang tải danh sách App Password">
                <Skeleton variant="rounded" height={44} sx={{ borderRadius: 3 }} />
                <Skeleton variant="rounded" height={48} sx={{ borderRadius: 2 }} />
                <Skeleton variant="rounded" height={48} sx={{ borderRadius: 2 }} />
              </Stack>
            ) : passwords.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
                Bạn chưa tạo App Password WebDAV nào.
              </Typography>
            ) : (
              <DataGrid
                rows={passwords}
                columns={columns}
                getRowId={(r) => r.id}
                autoHeight
                disableRowSelectionOnClick
                pageSizeOptions={[10, 25]}
                initialState={{ pagination: { paginationModel: { pageSize: 10, page: 0 } } }}
                sx={{
                  border: "none",
                  "& .MuiDataGrid-columnHeaders": {
                    bgcolor: "surfaceContainer",
                    borderRadius: 1,
                  },
                }}
              />
            )}
          </CardContent>
        </Card>
      </Stack>
    </Box>
  );
}
