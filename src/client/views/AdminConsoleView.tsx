import AddRoundedIcon from "@mui/icons-material/AddRounded";
import CleaningServicesRoundedIcon from "@mui/icons-material/CleaningServicesRounded";
import DashboardRoundedIcon from "@mui/icons-material/DashboardRounded";
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import EditRoundedIcon from "@mui/icons-material/EditRounded";
import HistoryRoundedIcon from "@mui/icons-material/HistoryRounded";
import NetworkCheckRoundedIcon from "@mui/icons-material/NetworkCheckRounded";
import PeopleRoundedIcon from "@mui/icons-material/PeopleRounded";
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded";
import SaveRoundedIcon from "@mui/icons-material/SaveRounded";
import WebhookRoundedIcon from "@mui/icons-material/WebhookRounded";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogTitle from "@mui/material/DialogTitle";
import Divider from "@mui/material/Divider";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useColorScheme } from "@mui/material/styles";
import useMediaQuery from "@mui/material/useMediaQuery";
import { useTheme } from "@mui/material/styles";
import { BarChart } from "@mui/x-charts/BarChart";
import { PieChart } from "@mui/x-charts/PieChart";
import { DataGrid, type GridColDef } from "@mui/x-data-grid";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AdminStatsResponse,
  AppSettings,
  AuditLogDto,
  CleanupResult,
  UserPublic,
  UserRole,
  WebhookDto,
  WebhookPoolRoutingInfo,
} from "../../shared/types.js";
import {
  addWebhook,
  createAdminUser,
  deleteAdminUser,
  deleteWebhook,
  getAdminSettings,
  getAdminStats,
  listAdminUsers,
  listAuditLogs,
  listWebhooks,
  runManualCleanup,
  testWebhook,
  updateAdminSettings,
  updateAdminUser,
  updateWebhook,
} from "../api.js";
import { formatBytes, formatDate } from "../utils/format.js";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

export interface AdminConsoleViewProps {
  currentUser: UserPublic;
  onSettingsChanged: () => void;
  onNotify: (message: string, severity?: "success" | "error" | "info") => void;
}

