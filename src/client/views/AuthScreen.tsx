import AdminPanelSettingsRoundedIcon from "@mui/icons-material/AdminPanelSettingsRounded";
import CloudQueueRoundedIcon from "@mui/icons-material/CloudQueueRounded";
import DarkModeRoundedIcon from "@mui/icons-material/DarkModeRounded";
import LightModeRoundedIcon from "@mui/icons-material/LightModeRounded";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import PersonOutlineRoundedIcon from "@mui/icons-material/PersonOutlineRounded";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useColorScheme } from "@mui/material/styles";
import { type FormEvent, useState } from "react";
import type { UserPublic } from "../../shared/types.js";
import { login, register, setupAdmin } from "../api.js";

export interface AuthScreenProps {
  needsSetup: boolean;
  allowPublicSignup: boolean;
  onAuthenticated: (user: UserPublic) => void;
}

export function AuthScreen({
  needsSetup,
  allowPublicSignup,
  onAuthenticated,
}: AuthScreenProps) {
  const { mode, systemMode, setMode } = useColorScheme();
  const effectiveMode = mode === "system" ? systemMode ?? "light" : mode ?? "light";

  const [tab, setTab] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isRegisterMode = !needsSetup && allowPublicSignup && tab === "register";

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setError("Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.");
      return;
    }

    if ((needsSetup || isRegisterMode) && confirmPassword && password !== confirmPassword) {
      setError("Mật khẩu xác nhận không khớp.");
      return;
    }

    setSubmitting(true);
    try {
      const result = needsSetup
        ? await setupAdmin(trimmedUser, password)
        : isRegisterMode
          ? await register(trimmedUser, password)
          : await login(trimmedUser, password);
      onAuthenticated(result.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Đăng nhập thất bại");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Box
      sx={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        bgcolor: "background.default",
        p: 2,
        position: "relative",
      }}
    >
      <Box sx={{ position: "fixed", top: 16, right: 16 }}>
        <Tooltip title={effectiveMode === "dark" ? "Chế độ sáng" : "Chế độ tối"}>
          <IconButton
            onClick={() => setMode(effectiveMode === "dark" ? "light" : "dark")}
            aria-label="Đổi giao diện sáng tối"
          >
            {effectiveMode === "dark" ? <LightModeRoundedIcon /> : <DarkModeRoundedIcon />}
          </IconButton>
        </Tooltip>
      </Box>

      <Card
        sx={{
          width: "100%",
          maxWidth: 440,
          borderRadius: 7,
          bgcolor: "background.paper",
          boxShadow: "0 12px 40px rgba(0, 0, 0, 0.08)",
        }}
      >
        <CardContent sx={{ p: { xs: 3, sm: 4 } }}>
          <Stack spacing={1.5} sx={{ alignItems: "center", mb: 3 }}>
            <Box
              sx={{
                width: 56,
                height: 56,
                borderRadius: 4,
                bgcolor: "primaryContainer",
                color: "onPrimaryContainer",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {needsSetup ? (
                <AdminPanelSettingsRoundedIcon sx={{ fontSize: 30 }} />
              ) : (
                <CloudQueueRoundedIcon sx={{ fontSize: 30 }} />
              )}
            </Box>
            <Typography variant="h5" align="center">
              DiscordVault
            </Typography>
            <Typography variant="body2" color="text.secondary" align="center">
              {needsSetup
                ? "Thiết lập tài khoản Quản trị viên đầu tiên để bắt đầu sử dụng hệ thống."
                : isRegisterMode
                  ? "Tạo tài khoản mới để lưu trữ và chia sẻ tệp mã hóa."
                  : "Đăng nhập để truy cập kho lưu trữ đám mây mã hóa của bạn."}
            </Typography>
          </Stack>

          {!needsSetup && allowPublicSignup && (
            <Tabs
              value={tab}
              onChange={(_, v) => {
                setTab(v);
                setError(null);
              }}
              variant="fullWidth"
              sx={{ mb: 2.5 }}
            >
              <Tab value="login" label="Đăng nhập" data-testid="auth-tab-login" />
              <Tab value="register" label="Đăng ký" data-testid="auth-tab-register" />
            </Tabs>
          )}

          {error && (
            <Alert severity="error" sx={{ mb: 2, borderRadius: 3 }} data-testid="auth-error">
              {error}
            </Alert>
          )}

          <Box component="form" onSubmit={handleSubmit} noValidate>
            <Stack spacing={2}>
              <TextField
                fullWidth
                required
                label="Tên đăng nhập"
                autoComplete="username"
                autoFocus
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                helperText={
                  needsSetup || isRegisterMode
                    ? "3-32 ký tự (chữ cái, số, ., _, -)"
                    : undefined
                }
                slotProps={{
                  htmlInput: { "data-testid": "auth-username" },
                  input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <PersonOutlineRoundedIcon fontSize="small" color="action" />
                      </InputAdornment>
                    ),
                  },
                }}
              />

              <TextField
                fullWidth
                required
                type="password"
                label="Mật khẩu"
                autoComplete={needsSetup || isRegisterMode ? "new-password" : "current-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                helperText={
                  needsSetup || isRegisterMode ? "Tối thiểu 8 ký tự" : undefined
                }
                slotProps={{
                  htmlInput: { "data-testid": "auth-password" },
                  input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <LockOutlinedIcon fontSize="small" color="action" />
                      </InputAdornment>
                    ),
                  },
                }}
              />

              {(needsSetup || isRegisterMode) && (
                <TextField
                  fullWidth
                  type="password"
                  label="Xác nhận mật khẩu (tuỳ chọn)"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  slotProps={{
                    htmlInput: { "data-testid": "auth-confirm-password" },
                    input: {
                      startAdornment: (
                        <InputAdornment position="start">
                          <LockOutlinedIcon fontSize="small" color="action" />
                        </InputAdornment>
                      ),
                    },
                  }}
                />
              )}

              <Button
                type="submit"
                variant="contained"
                size="large"
                fullWidth
                disabled={submitting}
                data-testid="auth-submit"
                sx={{ py: 1.25, mt: 1 }}
              >
                {submitting
                  ? "Đang xử lý..."
                  : needsSetup
                    ? "Khởi tạo Quản trị viên"
                    : isRegisterMode
                      ? "Tạo tài khoản"
                      : "Đăng nhập"}
              </Button>
            </Stack>
          </Box>
        </CardContent>
      </Card>
    </Box>
  );
}
