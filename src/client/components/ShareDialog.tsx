import CloseRoundedIcon from "@mui/icons-material/CloseRounded";
import ContentCopyRoundedIcon from "@mui/icons-material/ContentCopyRounded";
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import LinkRoundedIcon from "@mui/icons-material/LinkRounded";
import LockRoundedIcon from "@mui/icons-material/LockRounded";
import PeopleRoundedIcon from "@mui/icons-material/PeopleRounded";
import PersonAddRoundedIcon from "@mui/icons-material/PersonAddRounded";
import ScheduleRoundedIcon from "@mui/icons-material/ScheduleRounded";
import VisibilityOffRoundedIcon from "@mui/icons-material/VisibilityOffRounded";
import VisibilityRoundedIcon from "@mui/icons-material/VisibilityRounded";
import Alert from "@mui/material/Alert";
import Autocomplete from "@mui/material/Autocomplete";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Divider from "@mui/material/Divider";
import FormControl from "@mui/material/FormControl";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import InputLabel from "@mui/material/InputLabel";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemSecondaryAction from "@mui/material/ListItemSecondaryAction";
import ListItemText from "@mui/material/ListItemText";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { AdapterDayjs } from "@mui/x-date-pickers/AdapterDayjs";
import { DateTimePicker } from "@mui/x-date-pickers/DateTimePicker";
import { LocalizationProvider } from "@mui/x-date-pickers/LocalizationProvider";
import dayjs, { type Dayjs } from "dayjs";
import { useCallback, useEffect, useState } from "react";
import type {
  InternalShareDto,
  NodeDto,
  PublicLinkDto,
  SharePermission,
} from "../../shared/types.js";
import {
  type DirectoryUser,
  createPublicLink,
  getUserDirectory,
  listMyShares,
  revokeInternalShare,
  revokePublicLink,
  upsertInternalShare,
} from "../api.js";
import { copyToClipboard, formatDate } from "../utils/format.js";

export interface ShareDialogProps {
  open: boolean;
  node: NodeDto | null;
  onClose: () => void;
  onNotify: (message: string, severity?: "success" | "error" | "info") => void;
}

