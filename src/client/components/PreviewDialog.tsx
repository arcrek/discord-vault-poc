import CloseRoundedIcon from "@mui/icons-material/CloseRounded";
import DownloadRoundedIcon from "@mui/icons-material/DownloadRounded";
import OpenInNewRoundedIcon from "@mui/icons-material/OpenInNewRounded";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useEffect, useState } from "react";
import { formatBytes, formatDate, getPreviewKind } from "../utils/format.js";
import { FileIcon } from "./FileIcon.js";

const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024; // 1 MiB

export interface PreviewTarget {
  name: string;
  mimeType: string;
  size: number;
  updatedAt?: string;
  contentUrl: string;
  downloadUrl: string;
}

export interface PreviewDialogProps {
  open: boolean;
  target: PreviewTarget | null;
  onClose: () => void;
}

export function PreviewDialog({ open, target, onClose }: PreviewDialogProps) {
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const [textError, setTextError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);

  const kind = target ? getPreviewKind(target.mimeType, target.name) : "unsupported";

  useEffect(() => {
    if (!open || !target || kind !== "text") {
      setTextContent(null);
      setTextError(null);
      setTruncated(false);
      setTextLoading(false);
      return;
    }

    let cancelled = false;
    setTextLoading(true);
    setTextError(null);
    setTextContent(null);

    const headers: Record<string, string> = {};
    const willTruncate = target.size > MAX_TEXT_PREVIEW_BYTES;
    if (willTruncate) {
      headers["Range"] = `bytes=0-${MAX_TEXT_PREVIEW_BYTES - 1}`;
    }

    const sep = target.contentUrl.includes("?") ? "&" : "?";
    fetch(`${target.contentUrl}${sep}preview=text`, { credentials: "include", headers })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Không thể tải nội dung tệp (${res.status})`);
        }
        const buf = await res.arrayBuffer();
        const capped =
          buf.byteLength > MAX_TEXT_PREVIEW_BYTES
            ? buf.slice(0, MAX_TEXT_PREVIEW_BYTES)
            : buf;
        const decoded = new TextDecoder("utf-8", { fatal: false }).decode(capped);
        if (!cancelled) {
          setTextContent(decoded);
          setTruncated(willTruncate || buf.byteLength > MAX_TEXT_PREVIEW_BYTES);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setTextError(err instanceof Error ? err.message : "Lỗi đọc tệp văn bản");
        }
      })
      .finally(() => {
        if (!cancelled) setTextLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, target, kind]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="lg"
      fullWidth
      data-testid="dialog-preview"
      slotProps={{
        paper: {
          sx: {
            maxHeight: "90dvh",
          },
        },
      }}
    >
      <DialogTitle sx={{ pb: 1.5 }}>
        <Stack direction="row" spacing={2} sx={{ alignItems: "center", justifyContent: "space-between" }}>
          <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", minWidth: 0 }}>
            {target && (
              <FileIcon
                type="file"
                mimeType={target.mimeType}
                name={target.name}
                sx={{ fontSize: 28, flexShrink: 0 }}
              />
            )}
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="h6" noWrap title={target?.name}>
                {target?.name}
              </Typography>
              {target && (
                <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap", mt: 0.5 }}>
                  <Chip size="small" label={formatBytes(target.size)} />
                  <Chip size="small" variant="outlined" label={target.mimeType || "application/octet-stream"} />
                  {target.updatedAt && (
                    <Chip size="small" variant="outlined" label={formatDate(target.updatedAt)} />
                  )}
                </Stack>
              )}
            </Box>
          </Stack>

          <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexShrink: 0 }}>
            {target && (
              <Button
                variant="contained"
                size="small"
                startIcon={<DownloadRoundedIcon />}
                component="a"
                href={target.downloadUrl}
                download={target.name}
                data-testid="preview-download-btn"
              >
                Tải xuống
              </Button>
            )}
            <IconButton onClick={onClose} aria-label="Đóng xem trước">
              <CloseRoundedIcon />
            </IconButton>
          </Stack>
        </Stack>
      </DialogTitle>

      <DialogContent dividers sx={{ p: 2.5, display: "flex", flexDirection: "column", alignItems: "center" }}>
        {!target ? null : kind === "video" ? (
          <Box
            component="video"
            controls
            autoPlay={false}
            src={target.contentUrl}
            sx={{
              width: "100%",
              maxHeight: "68vh",
              borderRadius: 3,
              bgcolor: "#000",
            }}
          />
        ) : kind === "audio" ? (
          <Stack
            spacing={3}
            sx={{
              alignItems: "center",
              width: "100%",
              py: 5,
              px: 3,
              borderRadius: 2,
              bgcolor: "surfaceContainer",
            }}
          >
            <FileIcon type="file" mimeType={target.mimeType} name={target.name} sx={{ fontSize: 64 }} />
            <Box component="audio" controls src={target.contentUrl} sx={{ width: "100%", maxWidth: 520 }} />
          </Stack>
        ) : kind === "image" ? (
          <Box
            component="img"
            src={target.contentUrl}
            alt={target.name}
            loading="eager"
            sx={{
              maxWidth: "100%",
              maxHeight: "68dvh",
              objectFit: "contain",
              borderRadius: 3,
            }}
          />
        ) : kind === "pdf" ? (
          <Box
            component="iframe"
            src={target.contentUrl}
            title={target.name}
            sandbox=""
            referrerPolicy="no-referrer"
            sx={{
              width: "100%",
              height: "68vh",
              border: "none",
              borderRadius: 3,
              bgcolor: "surfaceContainer",
            }}
          />
        ) : kind === "text" ? (
          <Box sx={{ width: "100%" }}>
            {textLoading && (
              <Stack sx={{ alignItems: "center", py: 6 }}>
                <CircularProgress />
              </Stack>
            )}
            {textError && <Alert severity="error">{textError}</Alert>}
            {truncated && (
              <Alert severity="info" sx={{ mb: 1.5, borderRadius: 3 }}>
                Tệp lớn hơn 1 MiB — đang hiển thị 1 MiB đầu tiên. Hãy tải xuống để xem toàn bộ.
              </Alert>
            )}
            {textContent !== null && (
              <Box
                component="pre"
                sx={{
                  m: 0,
                  p: 2.5,
                  borderRadius: 3,
                  bgcolor: "surfaceContainer",
                  overflow: "auto",
                  maxHeight: "62vh",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                  fontSize: "0.85rem",
                  lineHeight: 1.55,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                {textContent}
              </Box>
            )}
          </Box>
        ) : (
          <Stack
            spacing={2}
            sx={{
              alignItems: "center",
              py: 6,
              px: 4,
              borderRadius: 2,
              bgcolor: "surfaceContainer",
              width: "100%",
            }}
          >
            <FileIcon type="file" mimeType={target.mimeType} name={target.name} sx={{ fontSize: 64 }} />
            <Typography variant="subtitle1">
              Không hỗ trợ xem trước trực tiếp định dạng này
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Bạn có thể tải tệp về thiết bị hoặc mở trực tiếp trong tab mới.
            </Typography>
            <Stack direction="row" spacing={1.5}>
              <Button
                variant="contained"
                startIcon={<DownloadRoundedIcon />}
                component="a"
                href={target.downloadUrl}
                download={target.name}
              >
                Tải xuống ({formatBytes(target.size)})
              </Button>
              <Button
                variant="outlined"
                startIcon={<OpenInNewRoundedIcon />}
                component="a"
                href={target.contentUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                Mở tab mới
              </Button>
            </Stack>
          </Stack>
        )}
      </DialogContent>
    </Dialog>
  );
}
