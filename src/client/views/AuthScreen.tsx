import AdminPanelSettingsRoundedIcon from "@mui/icons-material/AdminPanelSettingsRounded";
import CloudQueueRoundedIcon from "@mui/icons-material/CloudQueueRounded";
import DarkModeRoundedIcon from "@mui/icons-material/DarkModeRounded";
import LightModeRoundedIcon from "@mui/icons-material/LightModeRounded";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import PersonOutlineRoundedIcon from "@mui/icons-material/PersonOutlineRounded";
import VisibilityOffRoundedIcon from "@mui/icons-material/VisibilityOffRounded";
import VisibilityRoundedIcon from "@mui/icons-material/VisibilityRounded";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import CircularProgress from "@mui/material/CircularProgress";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useColorScheme } from "@mui/material/styles";
import { type FormEvent, useRef, useState } from "react";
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
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    username?: string;
    password?: string;
    confirmPassword?: string;
  }>({});

  const usernameRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const confirmRef = useRef<HTMLInputElement | null>(null);

  const isRegisterMode = !needsSetup && allowPublicSignup && tab === "register";

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedUser = username.trim();
    const nextFieldErrors: typeof fieldErrors = {};

    if (!trimmedUser) {
      nextFieldErrors.username = "Vui lòng nhập tên đăng nhập.";
    } else if ((needsSetup || isRegisterMode) && !/^[A-Za-z0-9._-]{3,32}$/.test(trimmedUser)) {
      nextFieldErrors.username = "Tên đăng nhập cần 3–32 ký tự (chữ cái, số, ., _, -).";
    }

    if (!password) {
      nextFieldErrors.password = "Vui lòng nhập mật khẩu.";
    } else if ((needsSetup || isRegisterMode) && password.length < 8) {
      nextFieldErrors.password = "Mật khẩu cần tối thiểu 8 ký tự.";
    }

    if ((needsSetup || isRegisterMode) && confirmPassword && password !== confirmPassword) {
      nextFieldErrors.confirmPassword = "Mật khẩu xác nhận không khớp.";
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);
      if (nextFieldErrors.username) {
        usernameRef.current?.focus();
      } else if (nextFieldErrors.password) {
        passwordRef.current?.focus();
      } else if (nextFieldErrors.confirmPassword) {
        confirmRef.current?.focus();
      }
      return;
    }

    setFieldErrors({});
    setSubmitting(true);
    try {
      const result = needsSetup
        ? await setupAdmin(trimmedUser, password)
        : isRegisterMode
          ? await register(trimmedUser, password)
          : await login(trimmedUser, password);
      onAuthenticated(result.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Đăng nhập thất bại. Vui lòng thử lại.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Box
      component="main"
      sx={{
        minHeight: "100dvh",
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
          borderRadius: 2,
          bgcolor: "background.paper",
          boxShadow: "0 8px 28px rgba(0, 0, 0, 0.08)",
        }}
      >
        <CardContent sx={{ p: { xs: 3, sm: 4 } }}>
          <Stack spacing={1.5} sx={{ alignItems: "center", mb: 3 }}>
            <Box
              aria-hidden="true"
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
              {needsSetup ? (
                <AdminPanelSettingsRoundedIcon sx={{ fontSize: 30 }} />
              ) : (
                <CloudQueueRoundedIcon sx={{ fontSize: 30 }} />
              )}
            </Box>
            <Typography component="h1" variant="h5" align="center" translate="no">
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
                setShowPassword(false);
                setError(null);
                setFieldErrors({});
              }}
              variant="fullWidth"
              sx={{ mb: 2.5 }}
            >
              <Tab value="login" label="Đăng nhập" data-testid="auth-tab-login" />
              <Tab value="register" label="Đăng ký" data-testid="auth-tab-register" />
            </Tabs>
          )}

          {error && (
            <Alert severity="error" role="alert" sx={{ mb: 2, borderRadius: 3 }} data-testid="auth-error">
              {error}
            </Alert>
          )}

          <Box component="form" onSubmit={handleSubmit} noValidate>
            <Stack spacing={2}>
              <TextField
                fullWidth
                required
                name="username"
                label="Tên đăng nhập"
                autoComplete="username"
                inputRef={usernameRef}
                value={username}
                error={Boolean(fieldErrors.username)}
                onChange={(e) => {
                  setUsername(e.target.value);
                  if (fieldErrors.username) setFieldErrors((f) => ({ ...f, username: undefined }));
                }}
                helperText={
                  fieldErrors.username ??
                  (needsSetup || isRegisterMode ? "3–32 ký tự (chữ cái, số, ., _, -)" : undefined)
                }
                slotProps={{
                  htmlInput: {
                    "data-testid": "auth-username",
                    spellCheck: false,
                    autoCapitalize: "none",
                  },
                  input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <PersonOutlineRoundedIcon fontSize="small" color="action" aria-hidden="true" />
                      </InputAdornment>
                    ),
                  },
                }}
              />

              <TextField
                fullWidth
                required
                name="password"
                type={showPassword ? "text" : "password"}
                label="Mật khẩu"
                autoComplete={needsSetup || isRegisterMode ? "new-password" : "current-password"}
                inputRef={passwordRef}
                value={password}
                error={Boolean(fieldErrors.password)}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) setFieldErrors((f) => ({ ...f, password: undefined }));
                }}
                helperText={
                  fieldErrors.password ??
                  (needsSetup || isRegisterMode ? "Tối thiểu 8 ký tự" : undefined)
                }
                slotProps={{
                  htmlInput: { "data-testid": "auth-password" },
                  input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <LockOutlinedIcon fontSize="small" color="action" aria-hidden="true" />
                      </InputAdornment>
                    ),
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

              {(needsSetup || isRegisterMode) && (
                <TextField
                  fullWidth
                  name="confirmPassword"
                  type={showPassword ? "text" : "password"}
                  label="Xác nhận mật khẩu (tuỳ chọn)"
                  autoComplete="new-password"
                  inputRef={confirmRef}
                  value={confirmPassword}
                  error={Boolean(fieldErrors.confirmPassword)}
                  helperText={fieldErrors.confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    if (fieldErrors.confirmPassword) {
                      setFieldErrors((f) => ({ ...f, confirmPassword: undefined }));
                    }
                  }}
                  slotProps={{
                    htmlInput: { "data-testid": "auth-confirm-password" },
                    input: {
                      startAdornment: (
                        <InputAdornment position="start">
                          <LockOutlinedIcon fontSize="small" color="action" aria-hidden="true" />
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
                startIcon={submitting ? <CircularProgress size={18} color="inherit" /> : undefined}
                sx={{ py: 1.25, mt: 1 }}
              >
                {submitting
                  ? "Đang xử lý…"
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