export default function AdminConsoleView({
  currentUser,
  onSettingsChanged,
  onNotify,
}: AdminConsoleViewProps) {
  const muiTheme = useTheme();
  const { mode, systemMode } = useColorScheme();
  const isDark = (mode === "system" ? systemMode ?? "light" : mode ?? "light") === "dark";
  const isSmallScreen = useMediaQuery(muiTheme.breakpoints.down("sm"));

  const [tab, setTab] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Data
  const [stats, setStats] = useState<AdminStatsResponse | null>(null);
  const [users, setUsers] = useState<UserPublic[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [webhooks, setWebhooks] = useState<WebhookDto[]>([]);
  const [webhookRouting, setWebhookRouting] = useState<WebhookPoolRoutingInfo | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogDto[]>([]);

  // Settings form state
  const [defaultQuotaGb, setDefaultQuotaGb] = useState("10");
  const [trashRetentionDays, setTrashRetentionDays] = useState("30");
  const [orphanUploadHours, setOrphanUploadHours] = useState("24");
  const [savingSettings, setSavingSettings] = useState(false);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [lastCleanup, setLastCleanup] = useState<CleanupResult | null>(null);

  // Create User dialog
  const [createUserOpen, setCreateUserOpen] = useState(false);
  const [newUsername, setNewUsername] = useState("");
  const [newUserPassword, setNewUserPassword] = useState("");
  const [newUserRole, setNewUserRole] = useState<UserRole>("member");
  const [newUserQuotaGb, setNewUserQuotaGb] = useState("10");
  const [creatingUser, setCreatingUser] = useState(false);

  // Edit User dialog
  const [editUser, setEditUser] = useState<UserPublic | null>(null);
  const [editRole, setEditRole] = useState<UserRole>("member");
  const [editQuotaGb, setEditQuotaGb] = useState("10");
  const [editDisabled, setEditDisabled] = useState(false);
  const [editResetPassword, setEditResetPassword] = useState("");
  const [savingUser, setSavingUser] = useState(false);

  // Delete User dialog
  const [deleteUserTarget, setDeleteUserTarget] = useState<UserPublic | null>(null);
  const [deletingUser, setDeletingUser] = useState(false);

  // Add Webhook dialog
  const [addWhOpen, setAddWhOpen] = useState(false);
  const [whLabel, setWhLabel] = useState("");
  const [whUrl, setWhUrl] = useState("");
  const [addingWh, setAddingWh] = useState(false);
  const [testingWhId, setTestingWhId] = useState<string | null>(null);

  // Audit filter
  const [auditFilter, setAuditFilter] = useState("");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [statsRes, usersRes, settingsRes, webhooksRes, auditRes] = await Promise.all([
        getAdminStats(),
        listAdminUsers(),
        getAdminSettings(),
        listWebhooks(),
        listAuditLogs({ limit: 200 }),
      ]);
      setStats(statsRes);
      setUsers(usersRes.users);
      setSettings(settingsRes.settings);
      setDefaultQuotaGb(String(Math.round((settingsRes.settings.defaultQuotaBytes / GIB) * 100) / 100));
      setTrashRetentionDays(String(settingsRes.settings.trashRetentionDays));
      setOrphanUploadHours(String(settingsRes.settings.orphanUploadHours));
      setWebhooks(webhooksRes.webhooks);
      setWebhookRouting(webhooksRes.routing ?? null);
      setAuditLogs(auditRes.logs);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tải dữ liệu quản trị");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleRefreshAudit = async (actionFilter?: string) => {
    try {
      const res = await listAuditLogs({
        limit: 200,
        action: actionFilter?.trim() || undefined,
      });
      setAuditLogs(res.logs);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể tải nhật ký", "error");
    }
  };

  const handleSaveSettings = async (patch?: Partial<AppSettings>) => {
    if (!settings) return;
    setSavingSettings(true);
    try {
      const payload: Partial<AppSettings> = patch ?? {
        allowPublicSignup: settings.allowPublicSignup,
        allowUserByoWebhook: settings.allowUserByoWebhook,
        defaultQuotaBytes: Math.max(0, Math.round(Number(defaultQuotaGb) * GIB)),
        trashRetentionDays: Math.max(1, Math.floor(Number(trashRetentionDays) || 30)),
        orphanUploadHours: Math.max(1, Math.floor(Number(orphanUploadHours) || 24)),
      };
      const res = await updateAdminSettings(payload);
      setSettings(res.settings);
      onSettingsChanged();
      onNotify("Đã lưu cấu hình hệ thống", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Lưu cấu hình thất bại", "error");
    } finally {
      setSavingSettings(false);
    }
  };

  const handleRunCleanup = async () => {
    setCleaningUp(true);
    try {
      const res = await runManualCleanup();
      setLastCleanup(res);
      onNotify(
        `Đã dọn dẹp: ${res.purgedTrashed} mục rác, ${res.purgedOrphans} upload lỗi, ${res.deletedDiscordMessages} tin nhắn Discord`,
        "success"
      );
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Dọn dẹp thất bại", "error");
    } finally {
      setCleaningUp(false);
    }
  };

  const handleCreateUser = async () => {
    setCreatingUser(true);
    try {
      await createAdminUser({
        username: newUsername.trim(),
        password: newUserPassword,
        role: newUserRole,
        quotaBytes: Math.max(0, Math.round((Number(newUserQuotaGb) || 10) * GIB)),
      });
      setCreateUserOpen(false);
      setNewUsername("");
      setNewUserPassword("");
      setNewUserRole("member");
      onNotify("Đã tạo người dùng mới", "success");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể tạo người dùng", "error");
    } finally {
      setCreatingUser(false);
    }
  };

  const openEditUser = (u: UserPublic) => {
    setEditUser(u);
    setEditRole(u.role);
    setEditQuotaGb(String(Math.round((u.quotaBytes / GIB) * 100) / 100));
    setEditDisabled(u.disabled);
    setEditResetPassword("");
  };

  const handleSaveUser = async () => {
    if (!editUser) return;
    setSavingUser(true);
    try {
      const patch: {
        role?: UserRole;
        quotaBytes?: number;
        disabled?: boolean;
        password?: string;
      } = {
        role: editRole,
        quotaBytes: Math.max(0, Math.round((Number(editQuotaGb) || 0) * GIB)),
        disabled: editDisabled,
      };
      if (editResetPassword.trim()) {
        patch.password = editResetPassword;
      }
      await updateAdminUser(editUser.id, patch);
      setEditUser(null);
      onNotify(`Đã cập nhật tài khoản "${editUser.username}"`, "success");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Cập nhật người dùng thất bại", "error");
    } finally {
      setSavingUser(false);
    }
  };

  const handleDeleteUser = async () => {
    if (!deleteUserTarget) return;
    setDeletingUser(true);
    try {
      await deleteAdminUser(deleteUserTarget.id);
      setDeleteUserTarget(null);
      onNotify(`Đã xóa người dùng "${deleteUserTarget.username}"`, "info");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể xóa người dùng", "error");
    } finally {
      setDeletingUser(false);
    }
  };

  const handleAddWebhook = async () => {
    setAddingWh(true);
    try {
      await addWebhook({ label: whLabel.trim(), url: whUrl.trim(), enabled: true });
      setAddWhOpen(false);
      setWhLabel("");
      setWhUrl("");
      onNotify("Đã thêm Discord Webhook vào pool", "success");
      await loadAll();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể thêm webhook", "error");
    } finally {
      setAddingWh(false);
    }
  };

  const handleToggleWebhook = useCallback(
    async (wh: WebhookDto) => {
      try {
        const res = await updateWebhook(wh.id, { enabled: !wh.enabled });
        setWebhooks(res.webhooks);
        if (res.routing) setWebhookRouting(res.routing);
        onNotify(
          `Đã ${!wh.enabled ? "bật" : "tắt"} webhook "${wh.label}"`,
          "info"
        );
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Không thể cập nhật webhook", "error");
      }
    },
    [onNotify]
  );

  const handleTestWebhook = useCallback(
    async (wh: WebhookDto) => {
      setTestingWhId(wh.id);
      try {
        const res = await testWebhook(wh.id);
        onNotify(
          res.ok
            ? `Webhook "${wh.label}" hoạt động tốt (HTTP ${res.status})`
            : `Webhook "${wh.label}" lỗi (HTTP ${res.status})`,
          res.ok ? "success" : "error"
        );
        const refreshed = await listWebhooks();
        setWebhooks(refreshed.webhooks);
        if (refreshed.routing) setWebhookRouting(refreshed.routing);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Kiểm tra webhook thất bại", "error");
      } finally {
        setTestingWhId(null);
      }
    },
    [onNotify]
  );

  const handleDeleteWebhook = useCallback(
    async (wh: WebhookDto) => {
      try {
        await deleteWebhook(wh.id);
        const refreshed = await listWebhooks();
        setWebhooks(refreshed.webhooks);
        setWebhookRouting(refreshed.routing ?? null);
        onNotify(`Đã xóa webhook "${wh.label}"`, "info");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Không thể xóa webhook", "error");
      }
    },
    [onNotify]
  );

  const userColumns: GridColDef<UserPublic>[] = useMemo(
    () => [
      { field: "username", headerName: "Tên đăng nhập", flex: 1.2, minWidth: 140 },
      {
        field: "role",
        headerName: "Vai trò",
        width: 120,
        renderCell: (params) => (
          <Chip
            size="small"
            color={params.row.role === "admin" ? "primary" : "default"}
            label={params.row.role === "admin" ? "Admin" : "Member"}
          />
        ),
      },
      {
        field: "usedBytes",
        headerName: "Đã dùng",
        width: 120,
        align: "right",
        headerAlign: "right",
        valueFormatter: (value) => formatBytes(Number(value) || 0),
      },
      {
        field: "quotaBytes",
        headerName: "Hạn mức",
        width: 120,
        align: "right",
        headerAlign: "right",
        valueFormatter: (value) => formatBytes(Number(value) || 0),
      },
      {
        field: "disabled",
        headerName: "Trạng thái",
        width: 120,
        renderCell: (params) => (
          <Chip
            size="small"
            color={params.row.disabled ? "error" : "success"}
            variant="outlined"
            label={params.row.disabled ? "Vô hiệu hóa" : "Hoạt động"}
          />
        ),
      },
      {
        field: "createdAt",
        headerName: "Ngày tạo",
        width: 155,
        valueFormatter: (value) => formatDate(value as string),
      },
      {
        field: "actions",
        headerName: "Thao tác",
        width: 110,
        sortable: false,
        align: "right",
        headerAlign: "right",
        renderCell: (params) => (
          <Stack direction="row" spacing={0.25} sx={{ alignItems: "center", justifyContent: "flex-end", height: "100%" }}>
            <Tooltip title="Chỉnh sửa">
              <IconButton
                size="small"
                tabIndex={params.tabIndex}
                onClick={() => openEditUser(params.row)}
                aria-label={`Chỉnh sửa ${params.row.username}`}
              >
                <EditRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
            <Tooltip title="Xóa tài khoản">
              <span>
                <IconButton
                  size="small"
                  tabIndex={params.tabIndex}
                  color="error"
                  disabled={params.row.id === currentUser.id}
                  onClick={() => setDeleteUserTarget(params.row)}
                  aria-label={`Xóa tài khoản ${params.row.username}`}
                >
                  <DeleteOutlineRoundedIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
          </Stack>
        ),
      },
    ],
    [currentUser.id]
  );

  const webhookColumns: GridColDef<WebhookDto>[] = useMemo(
    () => [
      { field: "label", headerName: "Nhãn", flex: 1, minWidth: 140 },
      {
        field: "maskedUrl",
        headerName: "Webhook URL (đã che)",
        flex: 1.8,
        minWidth: 220,
        renderCell: (params) => (
          <Typography
            variant="body2"
            noWrap
            sx={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "0.8rem" }}
          >
            {params.row.maskedUrl}
          </Typography>
        ),
      },
      {
        field: "chunkCount",
        headerName: "Chunks đã lưu",
        width: 155,
        align: "right",
        headerAlign: "right",
        renderCell: (params) => {
          const count = params.row.chunkCount ?? 0;
          const bytes = params.row.totalBytes ?? 0;
          return (
            <Typography
              variant="body2"
              noWrap
              sx={{ fontVariantNumeric: "tabular-nums" }}
            >
              {count} ({formatBytes(bytes)})
            </Typography>
          );
        },
      },
      {
        field: "lastStatus",
        headerName: "Kiểm tra gần nhất",
        width: 165,
        renderCell: (params) => {
          const st = params.row.lastStatus;
          if (st === null) return <Chip size="small" label="Chưa kiểm tra" variant="outlined" />;
          const ok = st >= 200 && st < 300;
          return (
            <Chip
              size="small"
              color={ok ? "success" : "error"}
              label={`HTTP ${st}`}
            />
          );
        },
      },
      {
        field: "enabled",
        headerName: "Kích hoạt",
        width: 100,
        renderCell: (params) => (
          <Switch
            size="small"
            checked={params.row.enabled}
            onChange={() => void handleToggleWebhook(params.row)}
            slotProps={{
              input: {
                "aria-label": `Bật hoặc tắt webhook ${params.row.label}`,
                tabIndex: params.tabIndex,
              },
            }}
          />
        ),
      },
      {
        field: "actions",
        headerName: "Thao tác",
        width: 115,
        sortable: false,
        align: "right",
        headerAlign: "right",
        renderCell: (params) => (
          <Stack direction="row" spacing={0.25} sx={{ alignItems: "center", justifyContent: "flex-end", height: "100%" }}>
            <Tooltip title="Kiểm tra kết nối">
              <IconButton
                size="small"
                tabIndex={params.tabIndex}
                color="primary"
                disabled={testingWhId === params.row.id}
                onClick={() => void handleTestWebhook(params.row)}
                aria-label="Kiểm tra kết nối"
              >
                <NetworkCheckRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
            <Tooltip title="Xóa webhook">
              <IconButton
                size="small"
                tabIndex={params.tabIndex}
                color="error"
                onClick={() => void handleDeleteWebhook(params.row)}
                aria-label={`Xóa webhook ${params.row.label}`}
              >
                <DeleteOutlineRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Stack>
        ),
      },
    ],
    [handleDeleteWebhook, handleTestWebhook, handleToggleWebhook, testingWhId]
  );

  const auditColumns: GridColDef<AuditLogDto>[] = useMemo(
    () => [
      {
        field: "createdAt",
        headerName: "Thời gian",
        width: 160,
        valueFormatter: (value) => formatDate(value as string),
      },
      {
        field: "username",
        headerName: "Người dùng",
        width: 130,
        valueFormatter: (value) => (value as string) || "system",
      },
      {
        field: "action",
        headerName: "Hành động",
        width: 185,
        renderCell: (params) => (
          <Chip size="small" variant="outlined" label={params.row.action} />
        ),
      },
      {
        field: "detail",
        headerName: "Chi tiết",
        flex: 1.6,
        minWidth: 220,
        valueFormatter: (value) => (value as string) || "—",
      },
      {
        field: "ip",
        headerName: "IP",
        width: 120,
        valueFormatter: (value) => (value as string) || "—",
      },
    ],
    []
  );

  // Charts data
  const userBarData = useMemo(() => {
    const items = stats?.userUsage ?? [];
    return {
      labels: items.map((u) => u.username),
      usedMb: items.map((u) => Math.round((u.usedBytes / MIB) * 100) / 100),
      quotaMb: items.map((u) => Math.round((u.quotaBytes / MIB) * 100) / 100),
    };
  }, [stats]);

  const mimePieData = useMemo(() => {
    const items = stats?.mimeBreakdown ?? [];
    return items
      .filter((m) => m.bytes > 0 || m.count > 0)
      .map((m, idx) => ({
        id: idx,
        value: Math.max(m.bytes, m.count),
        label: `${m.category} (${formatBytes(m.bytes)})`,
      }));
  }, [stats]);

  return (
    <Box sx={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
      <Box sx={{ px: { xs: 2, md: 3 }, pt: 2.5, pb: 0 }}>
        <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", mb: 1.5 }}>
          <Box>
            <Typography component="h1" variant="h6">
              Bảng điều khiển Quản trị
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Thống kê lưu trữ, quản lý người dùng, Discord Webhook Pool và nhật ký kiểm toán
            </Typography>
          </Box>
          <Tooltip title="Làm mới tất cả">
            <IconButton onClick={() => void loadAll()} aria-label="Làm mới">
              <RefreshRoundedIcon />
            </IconButton>
          </Tooltip>
        </Stack>

        <Tabs
          value={tab}
          onChange={(_, v) => setTab(v)}
          variant="scrollable"
          scrollButtons="auto"
        >
          <Tab
            icon={<DashboardRoundedIcon fontSize="small" />}
            iconPosition="start"
            label="Tổng quan"
            data-testid="admin-tab-overview"
          />
          <Tab
            icon={<PeopleRoundedIcon fontSize="small" />}
            iconPosition="start"
            label={`Người dùng & Quota (${users.length})`}
            data-testid="admin-tab-users"
          />
          <Tab
            icon={<WebhookRoundedIcon fontSize="small" />}
            iconPosition="start"
            label={`Webhook Pool (${webhooks.length})`}
            data-testid="admin-tab-webhooks"
          />
          <Tab
            icon={<HistoryRoundedIcon fontSize="small" />}
            iconPosition="start"
            label="Nhật ký hoạt động"
            data-testid="admin-tab-audit"
          />
        </Tabs>
      </Box>

      <Divider />

      <Box sx={{ flex: 1, overflow: "auto", p: { xs: 2, md: 3 } }}>
        {error && (
          <Alert
            severity="error"
            sx={{ mb: 2, borderRadius: 3 }}
            action={
              <Button color="inherit" size="small" onClick={() => void loadAll()}>
                Thử lại
              </Button>
            }
          >
            {error}
          </Alert>
        )}

        {loading ? (
          <Stack spacing={3} aria-busy="true" aria-label="Đang tải dữ liệu quản trị">
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: { xs: "1fr", sm: "repeat(2, 1fr)", lg: "repeat(4, 1fr)" },
                gap: 2,
              }}
            >
              {[0, 1, 2, 3].map((k) => (
                <Skeleton key={k} variant="rounded" height={116} sx={{ borderRadius: 2 }} />
              ))}
            </Box>
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: { xs: "1fr", lg: "1.3fr 1fr" },
                gap: 2.5,
              }}
            >
              <Skeleton variant="rounded" height={320} sx={{ borderRadius: 2 }} />
              <Skeleton variant="rounded" height={320} sx={{ borderRadius: 2 }} />
            </Box>
          </Stack>
        ) : tab === 0 && stats ? (
          <Stack spacing={3}>
            {/* KPI Cards */}
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: {
                  xs: "1fr",
                  sm: "repeat(2, 1fr)",
                  lg: "repeat(4, 1fr)",
                },
                gap: 2,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              <Card sx={{ bgcolor: "surfaceContainer" }}>
                <CardContent>
                  <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                    NGƯỜI DÙNG
                  </Typography>
                  <Typography variant="h4" sx={{ mt: 0.5 }}>
                    {stats.activeUsers} / {stats.totalUsers}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    Đang hoạt động
                  </Typography>
                </CardContent>
              </Card>
              <Card sx={{ bgcolor: "surfaceContainer" }}>
                <CardContent>
                  <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                    DUNG LƯỢNG SỬ DỤNG
                  </Typography>
                  <Typography variant="h4" sx={{ mt: 0.5 }}>
                    {formatBytes(stats.totalUsedBytes)}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    Tổng cấp: {formatBytes(stats.totalQuotaBytes)}
                  </Typography>
                </CardContent>
              </Card>
              <Card sx={{ bgcolor: "surfaceContainer" }}>
                <CardContent>
                  <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                    TỆP & CHUNKS
                  </Typography>
                  <Typography variant="h4" sx={{ mt: 0.5 }}>
                    {stats.totalFiles}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {stats.totalFolders} thư mục · {stats.totalChunks} chunks · {stats.trashedCount} rác
                  </Typography>
                </CardContent>
              </Card>
              <Card sx={{ bgcolor: "surfaceContainer" }}>
                <CardContent>
                  <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
                    DISCORD WEBHOOKS
                  </Typography>
                  <Typography variant="h4" sx={{ mt: 0.5 }}>
                    {stats.enabledWebhooks} / {stats.totalWebhooks}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    Đang bật trong Pool
                  </Typography>
                </CardContent>
              </Card>
            </Box>

            {/* Charts */}
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: { xs: "1fr", lg: "1.3fr 1fr" },
                gap: 2.5,
              }}
            >
              <Card>
                <CardContent>
                  <Typography variant="subtitle1" sx={{ mb: 1 }}>
                    Dung lượng sử dụng theo người dùng (MiB)
                  </Typography>
                  {userBarData.labels.length === 0 ? (
                    <Typography variant="body2" color="text.secondary" sx={{ py: 4 }}>
                      Chưa có dữ liệu người dùng.
                    </Typography>
                  ) : (
                    <Box
                      role="img"
                      aria-label={`Biểu đồ cột dung lượng sử dụng theo người dùng: ${userBarData.labels.map((l, i) => `${l} ${userBarData.usedMb[i]} MiB`).join(", ")}`}
                      sx={{ width: "100%", overflowX: "auto" }}
                    >
                      <BarChart
                        xAxis={[{ scaleType: "band", data: userBarData.labels }]}
                        series={[
                          {
                            data: userBarData.usedMb,
                            label: "Đã dùng (MiB)",
                            color: isDark ? "#adc6ff" : "#3b5ba9",
                          },
                        ]}
                        height={280}
                      />
                    </Box>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardContent>
                  <Typography variant="subtitle1" sx={{ mb: 1 }}>
                    Phân loại tệp theo định dạng
                  </Typography>
                  {mimePieData.length === 0 ? (
                    <Typography variant="body2" color="text.secondary" sx={{ py: 4 }}>
                      Chưa có tệp nào trong hệ thống.
                    </Typography>
                  ) : (
                    <Box
                      role="img"
                      aria-label={`Biểu đồ tròn phân loại tệp: ${mimePieData.map((d) => d.label).join(", ")}`}
                      sx={{ width: "100%", overflowX: "auto" }}
                    >
                      <PieChart
                        colors={
                          isDark
                            ? ["#adc6ff", "#fdd663", "#f28b82", "#80cbc4", "#81c995", "#c58af9"]
                            : ["#3b5ba9", "#e37400", "#c5221f", "#00796b", "#188038", "#8430ce"]
                        }
                        series={[
                          {
                            data: mimePieData,
                            innerRadius: isSmallScreen ? 36 : 48,
                            outerRadius: isSmallScreen ? 76 : 96,
                            paddingAngle: 3,
                            cornerRadius: 6,
                          },
                        ]}
                        slotProps={{
                          legend: isSmallScreen
                            ? {
                                direction: "horizontal",
                                position: { vertical: "bottom", horizontal: "center" },
                              }
                            : undefined,
                        }}
                        height={isSmallScreen ? 320 : 280}
                      />
                    </Box>
                  )}
                </CardContent>
              </Card>
            </Box>
          </Stack>
        ) : tab === 1 ? (
          <Stack spacing={3}>
            {/* Users DataGrid */}
            <Card>
              <CardContent>
                <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", mb: 2 }}>
                  <Typography variant="subtitle1">Danh sách người dùng</Typography>
                  <Button
                    variant="contained"
                    size="small"
                    startIcon={<AddRoundedIcon />}
                    onClick={() => setCreateUserOpen(true)}
                    data-testid="admin-create-user-btn"
                  >
                    Tạo người dùng
                  </Button>
                </Stack>
                <DataGrid
                  rows={users}
                  columns={userColumns}
                  getRowId={(r) => r.id}
                  autoHeight
                  disableRowSelectionOnClick
                  pageSizeOptions={[10, 25, 50]}
                  initialState={{ pagination: { paginationModel: { pageSize: 10, page: 0 } } }}
                  sx={{
                    border: "none",
                    "& .MuiDataGrid-columnHeaders": {
                      bgcolor: "surfaceContainer",
                      borderRadius: 1,
                    },
                  }}
                />
              </CardContent>
            </Card>

            {/* System Settings Card */}
            {settings && (
              <Card sx={{ bgcolor: "surfaceContainer" }}>
                <CardContent sx={{ p: 2.5 }}>
                  <Typography variant="subtitle1" sx={{ mb: 2 }}>
                    Cấu hình hệ thống & Bảo trì
                  </Typography>

                  <Stack spacing={2}>
                    <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
                      <FormControlLabel
                        control={
                          <Switch
                            checked={settings.allowPublicSignup}
                            onChange={(e) => {
                              const next = e.target.checked;
                              setSettings({ ...settings, allowPublicSignup: next });
                            }}
                            slotProps={{
                              input: { "data-testid": "admin-setting-public-signup" } as never,
                            }}
                          />
                        }
                        label="Cho phép người dùng tự đăng ký tài khoản"
                      />
                      <FormControlLabel
                        control={
                          <Switch
                            checked={settings.allowUserByoWebhook}
                            onChange={(e) => {
                              const next = e.target.checked;
                              setSettings({ ...settings, allowUserByoWebhook: next });
                            }}
                          />
                        }
                        label="Cho phép người dùng dùng Discord Webhook riêng (BYO)"
                      />
                    </Stack>

                    <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
                      <TextField
                        size="small"
                        type="number"
                        label="Hạn mức mặc định (GiB)"
                        value={defaultQuotaGb}
                        onChange={(e) => setDefaultQuotaGb(e.target.value)}
                      />
                      <TextField
                        size="small"
                        type="number"
                        label="Lưu giữ thùng rác (ngày)"
                        value={trashRetentionDays}
                        onChange={(e) => setTrashRetentionDays(e.target.value)}
                      />
                      <TextField
                        size="small"
                        type="number"
                        label="Dọn upload dở dang (giờ)"
                        value={orphanUploadHours}
                        onChange={(e) => setOrphanUploadHours(e.target.value)}
                      />
                    </Stack>

                    <Stack direction="row" spacing={1.5} useFlexGap sx={{ flexWrap: "wrap" }}>
                      <Button
                        variant="contained"
                        startIcon={
                          savingSettings ? (
                            <CircularProgress size={16} color="inherit" />
                          ) : (
                            <SaveRoundedIcon />
                          )
                        }
                        disabled={savingSettings}
                        onClick={() => void handleSaveSettings()}
                        data-testid="admin-save-settings-btn"
                      >
                        {savingSettings ? "Đang lưu…" : "Lưu cấu hình"}
                      </Button>
                      <Button
                        variant="outlined"
                        startIcon={
                          cleaningUp ? (
                            <CircularProgress size={16} color="inherit" />
                          ) : (
                            <CleaningServicesRoundedIcon />
                          )
                        }
                        disabled={cleaningUp}
                        onClick={() => void handleRunCleanup()}
                        data-testid="admin-cleanup-btn"
                      >
                        {cleaningUp ? "Đang dọn dẹp…" : "Chạy dọn dẹp ngay"}
                      </Button>
                    </Stack>

                    {lastCleanup && (
                      <Alert severity="info" sx={{ borderRadius: 3 }}>
                        Kết quả dọn dẹp gần nhất: {lastCleanup.purgedTrashed} mục rác hết hạn,{" "}
                        {lastCleanup.purgedOrphans} upload treo, {lastCleanup.deletedDiscordMessages}{" "}
                        tin nhắn Discord đã xóa ({lastCleanup.failedDiscordMessages} lỗi).
                      </Alert>
                    )}
                  </Stack>
                </CardContent>
              </Card>
            )}
          </Stack>
        ) : tab === 2 ? (
          <Card>
            <CardContent>
              <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", mb: 2 }}>
                <Box>
                  <Typography variant="subtitle1">Discord Webhook Pool</Typography>
                  <Typography variant="body2" color="text.secondary">
                    Hệ thống tự động luân phiên (round-robin) qua các webhook đang bật để tăng thông lượng tải lên.
                  </Typography>
                </Box>
                <Button
                  variant="contained"
                  size="small"
                  startIcon={<AddRoundedIcon />}
                  onClick={() => setAddWhOpen(true)}
                  data-testid="admin-add-webhook-btn"
                >
                  Thêm Webhook
                </Button>
              </Stack>

              {webhookRouting?.byoOverrideActive && (
                <Alert severity="warning" sx={{ mb: 2, borderRadius: 3 }} data-testid="admin-webhook-byo-warning">
                  Tài khoản hiện tại của bạn đang cấu hình <strong>Discord Webhook riêng (BYO)</strong>, nên toàn bộ tệp bạn tải lên đang đi qua 1 webhook riêng (1 luồng) thay vì chia qua Pool hệ thống. Hãy gỡ BYO Webhook trong <em>Cài đặt tài khoản</em> hoặc tắt tùy chọn cho phép BYO ở tab <em>Người dùng &amp; Quota</em> để dùng Pool.
                </Alert>
              )}

              {webhookRouting && !webhookRouting.byoOverrideActive && webhookRouting.enabledPoolCount > 0 && (
                <Alert severity="info" sx={{ mb: 2, borderRadius: 3 }} data-testid="admin-webhook-pool-status">
                  Đang dùng <strong>{webhookRouting.enabledPoolCount} webhook</strong> trong Pool · Tối đa{" "}
                  <strong>
                    {webhookRouting.effectiveConcurrency}/{webhookRouting.maxConcurrentChunks}
                  </strong>{" "}
                  phần tải lên đồng thời · Kích thước mỗi phần:{" "}
                  <strong>
                    {formatBytes(webhookRouting.minChunkSizeBytes)} – {formatBytes(webhookRouting.chunkSizeBytes)}
                  </strong>{" "}
                  (tệp nhỏ hơn {formatBytes(webhookRouting.chunkSizeBytes)} chỉ có 1 phần nên sẽ vào 1 webhook).
                </Alert>
              )}

              {webhooks.length === 0 ? (
                <Alert severity="warning" sx={{ borderRadius: 3 }}>
                  Chưa có Discord Webhook nào trong pool. Hãy thêm ít nhất một webhook để người dùng có thể tải tệp lên.
                </Alert>
              ) : (
                <DataGrid
                  rows={webhooks}
                  columns={webhookColumns}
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
        ) : (
          <Card>
            <CardContent>
              <Stack
                direction={{ xs: "column", sm: "row" }}
                spacing={1.5}
                sx={{
                  alignItems: { sm: "center" },
                  justifyContent: "space-between",
                  mb: 2,
                }}
              >
                <Typography variant="subtitle1">Nhật ký kiểm toán (Audit Logs)</Typography>
                <Stack direction="row" spacing={1}>
                  <TextField
                    size="small"
                    placeholder="Lọc theo action (vd: file.upload)…"
                    value={auditFilter}
                    onChange={(e) => setAuditFilter(e.target.value)}
                    slotProps={{
                      htmlInput: {
                        "aria-label": "Lọc nhật ký theo hành động",
                      },
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        void handleRefreshAudit(auditFilter);
                      }
                    }}
                  />
                  <Button
                    variant="outlined"
                    size="small"
                    startIcon={<RefreshRoundedIcon />}
                    onClick={() => void handleRefreshAudit(auditFilter)}
                  >
                    Lọc
                  </Button>
                </Stack>
              </Stack>

              <DataGrid
                rows={auditLogs}
                columns={auditColumns}
                getRowId={(r) => r.id}
                autoHeight
                disableRowSelectionOnClick
                pageSizeOptions={[25, 50, 100]}
                initialState={{ pagination: { paginationModel: { pageSize: 25, page: 0 } } }}
                sx={{
                  border: "none",
                  "& .MuiDataGrid-columnHeaders": {
                    bgcolor: "surfaceContainer",
                    borderRadius: 1,
                  },
                }}
              />
            </CardContent>
          </Card>
        )}
      </Box>

      {/* Create User Dialog */}
      <Dialog open={createUserOpen} onClose={() => !creatingUser && setCreateUserOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>Tạo tài khoản mới</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField
              size="small"
              fullWidth
              label="Tên đăng nhập"
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              slotProps={{ htmlInput: { "data-testid": "admin-new-username" } }}
            />
            <TextField
              size="small"
              fullWidth
              type="password"
              label="Mật khẩu (tối thiểu 8 ký tự)"
              value={newUserPassword}
              onChange={(e) => setNewUserPassword(e.target.value)}
              slotProps={{ htmlInput: { "data-testid": "admin-new-password" } }}
            />
            <FormControl size="small" fullWidth>
              <InputLabel id="new-user-role-label">Vai trò</InputLabel>
              <Select
                labelId="new-user-role-label"
                value={newUserRole}
                label="Vai trò"
                onChange={(e) => setNewUserRole(e.target.value as UserRole)}
              >
                <MenuItem value="member">Thành viên (member)</MenuItem>
                <MenuItem value="admin">Quản trị viên (admin)</MenuItem>
              </Select>
            </FormControl>
            <TextField
              size="small"
              fullWidth
              type="number"
              label="Hạn mức lưu trữ (GiB)"
              value={newUserQuotaGb}
              onChange={(e) => setNewUserQuotaGb(e.target.value)}
            />
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setCreateUserOpen(false)} disabled={creatingUser}>
            Hủy
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleCreateUser()}
            disabled={creatingUser || !newUsername.trim() || newUserPassword.length < 8}
            startIcon={creatingUser ? <CircularProgress size={16} color="inherit" /> : undefined}
            data-testid="admin-create-user-submit"
          >
            {creatingUser ? "Đang tạo…" : "Tạo tài khoản"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Edit User Dialog */}
      <Dialog open={Boolean(editUser)} onClose={() => !savingUser && setEditUser(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Chỉnh sửa "{editUser?.username}"</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <FormControl size="small" fullWidth>
              <InputLabel id="edit-user-role-label">Vai trò</InputLabel>
              <Select
                labelId="edit-user-role-label"
                value={editRole}
                label="Vai trò"
                disabled={editUser?.id === currentUser.id}
                onChange={(e) => setEditRole(e.target.value as UserRole)}
              >
                <MenuItem value="member">Thành viên (member)</MenuItem>
                <MenuItem value="admin">Quản trị viên (admin)</MenuItem>
              </Select>
            </FormControl>
            <TextField
              size="small"
              fullWidth
              type="number"
              label="Hạn mức lưu trữ (GiB)"
              value={editQuotaGb}
              onChange={(e) => setEditQuotaGb(e.target.value)}
            />
            <TextField
              size="small"
              fullWidth
              type="password"
              label="Đặt lại mật khẩu (để trống nếu giữ nguyên)"
              value={editResetPassword}
              onChange={(e) => setEditResetPassword(e.target.value)}
            />
            <FormControlLabel
              control={
                <Switch
                  checked={editDisabled}
                  disabled={editUser?.id === currentUser.id}
                  onChange={(e) => setEditDisabled(e.target.checked)}
                />
              }
              label="Vô hiệu hóa tài khoản"
            />
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setEditUser(null)} disabled={savingUser}>
            Hủy
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleSaveUser()}
            disabled={savingUser}
            startIcon={savingUser ? <CircularProgress size={16} color="inherit" /> : undefined}
          >
            {savingUser ? "Đang lưu…" : "Lưu thay đổi"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Delete User Confirmation */}
      <Dialog
        open={Boolean(deleteUserTarget)}
        onClose={() => !deletingUser && setDeleteUserTarget(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Xóa tài khoản?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Tài khoản "{deleteUserTarget?.username}" cùng toàn bộ tệp và dữ liệu mã hóa trên Discord
            của họ sẽ bị xóa vĩnh viễn.
          </DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setDeleteUserTarget(null)} disabled={deletingUser}>
            Hủy
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => void handleDeleteUser()}
            disabled={deletingUser}
            startIcon={deletingUser ? <CircularProgress size={16} color="inherit" /> : undefined}
          >
            {deletingUser ? "Đang xóa…" : "Xóa vĩnh viễn"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Add Webhook Dialog */}
      <Dialog open={addWhOpen} onClose={() => !addingWh && setAddWhOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Thêm Discord Webhook</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField
              size="small"
              fullWidth
              label="Nhãn gợi nhớ"
              placeholder="VD: Server Vault #1"
              value={whLabel}
              onChange={(e) => setWhLabel(e.target.value)}
              slotProps={{ htmlInput: { "data-testid": "admin-webhook-label" } }}
            />
            <TextField
              size="small"
              fullWidth
              type="url"
              label="Discord Webhook URL"
              placeholder="https://discord.com/api/webhooks/…"
              value={whUrl}
              onChange={(e) => setWhUrl(e.target.value)}
              slotProps={{
                htmlInput: {
                  "data-testid": "admin-webhook-url",
                  spellCheck: false,
                  autoCapitalize: "none",
                },
              }}
            />
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setAddWhOpen(false)} disabled={addingWh}>
            Hủy
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleAddWebhook()}
            disabled={addingWh || !whLabel.trim() || !whUrl.trim()}
            startIcon={addingWh ? <CircularProgress size={16} color="inherit" /> : undefined}
            data-testid="admin-webhook-submit"
          >
            {addingWh ? "Đang thêm…" : "Thêm Webhook"}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
