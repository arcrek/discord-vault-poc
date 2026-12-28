import AddRoundedIcon from "@mui/icons-material/AddRounded";
import CheckRoundedIcon from "@mui/icons-material/CheckRounded";
import CodeRoundedIcon from "@mui/icons-material/CodeRounded";
import ContentCopyRoundedIcon from "@mui/icons-material/ContentCopyRounded";
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import DnsRoundedIcon from "@mui/icons-material/DnsRounded";
import FolderOutlinedIcon from "@mui/icons-material/FolderOutlined";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import KeyRoundedIcon from "@mui/icons-material/KeyRounded";
import SyncAltRoundedIcon from "@mui/icons-material/SyncAltRounded";
import TerminalRoundedIcon from "@mui/icons-material/TerminalRounded";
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
import FormControlLabel from "@mui/material/FormControlLabel";
import IconButton from "@mui/material/IconButton";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Radio from "@mui/material/Radio";
import RadioGroup from "@mui/material/RadioGroup";
import Select from "@mui/material/Select";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { DataGrid, type GridColDef } from "@mui/x-data-grid";
import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useMemo, useState } from "react";
import type {
  CreateS3AccessKeyResponse,
  FolderTreeItem,
  S3AccessKeyDto,
  S3AccessKeyScope,
  S3ConfigInfo,
  UserPublic,
} from "../../shared/types.js";
import {
  createS3AccessKey,
  getS3ConfigInfo,
  listS3AccessKeys,
  revokeS3AccessKey,
} from "../api.js";
import { copyToClipboard, formatDate } from "../utils/format.js";

const S3_BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const MONOSPACE_FONT = "ui-monospace, SFMono-Regular, Menlo, monospace";

export interface S3SettingsViewProps {
  user: UserPublic;
  folderTree: FolderTreeItem[];
  onNotify: (message: string, severity?: "success" | "error" | "info") => void;
}

