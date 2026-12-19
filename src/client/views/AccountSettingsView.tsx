import CheckCircleRoundedIcon from "@mui/icons-material/CheckCircleRounded";
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import LockResetRoundedIcon from "@mui/icons-material/LockResetRounded";
import StorageRoundedIcon from "@mui/icons-material/StorageRounded";
import VisibilityOffRoundedIcon from "@mui/icons-material/VisibilityOffRounded";
import VisibilityRoundedIcon from "@mui/icons-material/VisibilityRounded";
import WebhookRoundedIcon from "@mui/icons-material/WebhookRounded";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import LinearProgress from "@mui/material/LinearProgress";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { type FormEvent, useState } from "react";
import type { UserPublic } from "../../shared/types.js";
import {
  changePassword,
  clearByoWebhook,
  setByoWebhook,
  testByoWebhook,
} from "../api.js";
import { formatBytes, formatDate } from "../utils/format.js";

export interface AccountSettingsViewProps {
  user: UserPublic;
  allowUserByoWebhook: boolean;
  onUserUpdated: (user: UserPublic) => void;
  onNotify: (message: string, severity?: "success" | "error" | "info") => void;
}

export function AccountSettingsView({
  user,
  allowUserByoWebhook,
  onUserUpdated,
  onNotify,
}: AccountSettingsViewProps) {
  // Change password state
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);

  // BYO webhook state
  const [webhookUrl, setWebhookUrl] = useState("");
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookTestResult, setWebhookTestResult] = useState<{
    ok: boolean;
    status: number;
  } | null>(null);
  const [webhookError, setWebhookError] = useState<string | null>(null);

  const quotaPercent =
    user.quotaBytes > 0 ? Math.min(100, Math.round((user.usedBytes / user.quotaBytes) * 100)) : 0;

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setPwError(null);
    if (newPassword.length < 8) {
      setPwError("Mật khẩu mới phải có ít nhất 8 ký tự.");
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPwError("Mật khẩu xác nhận không khớp.");
      return;
    }
    setSavingPassword(true);
    try {
      await changePassword(currentPassword, newPassword);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmNewPassword("");
      onNotify("Đã cập nhật mật khẩu thành công", "success");
    } catch (err) {
      setPwError(err instanceof Error ? err.message : "Không thể đổi mật khẩu");
    } finally {
      setSavingPassword(false);
    }
  };

  const handleSaveByoWebhook = async (e: FormEvent) => {
    e.preventDefault();
    setWebhookError(null);
    setWebhookTestResult(null);
    setSavingWebhook(true);
    try {
      const { user: updated } = await setByoWebhook(webhookUrl.trim());
      onUserUpdated(updated);
      setWebhookUrl("");
      onNotify("Đã lưu Discord Webhook cá nhân", "success");
    } catch (err) {
      setWebhookError(err instanceof Error ? err.message : "Webhook URL không hợp lệ");
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleTestByoWebhook = async () => {
    setWebhookError(null);
    setTestingWebhook(true);
    try {
      const res = await testByoWebhook();
      setWebhookTestResult(res);
      onNotify(
        res.ok
          ? `Kết nối Webhook thành công (HTTP ${res.status})`
          : `Webhook phản hồi lỗi (HTTP ${res.status})`,
        res.ok ? "success" : "error"
      );
    } catch (err) {
      setWebhookError(err instanceof Error ? err.message : "Kiểm tra kết nối thất bại");
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleClearByoWebhook = async () => {
    setWebhookError(null);
    setWebhookTestResult(null);
    setSavingWebhook(true);
    try {
      const { user: updated } = await clearByoWebhook();
      onUserUpdated(updated);
      onNotify("Đã xóa Discord Webhook cá nhân (quay về dùng pool hệ thống)", "info");
    } catch (err) {
      setWebhookError(err instanceof Error ? err.message : "Không thể xóa webhook");
    } finally {
      setSavingWebhook(false);
    }
  };

  return (
    <Box sx={{ flex: 1, overflow: "auto", p: { xs: 2, md: 3 } }}>
      <Stack spacing={3} sx={{ maxWidth: 760 }}>
        <Box>
          <Typography component="h1" variant="h6">
            Cài đặt tài khoản
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Quản lý dung lượng cá nhân, bảo mật mật khẩu và Discord Webhook riêng của bạn.
          </Typography>
        </Box>

        {/* Personal Quota Card */}
        <Card sx={{ bgcolor: "surfaceContainer", fontVariantNumeric: "tabular-nums" }}>
          <CardContent sx={{ p: 2.5 }}>
            <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", mb: 1.5 }}>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                <StorageRoundedIcon color="primary" />
                <Typography variant="subtitle1">Thông tin & Hạn mức lưu trữ</Typography>
              </Stack>
              <Chip
                size="small"
                color={user.role === "admin" ? "primary" : "default"}
                label={user.role === "admin" ? "Quản trị viên" : "Thành viên"}
              />
            </Stack>

            <Typography variant="body2" sx={{ mb: 1 }}>
              Tài khoản: <strong>{user.username}</strong> · Tham gia: {formatDate(user.createdAt)}
            </Typography>
            <LinearProgress
              variant="determinate"
              value={quotaPercent}
              color={quotaPercent >= 90 ? "error" : quotaPercent >= 75 ? "warning" : "primary"}
              sx={{ height: 10, borderRadius: 999, mb: 1 }}
            />
            <Typography variant="body2" color="text.secondary">
              Đã sử dụng <strong>{formatBytes(user.usedBytes)}</strong> trong tổng số{" "}
              <strong>{formatBytes(user.quotaBytes)}</strong> ({quotaPercent}%)
            </Typography>
          </CardContent>
        </Card>

        {/* Change Password Card */}
        <Card>
          <CardContent sx={{ p: 2.5 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
              <LockResetRoundedIcon color="primary" />
              <Typography variant="subtitle1">Đổi mật khẩu</Typography>
            </Stack>

            {pwError && (
              <Alert severity="error" sx={{ mb: 2, borderRadius: 3 }}>
                {pwError}
              </Alert>
            )}

            <Box component="form" onSubmit={handlePasswordSubmit}>
              <Stack spacing={2}>
                <TextField
                  size="small"
                  fullWidth
                  required
                  type={showCurrentPassword ? "text" : "password"}
                  autoComplete="current-password"
                  label="Mật khẩu hiện tại"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  slotProps={{
                    htmlInput: { "data-testid": "settings-current-password" },
                    input: {
                      endAdornment: (
                        <InputAdornment position="end">
                          <IconButton
                            edge="end"
                            size="small"
                            onClick={() => setShowCurrentPassword((v) => !v)}
                            aria-label={
                              showCurrentPassword ? "Ẩn mật khẩu hiện tại" : "Hiện mật khẩu hiện tại"
                            }
                          >
                            {showCurrentPassword ? (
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
                <TextField
                  size="small"
                  fullWidth
                  required
                  type={showNewPassword ? "text" : "password"}
                  autoComplete="new-password"
                  label="Mật khẩu mới (tối thiểu 8 ký tự)"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  slotProps={{
                    htmlInput: { "data-testid": "settings-new-password" },
                    input: {
                      endAdornment: (
                        <InputAdornment position="end">
                          <IconButton
                            edge="end"
                            size="small"
                            onClick={() => setShowNewPassword((v) => !v)}
                            aria-label={showNewPassword ? "Ẩn mật khẩu mới" : "Hiện mật khẩu mới"}
                          >
                            {showNewPassword ? (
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
                <TextField
                  size="small"
                  fullWidth
                  required
                  type={showNewPassword ? "text" : "password"}
                  autoComplete="new-password"
                  label="Xác nhận mật khẩu mới"
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  slotProps={{ htmlInput: { "data-testid": "settings-confirm-password" } }}
                />
                <Box>
                  <Button
                    type="submit"
                    variant="contained"
                    disabled={savingPassword || !currentPassword || !newPassword}
                    startIcon={savingPassword ? <CircularProgress size={16} color="inherit" /> : undefined}
                    data-testid="settings-change-password-btn"
                  >
                    {savingPassword ? "Đang cập nhật…" : "Cập nhật mật khẩu"}
                  </Button>
                </Box>
              </Stack>
            </Box>
          </CardContent>
        </Card>

        {/* BYO Discord Webhook Card */}
        {allowUserByoWebhook && (
          <Card>
            <CardContent sx={{ p: 2.5 }}>
              <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", mb: 1.5 }}>
                <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                  <WebhookRoundedIcon color="primary" />
                  <Typography variant="subtitle1">Discord Webhook riêng (BYO)</Typography>
                </Stack>
                <Chip
                  size="small"
                  color={user.byoWebhookConfigured ? "success" : "default"}
                  icon={user.byoWebhookConfigured ? <CheckCircleRoundedIcon /> : undefined}
                  label={user.byoWebhookConfigured ? "Đã cấu hình" : "Đang dùng Pool hệ thống"}
                />
              </Stack>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                Khi thiết lập Webhook riêng, toàn bộ tệp bạn tải lên sẽ được mã hóa và lưu vào kênh
                Discord của riêng bạn (URL được mã hóa AES-256-GCM trong cơ sở dữ liệu).
              </Typography>

              {webhookError && (
                <Alert severity="error" sx={{ mb: 2, borderRadius: 3 }}>
                  {webhookError}
                </Alert>
              )}

              {webhookTestResult && (
                <Alert
                  severity={webhookTestResult.ok ? "success" : "warning"}
                  sx={{ mb: 2, borderRadius: 3 }}
                >
                  Kết quả kiểm tra Webhook: HTTP {webhookTestResult.status} (
                  {webhookTestResult.ok ? "Hoạt động tốt" : "Không hợp lệ hoặc bị chặn"})
                </Alert>
              )}

              <Box component="form" onSubmit={handleSaveByoWebhook}>
                <Stack spacing={2}>
                  <TextField
                    size="small"
                    fullWidth
                    type="url"
                    label="Discord Webhook URL"
                    placeholder="https://discord.com/api/webhooks/…"
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    slotProps={{
                      htmlInput: {
                        "data-testid": "byo-webhook-input",
                        spellCheck: false,
                        autoCapitalize: "none",
                      },
                    }}
                  />
                  <Stack direction="row" spacing={1.25} useFlexGap sx={{ flexWrap: "wrap" }}>
                    <Button
                      type="submit"
                      variant="contained"
                      disabled={savingWebhook || !webhookUrl.trim()}
                      startIcon={savingWebhook ? <CircularProgress size={16} color="inherit" /> : undefined}
                      data-testid="byo-webhook-save-btn"
                    >
                      {savingWebhook ? "Đang lưu…" : "Lưu Webhook"}
                    </Button>
                    {user.byoWebhookConfigured && (
                      <>
                        <Button
                          variant="outlined"
                          onClick={() => void handleTestByoWebhook()}
                          disabled={testingWebhook}
                          startIcon={testingWebhook ? <CircularProgress size={16} color="inherit" /> : undefined}
                          data-testid="byo-webhook-test-btn"
                        >
                          {testingWebhook ? "Đang kiểm tra…" : "Kiểm tra kết nối"}
                        </Button>
                        <Button
                          variant="outlined"
                          color="error"
                          startIcon={<DeleteOutlineRoundedIcon />}
                          onClick={() => void handleClearByoWebhook()}
                          disabled={savingWebhook}
                          data-testid="byo-webhook-clear-btn"
                        >
                          Gỡ bỏ
                        </Button>
                      </>
                    )}
                  </Stack>
                </Stack>
              </Box>
            </CardContent>
          </Card>
        )}
      </Stack>
    </Box>
  );
}