export function ShareDialog({ open, node, onClose, onNotify }: ShareDialogProps) {
  const [tab, setTab] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [publicLinks, setPublicLinks] = useState<PublicLinkDto[]>([]);
  const [internalShares, setInternalShares] = useState<InternalShareDto[]>([]);
  const [directory, setDirectory] = useState<DirectoryUser[]>([]);

  // Public link creation form
  const [linkPassword, setLinkPassword] = useState("");
  const [showLinkPassword, setShowLinkPassword] = useState(false);
  const [expiresAt, setExpiresAt] = useState<Dayjs | null>(null);
  const [creatingLink, setCreatingLink] = useState(false);

  // Internal share form
  const [targetUsername, setTargetUsername] = useState("");
  const [permission, setPermission] = useState<SharePermission>("read");
  const [addingInternal, setAddingInternal] = useState(false);

  const loadData = useCallback(async () => {
    if (!node) return;
    setLoading(true);
    setError(null);
    try {
      const [sharesRes, dirRes] = await Promise.all([
        listMyShares(node.id),
        getUserDirectory(),
      ]);
      setPublicLinks(sharesRes.publicLinks);
      setInternalShares(sharesRes.internalShares);
      setDirectory(dirRes.users);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tải danh sách chia sẻ");
    } finally {
      setLoading(false);
    }
  }, [node]);

  useEffect(() => {
    if (open && node) {
      setTab(0);
      setLinkPassword("");
      setShowLinkPassword(false);
      setExpiresAt(null);
      setTargetUsername("");
      setPermission("read");
      void loadData();
    }
  }, [open, node, loadData]);

  const handleCreatePublicLink = async () => {
    if (!node) return;
    setCreatingLink(true);
    setError(null);
    try {
      const payload: { nodeId: string; password?: string; expiresAt?: string } = {
        nodeId: node.id,
      };
      if (linkPassword.trim()) payload.password = linkPassword.trim();
      if (expiresAt && expiresAt.isValid()) payload.expiresAt = expiresAt.toISOString();

      const { link } = await createPublicLink(payload);
      setPublicLinks((prev) => [link, ...prev]);
      setLinkPassword("");
      setExpiresAt(null);
      const url = `${window.location.origin}/s/${link.token}`;
      await copyToClipboard(url);
      onNotify("Đã tạo và sao chép liên kết chia sẻ công khai", "success");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tạo liên kết công khai");
    } finally {
      setCreatingLink(false);
    }
  };

  const handleRevokePublicLink = async (id: string) => {
    try {
      await revokePublicLink(id);
      setPublicLinks((prev) => prev.filter((l) => l.id !== id));
      onNotify("Đã thu hồi liên kết công khai", "info");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể thu hồi liên kết");
    }
  };

  const handleUpsertInternal = async () => {
    if (!node || !targetUsername.trim()) return;
    setAddingInternal(true);
    setError(null);
    try {
      await upsertInternalShare(node.id, targetUsername.trim(), permission);
      setTargetUsername("");
      await loadData();
      onNotify("Đã cập nhật chia sẻ nội bộ", "success");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể chia sẻ với người dùng này");
    } finally {
      setAddingInternal(false);
    }
  };

  const handleRevokeInternal = async (id: string) => {
    try {
      await revokeInternalShare(id);
      setInternalShares((prev) => prev.filter((s) => s.id !== id));
      onNotify("Đã thu hồi quyền chia sẻ nội bộ", "info");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể thu hồi chia sẻ");
    }
  };

  const handleCopyUrl = async (token: string) => {
    const url = `${window.location.origin}/s/${token}`;
    const ok = await copyToClipboard(url);
    onNotify(ok ? "Đã sao chép liên kết" : "Không thể sao chép liên kết", ok ? "success" : "error");
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth data-testid="dialog-share">
      <DialogTitle sx={{ pb: 0 }}>
        <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between" }}>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="h6" noWrap>
              Chia sẻ "{node?.name}"
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {node?.type === "folder" ? "Thư mục" : "Tệp tin"} — quản lý liên kết công khai và người dùng nội bộ
            </Typography>
          </Box>
          <IconButton onClick={onClose} aria-label="Đóng">
            <CloseRoundedIcon />
          </IconButton>
        </Stack>

        <Tabs
          value={tab}
          onChange={(_, v) => setTab(v)}
          variant="scrollable"
          scrollButtons="auto"
          sx={{ mt: 1.5 }}
        >
          <Tab
            icon={<LinkRoundedIcon fontSize="small" />}
            iconPosition="start"
            label={`Link công khai (${publicLinks.length})`}
            data-testid="share-tab-public"
          />
          <Tab
            icon={<PeopleRoundedIcon fontSize="small" />}
            iconPosition="start"
            label={`Chia sẻ nội bộ (${internalShares.length})`}
            data-testid="share-tab-internal"
          />
        </Tabs>
      </DialogTitle>

      <DialogContent sx={{ pt: 2.5 }}>
        {error && (
          <Alert severity="error" sx={{ mb: 2, borderRadius: 3 }} onClose={() => setError(null)}>
            {error}
          </Alert>
        )}

        {loading ? (
          <Stack sx={{ alignItems: "center", py: 4 }}>
            <CircularProgress size={32} />
          </Stack>
        ) : tab === 0 ? (
          <LocalizationProvider dateAdapter={AdapterDayjs}>
            <Stack spacing={2}>
              <Box
                sx={{
                  p: 2,
                  borderRadius: 2,
                  bgcolor: "surfaceContainer",
                }}
              >
                <Typography variant="subtitle2" sx={{ mb: 1.5 }}>
                  Tạo liên kết chia sẻ mới
                </Typography>
                <Stack spacing={1.5}>
                  <TextField
                    size="small"
                    fullWidth
                    label="Mật khẩu bảo vệ (tuỳ chọn)"
                    type={showLinkPassword ? "text" : "password"}
                    autoComplete="new-password"
                    value={linkPassword}
                    onChange={(e) => setLinkPassword(e.target.value)}
                    placeholder="Để trống nếu không đặt mật khẩu"
                    slotProps={{
                      htmlInput: { "data-testid": "share-public-password" },
                      input: {
                        endAdornment: (
                          <InputAdornment position="end">
                            <IconButton
                              edge="end"
                              size="small"
                              onClick={() => setShowLinkPassword((v) => !v)}
                              aria-label={showLinkPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                            >
                              {showLinkPassword ? (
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
                  <DateTimePicker
                    label="Hết hạn vào (tuỳ chọn)"
                    value={expiresAt}
                    onChange={(newValue) => setExpiresAt(newValue)}
                    minDateTime={dayjs().add(1, "minute")}
                    slotProps={{
                      textField: {
                        size: "small",
                        fullWidth: true,
                      },
                      actionBar: {
                        actions: ["clear", "accept"],
                      },
                    }}
                  />
                  <Button
                    variant="contained"
                    startIcon={
                      creatingLink ? <CircularProgress size={16} color="inherit" /> : <LinkRoundedIcon />
                    }
                    onClick={handleCreatePublicLink}
                    disabled={creatingLink}
                    data-testid="share-public-create"
                  >
                    {creatingLink ? "Đang tạo…" : "Tạo liên kết công khai"}
                  </Button>
                </Stack>
              </Box>

              <Divider />

              <Typography variant="subtitle2" color="text.secondary">
                Liên kết đang hoạt động
              </Typography>
              {publicLinks.length === 0 ? (
                <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                  Chưa có liên kết công khai nào cho mục này.
                </Typography>
              ) : (
                <List dense disablePadding>
                  {publicLinks.map((link) => {
                    const url = `${window.location.origin}/s/${link.token}`;
                    return (
                      <ListItem
                        key={link.id}
                        sx={{
                          mb: 1,
                          borderRadius: 3,
                          bgcolor: "surfaceContainer",
                          pr: 11,
                        }}
                      >
                        <ListItemText
                          primary={
                            <Typography
                              variant="body2"
                              noWrap
                              sx={{ fontWeight: 600 }}
                              data-testid={`public-link-url-${link.id}`}
                            >
                              {url}
                            </Typography>
                          }
                          secondary={
                            <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: "wrap", mt: 0.5 }}>
                              {link.hasPassword && (
                                <Chip
                                  size="small"
                                  icon={<LockRoundedIcon />}
                                  label="Có mật khẩu"
                                  color="primary"
                                  variant="outlined"
                                />
                              )}
                              {link.expiresAt && (
                                <Chip
                                  size="small"
                                  icon={<ScheduleRoundedIcon />}
                                  label={`Hết hạn: ${formatDate(link.expiresAt)}`}
                                />
                              )}
                              <Chip size="small" label={`${link.downloadCount} lượt tải`} />
                            </Stack>
                          }
                        />
                        <ListItemSecondaryAction>
                          <Tooltip title="Sao chép liên kết">
                            <IconButton
                              size="small"
                              onClick={() => void handleCopyUrl(link.token)}
                              aria-label="Sao chép liên kết công khai"
                              data-testid="share-public-copy"
                            >
                              <ContentCopyRoundedIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                          <Tooltip title="Thu hồi liên kết">
                            <IconButton
                              size="small"
                              color="error"
                              onClick={() => void handleRevokePublicLink(link.id)}
                              aria-label="Thu hồi liên kết công khai"
                            >
                              <DeleteOutlineRoundedIcon fontSize="small" />
                            </IconButton>
                          </Tooltip>
                        </ListItemSecondaryAction>
                      </ListItem>
                    );
                  })}
                </List>
              )}
            </Stack>
          </LocalizationProvider>
        ) : (
          <Stack spacing={2}>
            <Box
              sx={{
                p: 2,
                borderRadius: 2,
                bgcolor: "surfaceContainer",
              }}
            >
              <Typography variant="subtitle2" sx={{ mb: 1.5 }}>
                Thêm người dùng trong hệ thống
              </Typography>
              <Stack spacing={1.5}>
                <Autocomplete
                  freeSolo
                  options={directory.map((u) => u.username)}
                  inputValue={targetUsername}
                  onInputChange={(_, val) => setTargetUsername(val)}
                  renderInput={(params) => (
                    <TextField
                      {...params}
                      size="small"
                      label="Tên đăng nhập người nhận"
                      placeholder="Chọn hoặc nhập username..."
                      slotProps={{
                        ...params.slotProps,
                        htmlInput: {
                          ...params.slotProps.htmlInput,
                          "data-testid": "share-internal-username",
                        },
                      }}
                    />
                  )}
                />
                <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5}>
                  <FormControl size="small" sx={{ minWidth: { xs: "100%", sm: 160 } }}>
                    <InputLabel id="share-perm-label">Quyền hạn</InputLabel>
                    <Select
                      labelId="share-perm-label"
                      value={permission}
                      label="Quyền hạn"
                      onChange={(e) => setPermission(e.target.value as SharePermission)}
                      data-testid="share-internal-permission"
                    >
                      <MenuItem value="read">Chỉ xem (Read)</MenuItem>
                      <MenuItem value="write">Chỉnh sửa (Write)</MenuItem>
                    </Select>
                  </FormControl>
                  <Button
                    variant="contained"
                    fullWidth
                    startIcon={
                      addingInternal ? (
                        <CircularProgress size={16} color="inherit" />
                      ) : (
                        <PersonAddRoundedIcon />
                      )
                    }
                    onClick={handleUpsertInternal}
                    disabled={addingInternal || !targetUsername.trim()}
                    data-testid="share-internal-submit"
                  >
                    {addingInternal ? "Đang lưu…" : "Chia sẻ"}
                  </Button>
                </Stack>
              </Stack>
            </Box>

            <Divider />

            <Typography variant="subtitle2" color="text.secondary">
              Người dùng đang có quyền truy cập
            </Typography>
            {internalShares.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                Chưa chia sẻ nội bộ với người dùng nào.
              </Typography>
            ) : (
              <List dense disablePadding>
                {internalShares.map((s) => (
                  <ListItem
                    key={s.id}
                    sx={{
                      mb: 1,
                      borderRadius: 3,
                      bgcolor: "surfaceContainer",
                      pr: 7,
                    }}
                  >
                    <ListItemText
                      primary={
                        <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {s.targetUsername}
                          </Typography>
                          <Chip
                            size="small"
                            color={s.permission === "write" ? "primary" : "default"}
                            label={s.permission === "write" ? "Sửa" : "Xem"}
                          />
                        </Stack>
                      }
                      secondary={`Chia sẻ lúc ${formatDate(s.createdAt)}`}
                    />
                    <ListItemSecondaryAction>
                      <Tooltip title="Thu hồi quyền">
                        <IconButton
                          size="small"
                          color="error"
                          onClick={() => void handleRevokeInternal(s.id)}
                          aria-label={`Thu hồi quyền của ${s.targetUsername}`}
                        >
                          <DeleteOutlineRoundedIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                    </ListItemSecondaryAction>
                  </ListItem>
                ))}
              </List>
            )}
          </Stack>
        )}
      </DialogContent>
    </Dialog>
  );
}