export function S3SettingsView({ user, folderTree, onNotify }: S3SettingsViewProps) {
  const [s3Config, setS3Config] = useState<S3ConfigInfo | null>(null);
  const [configLoading, setConfigLoading] = useState(true);

  const [accessKeys, setAccessKeys] = useState<S3AccessKeyDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<S3AccessKeyScope>("write");
  const [bucketMode, setBucketMode] = useState<"all" | "selected">("all");
  const [selectedBuckets, setSelectedBuckets] = useState<string[]>([]);
  const [customBucketInput, setCustomBucketInput] = useState("");
  const [creating, setCreating] = useState(false);
  const [newSecret, setNewSecret] = useState<CreateS3AccessKeyResponse | null>(null);

  const [guideTab, setGuideTab] = useState(0);

  const loadData = useCallback(async () => {
    setLoading(true);
    setConfigLoading(true);
    setError(null);

    const [configRes, keysRes] = await Promise.allSettled([
      getS3ConfigInfo(),
      listS3AccessKeys(),
    ]);

    if (configRes.status === "fulfilled") {
      setS3Config(configRes.value);
    } else {
      setS3Config(null);
    }
    setConfigLoading(false);

    if (keysRes.status === "fulfilled") {
      setAccessKeys(keysRes.value.accessKeys);
    } else {
      const reason = keysRes.reason;
      setError(
        reason instanceof Error ? reason.message : "Không thể tải danh sách S3 Access Key"
      );
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const s3Region = s3Config?.region || "us-east-1";

  const s3Endpoint = useMemo(() => {
    if (s3Config?.host) {
      return `${window.location.protocol}//${s3Config.host}`;
    }
    if (s3Config?.pathPrefix) {
      const normalizedPrefix = s3Config.pathPrefix.startsWith("/")
        ? s3Config.pathPrefix
        : `/${s3Config.pathPrefix}`;
      return `${window.location.origin}${normalizedPrefix}`;
    }
    return `${window.location.origin}/s3`;
  }, [s3Config]);

  const existingValidBuckets = useMemo(() => {
    const names = folderTree
      .filter((f) => f.parentId === null && S3_BUCKET_NAME_REGEX.test(f.name))
      .map((f) => f.name);
    return Array.from(new Set(names)).sort((a, b) => a.localeCompare(b));
  }, [folderTree]);

  const existingValidBucketSet = useMemo(
    () => new Set(existingValidBuckets),
    [existingValidBuckets]
  );

  const customSelectedBuckets = useMemo(
    () => selectedBuckets.filter((b) => !existingValidBucketSet.has(b)),
    [selectedBuckets, existingValidBucketSet]
  );

  const trimmedCustomBucket = customBucketInput.trim();
  const isCustomBucketValid = S3_BUCKET_NAME_REGEX.test(trimmedCustomBucket);
  const isCustomBucketDuplicate =
    trimmedCustomBucket.length > 0 && selectedBuckets.includes(trimmedCustomBucket);
  const customBucketError =
    trimmedCustomBucket.length > 0 && !isCustomBucketValid
      ? "Tên bucket phải dài 3–63 ký tự, chỉ gồm chữ thường (a-z), số (0-9), dấu '-' và bắt đầu/kết thúc bằng chữ hoặc số."
      : isCustomBucketDuplicate
        ? "Bucket này đã có trong danh sách được chọn."
        : null;

  const handleCopy = useCallback(
    async (text: string, msg: string) => {
      const ok = await copyToClipboard(text);
      onNotify(ok ? msg : "Không thể sao chép", ok ? "success" : "error");
    },
    [onNotify]
  );

  const handleToggleBucket = (bucketName: string) => {
    setSelectedBuckets((prev) =>
      prev.includes(bucketName)
        ? prev.filter((b) => b !== bucketName)
        : [...prev, bucketName]
    );
  };

  const handleAddCustomBucket = () => {
    if (!trimmedCustomBucket || !isCustomBucketValid || isCustomBucketDuplicate) return;
    setSelectedBuckets((prev) => [...prev, trimmedCustomBucket]);
    setCustomBucketInput("");
  };

  const handleCustomBucketKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleAddCustomBucket();
    }
  };

  const isSubmitDisabled =
    creating ||
    !label.trim() ||
    (bucketMode === "selected" && selectedBuckets.length === 0);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = label.trim();
    if (!trimmed) return;
    if (bucketMode === "selected" && selectedBuckets.length === 0) return;

    setCreating(true);
    setError(null);
    try {
      const res = await createS3AccessKey({
        label: trimmed,
        scope,
        allowedBuckets: bucketMode === "all" ? null : selectedBuckets,
      });
      setAccessKeys((prev) => [res.accessKey, ...prev]);
      setNewSecret(res);
      setLabel("");
      setBucketMode("all");
      setSelectedBuckets([]);
      setCustomBucketInput("");
      onNotify("Đã tạo S3 Access Key mới", "success");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tạo S3 Access Key");
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = useCallback(
    async (id: string) => {
      try {
        await revokeS3AccessKey(id);
        setAccessKeys((prev) => prev.filter((k) => k.id !== id));
        onNotify("Đã thu hồi S3 Access Key", "info");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Không thể thu hồi S3 Access Key", "error");
      }
    },
    [onNotify]
  );

  const columns: GridColDef<S3AccessKeyDto>[] = useMemo(
    () => [
      {
        field: "label",
        headerName: "Nhãn ứng dụng",
        flex: 1.2,
        minWidth: 150,
      },
      {
        field: "accessKeyId",
        headerName: "Access Key ID",
        flex: 1.5,
        minWidth: 210,
        renderCell: (params) => (
          <Stack direction="row" spacing={0.5} sx={{ alignItems: "center", minWidth: 0 }}>
            <Typography
              variant="body2"
              noWrap
              sx={{ fontFamily: MONOSPACE_FONT, fontSize: "0.82rem" }}
            >
              {params.row.accessKeyId}
            </Typography>
            <Tooltip title="Sao chép Access Key ID">
              <IconButton
                size="small"
                tabIndex={params.tabIndex}
                aria-label={`Sao chép Access Key ID của ${params.row.label}`}
                onClick={() =>
                  void handleCopy(params.row.accessKeyId, "Đã sao chép Access Key ID")
                }
              >
                <ContentCopyRoundedIcon sx={{ fontSize: 15 }} />
              </IconButton>
            </Tooltip>
          </Stack>
        ),
      },
      {
        field: "scope",
        headerName: "Quyền",
        width: 125,
        renderCell: (params) => (
          <Chip
            size="small"
            color={params.row.scope === "write" ? "primary" : "default"}
            label={params.row.scope === "write" ? "Đọc & Ghi" : "Chỉ đọc"}
          />
        ),
      },
      {
        field: "allowedBuckets",
        headerName: "Phạm vi Bucket",
        flex: 1.4,
        minWidth: 185,
        sortable: false,
        renderCell: (params) => {
          const buckets = params.row.allowedBuckets;
          if (!buckets) {
            return <Chip size="small" variant="outlined" label="Tất cả bucket" />;
          }
          return (
            <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: "wrap", py: 0.5 }}>
              {buckets.map((bucket) => (
                <Chip
                  key={bucket}
                  size="small"
                  variant="outlined"
                  color="primary"
                  label={bucket}
                  sx={{ fontFamily: MONOSPACE_FONT, fontSize: "0.75rem" }}
                />
              ))}
            </Stack>
          );
        },
      },
      {
        field: "lastUsedAt",
        headerName: "Dùng gần nhất",
        width: 160,
        valueFormatter: (value) => (value ? formatDate(value as string) : "Chưa dùng"),
      },
      {
        field: "createdAt",
        headerName: "Ngày tạo",
        width: 160,
        valueFormatter: (value) => formatDate(value as string),
      },
      {
        field: "actions",
        headerName: "Thu hồi",
        width: 85,
        sortable: false,
        align: "right",
        headerAlign: "right",
        renderCell: (params) => (
          <Tooltip title="Thu hồi S3 Access Key">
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
    [handleCopy, handleRevoke]
  );

  const sampleAccessKeyId = newSecret?.accessKey.accessKeyId ?? "<ACCESS_KEY_ID>";
  const sampleBucket = existingValidBuckets[0] ?? "my-backups";

  const snippets = useMemo(() => {
    const awsCli = `# 1. Cấu hình profile riêng cho DiscordVault S3
aws configure set aws_access_key_id "${sampleAccessKeyId}" --profile discordvault
aws configure set aws_secret_access_key "<SECRET_ACCESS_KEY>" --profile discordvault
aws configure set region "${s3Region}" --profile discordvault
aws configure set s3.addressing_style path --profile discordvault

# 2. Liệt kê bucket, tạo bucket, tải lên & xóa đối tượng
aws s3 --profile discordvault --endpoint-url "${s3Endpoint}" ls
aws s3 --profile discordvault --endpoint-url "${s3Endpoint}" mb s3://${sampleBucket}
aws s3 --profile discordvault --endpoint-url "${s3Endpoint}" cp ./backup.tar.gz s3://${sampleBucket}/backup.tar.gz
aws s3 --profile discordvault --endpoint-url "${s3Endpoint}" rm s3://${sampleBucket}/backup.tar.gz

# 3. Tạo liên kết tải tạm thời (Presigned URL)
aws s3 --profile discordvault --endpoint-url "${s3Endpoint}" presign s3://${sampleBucket}/backup.tar.gz --expires-in 3600`;

    const rclone = `# Tạo remote S3 với chế độ path-style
rclone config create discordvault-s3 s3 \\
  provider=Other \\
  env_auth=false \\
  access_key_id="${sampleAccessKeyId}" \\
  secret_access_key="<SECRET_ACCESS_KEY>" \\
  endpoint="${s3Endpoint}" \\
  region="${s3Region}" \\
  force_path_style=true

# Liệt kê bucket và đồng bộ dữ liệu
rclone lsd discordvault-s3:
rclone copy ./local-folder discordvault-s3:${sampleBucket}/archive`;

    const awsSdk = `import {
  S3Client,
  ListBucketsCommand,
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const s3 = new S3Client({
  endpoint: "${s3Endpoint}",
  region: "${s3Region}",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.DV_S3_ACCESS_KEY_ID ?? "${sampleAccessKeyId}",
    secretAccessKey: process.env.DV_S3_SECRET_ACCESS_KEY ?? "<SECRET_ACCESS_KEY>",
  },
});

// Liệt kê các bucket hợp lệ
const { Buckets } = await s3.send(new ListBucketsCommand({}));

// Tải tệp lên bucket
await s3.send(
  new PutObjectCommand({
    Bucket: "${sampleBucket}",
    Key: "hello.txt",
    Body: "Xin chào DiscordVault S3!",
    ContentType: "text/plain",
  })
);

// Tạo Presigned URL tải xuống có hiệu lực 1 giờ
const downloadUrl = await getSignedUrl(
  s3,
  new GetObjectCommand({ Bucket: "${sampleBucket}", Key: "hello.txt" }),
  { expiresIn: 3600 }
);`;

    return [
      { label: "AWS CLI", code: awsCli, copyMsg: "Đã sao chép lệnh AWS CLI" },
      { label: "rclone", code: rclone, copyMsg: "Đã sao chép cấu hình rclone" },
      { label: "AWS SDK (Node.js)", code: awsSdk, copyMsg: "Đã sao chép mã nguồn AWS SDK" },
    ];
  }, [sampleAccessKeyId, sampleBucket, s3Endpoint, s3Region]);

  const activeSnippet = snippets[guideTab] ?? snippets[0]!;

  return (
    <Box sx={{ flex: 1, overflow: "auto", p: { xs: 2, md: 3 } }}>
      <Stack spacing={3} sx={{ maxWidth: 1000 }}>
        {/* Header */}
        <Box>
          <Typography component="h1" variant="h6">
            S3 API & Access Keys
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Kết nối DiscordVault qua giao thức tương thích Amazon S3 với AWS CLI, rclone và AWS SDK.
          </Typography>
        </Box>

        {s3Config && !s3Config.enabled && (
          <Alert severity="warning" sx={{ borderRadius: 3 }}>
            <AlertTitle>Cổng S3 API hiện đang tắt trên máy chủ</AlertTitle>
            Bạn vẫn có thể quản lý Access Key tại đây, nhưng các yêu cầu S3 sẽ bị từ chối cho đến khi quản trị viên bật lại S3 Gateway.
          </Alert>
        )}

        {/* Top Info Card */}
        <Card sx={{ bgcolor: "surfaceContainer" }}>
          <CardContent sx={{ p: 2.5 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 1.5 }}>
              <DnsRoundedIcon color="primary" />
              <Typography variant="subtitle1">Thông tin kết nối S3 API</Typography>
            </Stack>

            {configLoading ? (
              <Stack spacing={1.25} aria-busy="true" aria-label="Đang tải cấu hình S3">
                <Skeleton variant="rounded" height={40} sx={{ borderRadius: 2 }} />
                <Skeleton variant="rounded" height={28} width="65%" sx={{ borderRadius: 2 }} />
              </Stack>
            ) : (
              <Stack spacing={1.5}>
                <Stack
                  direction={{ xs: "column", sm: "row" }}
                  spacing={1.5}
                  sx={{ alignItems: { sm: "center" } }}
                >
                  <TextField
                    size="small"
                    fullWidth
                    label="Địa chỉ S3 Endpoint URL"
                    value={s3Endpoint}
                    slotProps={{
                      input: {
                        readOnly: true,
                        sx: { fontFamily: MONOSPACE_FONT, fontSize: "0.86rem" },
                      },
                      htmlInput: { "data-testid": "s3-endpoint-input" },
                    }}
                  />
                  <Button
                    variant="contained"
                    startIcon={<ContentCopyRoundedIcon />}
                    onClick={() => void handleCopy(s3Endpoint, "Đã sao chép địa chỉ S3 Endpoint")}
                    sx={{ flexShrink: 0 }}
                  >
                    Sao chép Endpoint
                  </Button>
                </Stack>

                <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap", alignItems: "center" }}>
                  <Chip
                    size="small"
                    color="primary"
                    variant="outlined"
                    label={`Region: ${s3Region}`}
                    onClick={() => void handleCopy(s3Region, "Đã sao chép S3 Region")}
                    deleteIcon={
                      <Tooltip title="Sao chép Region">
                        <ContentCopyRoundedIcon sx={{ fontSize: "15px !important" }} />
                      </Tooltip>
                    }
                    onDelete={() => void handleCopy(s3Region, "Đã sao chép S3 Region")}
                    data-testid="s3-region-chip"
                  />
                  <Chip size="small" color="secondary" variant="outlined" label="Path-style (forcePathStyle: true)" />
                  <Chip size="small" label={`Tài khoản: ${user.username}`} />
                </Stack>
              </Stack>
            )}

            <Divider sx={{ my: 2 }} />

            {/* Operational Notes */}
            <Box
              sx={{
                p: 1.75,
                borderRadius: 2,
                bgcolor: "background.paper",
                border: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
              }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 1 }}>
                <InfoOutlinedIcon fontSize="small" color="info" />
                <Typography variant="subtitle2">Lưu ý vận hành S3</Typography>
              </Stack>
              <Stack component="ul" spacing={0.75} sx={{ m: 0, pl: 2.25 }}>
                <Typography component="li" variant="body2" color="text.secondary">
                  Mỗi thư mục cấp 1 có tên hợp lệ chuẩn S3 (<code>a-z</code>, <code>0-9</code>, <code>-</code>, 3–63 ký tự) là 1 Bucket, đồng bộ trực tiếp với Drive &amp; WebDAV.
                </Typography>
                <Typography component="li" variant="body2" color="text.secondary">
                  <code>DeleteObject</code> / <code>DeleteObjects</code> qua S3 xóa vĩnh viễn và giải phóng quota ngay lập tức (không qua Thùng rác).
                </Typography>
              </Stack>
            </Box>
          </CardContent>
        </Card>

        {/* Create & Manage S3 Access Keys Card */}
        <Card>
          <CardContent sx={{ p: 2.5 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
              <KeyRoundedIcon color="primary" />
              <Typography variant="subtitle1">Quản lý S3 Access Key</Typography>
            </Stack>

            {error && (
              <Alert severity="error" sx={{ mb: 2, borderRadius: 3 }} onClose={() => setError(null)}>
                {error}
              </Alert>
            )}

            {/* One-time Secret Alert Banner */}
            {newSecret && (
              <Alert
                severity="success"
                sx={{ mb: 2.5, borderRadius: 3 }}
                onClose={() => setNewSecret(null)}
                data-testid="s3-secret-banner"
              >
                <AlertTitle>
                  S3 Access Key mới cho &ldquo;{newSecret.accessKey.label}&rdquo;
                </AlertTitle>
                <Typography variant="body2" sx={{ mb: 1.5, fontWeight: 600 }}>
                  Hãy sao chép Secret Access Key ngay bây giờ — khóa bí mật này sẽ không bao giờ được hiển thị lại sau khi bạn đóng thông báo hoặc tải lại trang.
                </Typography>
                <Stack spacing={1.25}>
                  <Stack
                    direction={{ xs: "column", sm: "row" }}
                    spacing={1}
                    sx={{ alignItems: { sm: "center" } }}
                  >
                    <Typography variant="caption" sx={{ minWidth: 130, fontWeight: 600 }}>
                      Access Key ID:
                    </Typography>
                    <Box
                      component="code"
                      data-testid="s3-created-access-key-id"
                      sx={{
                        px: 1.25,
                        py: 0.5,
                        borderRadius: 2,
                        bgcolor: "background.paper",
                        color: "text.primary",
                        border: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
                        fontFamily: MONOSPACE_FONT,
                        fontWeight: 700,
                        wordBreak: "break-all",
                      }}
                    >
                      {newSecret.accessKey.accessKeyId}
                    </Box>
                    <Button
                      color="inherit"
                      size="small"
                      startIcon={<ContentCopyRoundedIcon />}
                      onClick={() =>
                        void handleCopy(
                          newSecret.accessKey.accessKeyId,
                          "Đã sao chép Access Key ID"
                        )
                      }
                    >
                      Sao chép
                    </Button>
                  </Stack>

                  <Stack
                    direction={{ xs: "column", sm: "row" }}
                    spacing={1}
                    sx={{ alignItems: { sm: "center" } }}
                  >
                    <Typography variant="caption" sx={{ minWidth: 130, fontWeight: 600 }}>
                      Secret Access Key:
                    </Typography>
                    <Box
                      component="code"
                      data-testid="s3-created-secret-key"
                      sx={{
                        px: 1.25,
                        py: 0.5,
                        borderRadius: 2,
                        bgcolor: "background.paper",
                        color: "text.primary",
                        border: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
                        fontFamily: MONOSPACE_FONT,
                        fontWeight: 700,
                        wordBreak: "break-all",
                      }}
                    >
                      {newSecret.secretAccessKey}
                    </Box>
                    <Button
                      color="inherit"
                      size="small"
                      startIcon={<ContentCopyRoundedIcon />}
                      onClick={() =>
                        void handleCopy(
                          newSecret.secretAccessKey,
                          "Đã sao chép Secret Access Key"
                        )
                      }
                    >
                      Sao chép
                    </Button>
                  </Stack>
                </Stack>
              </Alert>
            )}

            {/* Create Form */}
            <Box component="form" onSubmit={handleCreate} sx={{ mb: 2.5 }}>
              <Stack spacing={2}>
                <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5}>
                  <TextField
                    size="small"
                    fullWidth
                    label="Nhãn ứng dụng / dịch vụ"
                    placeholder="VD: rclone-backup, app-backend, media-sync…"
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                    slotProps={{
                      htmlInput: { "data-testid": "s3-label-input", autoComplete: "off" },
                    }}
                  />
                  <FormControl size="small" sx={{ minWidth: 170 }}>
                    <InputLabel id="s3-scope-label">Quyền hạn</InputLabel>
                    <Select
                      labelId="s3-scope-label"
                      value={scope}
                      label="Quyền hạn"
                      onChange={(e) => setScope(e.target.value as S3AccessKeyScope)}
                      data-testid="s3-scope-select"
                    >
                      <MenuItem value="write">Đọc &amp; Ghi (Write)</MenuItem>
                      <MenuItem value="read">Chỉ đọc (Read)</MenuItem>
                    </Select>
                  </FormControl>
                  <Button
                    type="submit"
                    variant="contained"
                    disabled={isSubmitDisabled}
                    startIcon={
                      creating ? <CircularProgress size={16} color="inherit" /> : undefined
                    }
                    data-testid="s3-create-btn"
                    sx={{ flexShrink: 0 }}
                  >
                    {creating ? "Đang tạo…" : "Tạo Access Key"}
                  </Button>
                </Stack>

                {/* Bucket Restriction Selector */}
                <Box
                  sx={{
                    p: 2,
                    borderRadius: 2,
                    bgcolor: "surfaceContainer",
                    border: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
                  }}
                >
                  <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
                    Giới hạn phạm vi Bucket
                  </Typography>
                  <RadioGroup
                    row
                    value={bucketMode}
                    onChange={(e) => setBucketMode(e.target.value as "all" | "selected")}
                    aria-label="Phạm vi bucket cho S3 Access Key"
                  >
                    <FormControlLabel
                      value="all"
                      control={<Radio size="small" />}
                      label={
                        <Typography variant="body2">Tất cả bucket hợp lệ</Typography>
                      }
                      data-testid="s3-bucket-mode-all"
                    />
                    <FormControlLabel
                      value="selected"
                      control={<Radio size="small" />}
                      label={
                        <Typography variant="body2">Chỉ định bucket cụ thể</Typography>
                      }
                      data-testid="s3-bucket-mode-selected"
                    />
                  </RadioGroup>

                  {bucketMode === "selected" && (
                    <Stack spacing={1.5} sx={{ mt: 1.5 }}>
                      {/* Existing top-level S3-compatible folders */}
                      <Box>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ display: "block", mb: 0.75, fontWeight: 600 }}
                        >
                          Thư mục cấp 1 hợp lệ chuẩn S3 hiện có ({existingValidBuckets.length})
                        </Typography>
                        {existingValidBuckets.length > 0 ? (
                          <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: "wrap" }}>
                            {existingValidBuckets.map((bucket) => {
                              const isSelected = selectedBuckets.includes(bucket);
                              return (
                                <Chip
                                  key={bucket}
                                  size="small"
                                  clickable
                                  icon={
                                    isSelected ? (
                                      <CheckRoundedIcon fontSize="small" />
                                    ) : (
                                      <FolderOutlinedIcon fontSize="small" />
                                    )
                                  }
                                  label={bucket}
                                  color={isSelected ? "primary" : "default"}
                                  variant={isSelected ? "filled" : "outlined"}
                                  onClick={() => handleToggleBucket(bucket)}
                                  sx={{ fontFamily: MONOSPACE_FONT }}
                                />
                              );
                            })}
                          </Stack>
                        ) : (
                          <Typography variant="body2" color="text.secondary">
                            Chưa có thư mục cấp 1 nào đạt chuẩn tên bucket S3. Bạn có thể nhập tên bucket tùy chỉnh bên dưới để cấp quyền trước.
                          </Typography>
                        )}
                      </Box>

                      {/* Custom bucket input for pre-scoping */}
                      <Box>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ display: "block", mb: 0.75, fontWeight: 600 }}
                        >
                          Hoặc thêm tên bucket tùy chỉnh (dùng khi sắp tạo bằng <code>aws s3 mb</code>)
                        </Typography>
                        <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ alignItems: "flex-start" }}>
                          <TextField
                            size="small"
                            fullWidth
                            placeholder="VD: app-backups-2026"
                            value={customBucketInput}
                            onChange={(e) => setCustomBucketInput(e.target.value)}
                            onKeyDown={handleCustomBucketKeyDown}
                            error={Boolean(customBucketError)}
                            helperText={
                              customBucketError ??
                              "Chỉ dùng a-z, 0-9 và dấu '-', dài 3–63 ký tự."
                            }
                            slotProps={{
                              htmlInput: {
                                "data-testid": "s3-custom-bucket-input",
                                autoComplete: "off",
                              },
                            }}
                          />
                          <Button
                            type="button"
                            variant="outlined"
                            startIcon={<AddRoundedIcon />}
                            disabled={
                              !trimmedCustomBucket ||
                              !isCustomBucketValid ||
                              isCustomBucketDuplicate
                            }
                            onClick={handleAddCustomBucket}
                            data-testid="s3-add-custom-bucket-btn"
                            sx={{ flexShrink: 0, height: 40 }}
                          >
                            Thêm bucket
                          </Button>
                        </Stack>
                      </Box>

                      {/* Custom added buckets preview */}
                      {customSelectedBuckets.length > 0 && (
                        <Box>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ display: "block", mb: 0.75, fontWeight: 600 }}
                          >
                            Bucket tùy chỉnh đã thêm
                          </Typography>
                          <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: "wrap" }}>
                            {customSelectedBuckets.map((bucket) => (
                              <Chip
                                key={bucket}
                                size="small"
                                color="primary"
                                label={bucket}
                                onDelete={() => handleToggleBucket(bucket)}
                                sx={{ fontFamily: MONOSPACE_FONT }}
                              />
                            ))}
                          </Stack>
                        </Box>
                      )}

                      {selectedBuckets.length === 0 ? (
                        <Typography variant="caption" color="warning.main" sx={{ fontWeight: 600 }}>
                          Vui lòng chọn hoặc thêm ít nhất 1 bucket trước khi tạo Access Key.
                        </Typography>
                      ) : (
                        <Typography variant="caption" color="text.secondary">
                          Đã chọn {selectedBuckets.length} bucket cho khóa này.
                        </Typography>
                      )}
                    </Stack>
                  )}
                </Box>
              </Stack>
            </Box>

            {/* Access Keys DataGrid */}
            {loading ? (
              <Stack spacing={1.25} aria-busy="true" aria-label="Đang tải danh sách S3 Access Key">
                <Skeleton variant="rounded" height={44} sx={{ borderRadius: 3 }} />
                <Skeleton variant="rounded" height={48} sx={{ borderRadius: 2 }} />
                <Skeleton variant="rounded" height={48} sx={{ borderRadius: 2 }} />
              </Stack>
            ) : accessKeys.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
                Bạn chưa tạo S3 Access Key nào.
              </Typography>
            ) : (
              <DataGrid
                rows={accessKeys}
                columns={columns}
                getRowId={(r) => r.id}
                getRowHeight={() => "auto"}
                disableRowSelectionOnClick
                pageSizeOptions={[10, 25]}
                initialState={{ pagination: { paginationModel: { pageSize: 10, page: 0 } } }}
                sx={{
                  border: "none",
                  "& .MuiDataGrid-columnHeaders": {
                    bgcolor: "surfaceContainer",
                    borderRadius: 1,
                  },
                  "& .MuiDataGrid-cell": {
                    display: "flex",
                    alignItems: "center",
                    py: 1,
                  },
                }}
              />
            )}
          </CardContent>
        </Card>

        {/* Quick Setup Guide Card */}
        <Card sx={{ bgcolor: "surfaceContainer" }}>
          <CardContent sx={{ p: 2.5 }}>
            <Stack
              direction={{ xs: "column", sm: "row" }}
              spacing={1}
              sx={{
                alignItems: { sm: "center" },
                justifyContent: "space-between",
                mb: 1.5,
              }}
            >
              <Box>
                <Typography variant="subtitle1">Hướng dẫn cấu hình nhanh</Typography>
                <Typography variant="body2" color="text.secondary">
                  Đoạn mã bên dưới tự động điền sẵn Endpoint và Region hiện tại của máy chủ.
                </Typography>
              </Box>
              <Button
                size="small"
                variant="outlined"
                startIcon={<ContentCopyRoundedIcon />}
                onClick={() => void handleCopy(activeSnippet.code, activeSnippet.copyMsg)}
                data-testid="s3-copy-snippet-btn"
                sx={{ flexShrink: 0, alignSelf: { xs: "flex-start", sm: "center" } }}
              >
                Sao chép mã
              </Button>
            </Stack>

            <Tabs
              value={guideTab}
              onChange={(_, v) => setGuideTab(v)}
              variant="scrollable"
              scrollButtons="auto"
              sx={{ mb: 1.5 }}
            >
              <Tab
                icon={<TerminalRoundedIcon fontSize="small" />}
                iconPosition="start"
                label="AWS CLI"
              />
              <Tab
                icon={<SyncAltRoundedIcon fontSize="small" />}
                iconPosition="start"
                label="rclone"
              />
              <Tab
                icon={<CodeRoundedIcon fontSize="small" />}
                iconPosition="start"
                label="AWS SDK (Node.js)"
              />
            </Tabs>

            <Box
              sx={{
                p: 2,
                borderRadius: 2,
                bgcolor: "background.paper",
                border: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
              }}
            >
              <Box
                component="pre"
                sx={{
                  m: 0,
                  fontSize: "0.82rem",
                  lineHeight: 1.55,
                  overflowX: "auto",
                  fontFamily: MONOSPACE_FONT,
                }}
              >
                {activeSnippet.code}
              </Box>
            </Box>
          </CardContent>
        </Card>
      </Stack>
    </Box>
  );
}
