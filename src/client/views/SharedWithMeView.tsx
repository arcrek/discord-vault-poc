import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import DownloadRoundedIcon from "@mui/icons-material/DownloadRounded";
import FolderOpenRoundedIcon from "@mui/icons-material/FolderOpenRounded";
import GroupOutlinedIcon from "@mui/icons-material/GroupOutlined";
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded";
import VisibilityRoundedIcon from "@mui/icons-material/VisibilityRounded";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ButtonBase from "@mui/material/ButtonBase";
import Chip from "@mui/material/Chip";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { DataGrid, type GridColDef } from "@mui/x-data-grid";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { InternalShareDto } from "../../shared/types.js";
import {
  listSharedWithMe,
  nodeContentUrl,
  revokeInternalShare,
} from "../api.js";
import { FileIcon } from "../components/FileIcon.js";
import { PreviewDialog, type PreviewTarget } from "../components/PreviewDialog.js";
import { formatBytes, formatDate } from "../utils/format.js";

export interface SharedWithMeViewProps {
  onOpenSharedFolder: (folderId: string) => void;
  onNotify: (message: string, severity?: "success" | "error" | "info") => void;
}

export function SharedWithMeView({ onOpenSharedFolder, onNotify }: SharedWithMeViewProps) {
  const [shares, setShares] = useState<InternalShareDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);

  const loadShares = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listSharedWithMe();
      setShares(res.shares);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tải danh sách được chia sẻ");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadShares();
  }, [loadShares]);

  const handleOpen = useCallback(
    (s: InternalShareDto) => {
      if (s.nodeType === "folder") {
        onOpenSharedFolder(s.nodeId);
      } else {
        setPreviewTarget({
          name: s.nodeName,
          mimeType: s.nodeMimeType,
          size: s.nodeSize,
          updatedAt: s.createdAt,
          contentUrl: nodeContentUrl(s.nodeId, false),
          downloadUrl: nodeContentUrl(s.nodeId, true),
        });
      }
    },
    [onOpenSharedFolder]
  );

  const handleLeaveShare = useCallback(
    async (s: InternalShareDto) => {
      try {
        await revokeInternalShare(s.id);
        setShares((prev) => prev.filter((item) => item.id !== s.id));
        onNotify(`Đã gỡ chia sẻ "${s.nodeName}"`, "info");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Không thể gỡ chia sẻ", "error");
      }
    },
    [onNotify]
  );

  const columns: GridColDef<InternalShareDto>[] = useMemo(
    () => [
      {
        field: "nodeName",
        headerName: "Tên mục",
        flex: 2,
        minWidth: 220,
        renderCell: (params) => {
          const s = params.row;
          return (
            <ButtonBase
              tabIndex={params.tabIndex}
              onClick={() => handleOpen(s)}
              sx={{
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-start",
                gap: 1.25,
                height: "100%",
                width: "100%",
                minWidth: 0,
                px: 0.5,
                borderRadius: 2,
                textAlign: "left",
              }}
            >
              <FileIcon
                type={s.nodeType}
                mimeType={s.nodeMimeType}
                name={s.nodeName}
                shared
                sx={{ flexShrink: 0 }}
              />
              <Typography variant="body2" noWrap sx={{ fontWeight: s.nodeType === "folder" ? 600 : 500 }}>
                {s.nodeName}
              </Typography>
            </ButtonBase>
          );
        },
      },
      {
        field: "ownerUsername",
        headerName: "Chủ sở hữu",
        width: 150,
      },
      {
        field: "permission",
        headerName: "Quyền",
        width: 110,
        renderCell: (params) => (
          <Chip
            size="small"
            color={params.row.permission === "write" ? "primary" : "default"}
            label={params.row.permission === "write" ? "Sửa" : "Xem"}
          />
        ),
      },
      {
        field: "nodeSize",
        headerName: "Kích thước",
        width: 120,
        align: "right",
        headerAlign: "right",
        valueFormatter: (_value, row) =>
          row.nodeType === "folder" ? "—" : formatBytes(row.nodeSize),
      },
      {
        field: "createdAt",
        headerName: "Ngày chia sẻ",
        width: 165,
        valueFormatter: (value) => formatDate(value as string),
      },
      {
        field: "actions",
        headerName: "Thao tác",
        width: 140,
        sortable: false,
        filterable: false,
        align: "right",
        headerAlign: "right",
        renderCell: (params) => {
          const s = params.row;
          return (
            <Stack direction="row" spacing={0.25} sx={{ alignItems: "center", justifyContent: "flex-end", height: "100%" }}>
              {s.nodeType === "folder" ? (
                <Tooltip title="Mở thư mục">
                  <IconButton
                    size="small"
                    tabIndex={params.tabIndex}
                    onClick={() => handleOpen(s)}
                    aria-label={`Mở thư mục ${s.nodeName}`}
                  >
                    <FolderOpenRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              ) : (
                <>
                  <Tooltip title="Xem trước">
                    <IconButton
                      size="small"
                      tabIndex={params.tabIndex}
                      onClick={() => handleOpen(s)}
                      aria-label={`Xem trước ${s.nodeName}`}
                    >
                      <VisibilityRoundedIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                  <Tooltip title="Tải xuống">
                    <IconButton
                      size="small"
                      tabIndex={params.tabIndex}
                      component="a"
                      href={nodeContentUrl(s.nodeId, true)}
                      download={s.nodeName}
                      aria-label={`Tải xuống ${s.nodeName}`}
                    >
                      <DownloadRoundedIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                </>
              )}
              <Tooltip title="Gỡ khỏi danh sách">
                <IconButton
                  size="small"
                  tabIndex={params.tabIndex}
                  color="error"
                  onClick={() => void handleLeaveShare(s)}
                  aria-label={`Gỡ chia sẻ ${s.nodeName}`}
                >
                  <DeleteOutlineRoundedIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            </Stack>
          );
        },
      },
    ],
    [handleLeaveShare, handleOpen]
  );

  return (
    <Box sx={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
      <Box sx={{ px: { xs: 2, md: 3 }, pt: 2.5, pb: 1.5 }}>
        <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between" }}>
          <Box>
            <Typography component="h1" variant="h6">
              Được chia sẻ với tôi
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Các tệp và thư mục được người dùng khác chia sẻ cho tài khoản của bạn
            </Typography>
          </Box>
          <Tooltip title="Làm mới">
            <IconButton onClick={() => void loadShares()} aria-label="Làm mới">
              <RefreshRoundedIcon />
            </IconButton>
          </Tooltip>
        </Stack>
      </Box>

      <Divider />

      <Box sx={{ flex: 1, p: { xs: 1.5, md: 2.5 }, overflow: "auto" }}>
        {error && (
          <Alert
            severity="error"
            sx={{ mb: 2, borderRadius: 3 }}
            action={
              <Button color="inherit" size="small" onClick={() => void loadShares()}>
                Thử lại
              </Button>
            }
          >
            {error}
          </Alert>
        )}

        {loading ? (
          <Stack spacing={1.25} aria-busy="true" aria-label="Đang tải danh sách được chia sẻ">
            <Skeleton variant="rounded" height={48} sx={{ borderRadius: 3 }} />
            {[0, 1, 2, 3].map((k) => (
              <Skeleton key={k} variant="rounded" height={52} sx={{ borderRadius: 2 }} />
            ))}
          </Stack>
        ) : error && shares.length === 0 ? null : shares.length === 0 ? (
          <Stack
            spacing={1.5}
            sx={{ alignItems: "center", py: 10, px: 3, borderRadius: 2, bgcolor: "surfaceContainer", textAlign: "center" }}
          >
            <GroupOutlinedIcon sx={{ fontSize: 52, color: "text.disabled" }} />
            <Typography variant="h6" color="text.secondary">
              Chưa có mục nào được chia sẻ với bạn
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Khi người khác chia sẻ tệp hoặc thư mục cho bạn, chúng sẽ xuất hiện tại đây và trong /dav/_Shared/.
            </Typography>
          </Stack>
        ) : (
          <DataGrid
            rows={shares}
            columns={columns}
            getRowId={(r) => r.id}
            autoHeight
            disableRowSelectionOnClick
            pageSizeOptions={[25, 50]}
            initialState={{ pagination: { paginationModel: { pageSize: 25, page: 0 } } }}
            sx={{
              border: "none",
              fontVariantNumeric: "tabular-nums",
              "& .MuiDataGrid-columnHeaders": {
                bgcolor: "surfaceContainer",
                borderRadius: 1,
              },
            }}
          />
        )}
      </Box>

      <PreviewDialog
        open={Boolean(previewTarget)}
        target={previewTarget}
        onClose={() => setPreviewTarget(null)}
      />
    </Box>
  );
}
