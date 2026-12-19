import ContentCopyRoundedIcon from "@mui/icons-material/ContentCopyRounded";
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import LinkRoundedIcon from "@mui/icons-material/LinkRounded";
import LockRoundedIcon from "@mui/icons-material/LockRounded";
import OpenInNewRoundedIcon from "@mui/icons-material/OpenInNewRounded";
import PeopleRoundedIcon from "@mui/icons-material/PeopleRounded";
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { DataGrid, type GridColDef } from "@mui/x-data-grid";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { InternalShareDto, PublicLinkDto } from "../../shared/types.js";
import {
  listMyShares,
  revokeInternalShare,
  revokePublicLink,
} from "../api.js";
import { FileIcon } from "../components/FileIcon.js";
import { copyToClipboard, formatDate } from "../utils/format.js";

export interface MySharesViewProps {
  onNotify: (message: string, severity?: "success" | "error" | "info") => void;
}

export function MySharesView({ onNotify }: MySharesViewProps) {
  const [tab, setTab] = useState(0);
  const [internalShares, setInternalShares] = useState<InternalShareDto[]>([]);
  const [publicLinks, setPublicLinks] = useState<PublicLinkDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listMyShares();
      setInternalShares(res.internalShares);
      setPublicLinks(res.publicLinks);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tải danh sách chia sẻ");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCopy = useCallback(
    async (token: string) => {
      const url = `${window.location.origin}/s/${token}`;
      const ok = await copyToClipboard(url);
      onNotify(ok ? "Đã sao chép liên kết chia sẻ" : "Không thể sao chép", ok ? "success" : "error");
    },
    [onNotify]
  );

  const handleRevokePublic = useCallback(
    async (id: string) => {
      try {
        await revokePublicLink(id);
        setPublicLinks((prev) => prev.filter((l) => l.id !== id));
        onNotify("Đã thu hồi liên kết công khai", "info");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Không thể thu hồi liên kết", "error");
      }
    },
    [onNotify]
  );

  const handleRevokeInternal = useCallback(
    async (id: string) => {
      try {
        await revokeInternalShare(id);
        setInternalShares((prev) => prev.filter((s) => s.id !== id));
        onNotify("Đã thu hồi chia sẻ nội bộ", "info");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Không thể thu hồi chia sẻ", "error");
      }
    },
    [onNotify]
  );

  const publicColumns: GridColDef<PublicLinkDto>[] = useMemo(
    () => [
      {
        field: "nodeName",
        headerName: "Tên mục",
        flex: 1.5,
        minWidth: 180,
        renderCell: (params) => (
          <Stack direction="row" spacing={1} sx={{ alignItems: "center", height: "100%", minWidth: 0 }}>
            <FileIcon type={params.row.nodeType} name={params.row.nodeName} />
            <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>
              {params.row.nodeName}
            </Typography>
          </Stack>
        ),
      },
      {
        field: "token",
        headerName: "Liên kết",
        flex: 1.4,
        minWidth: 180,
        renderCell: (params) => (
          <Typography variant="body2" color="text.secondary" noWrap>
            /s/{params.row.token}
          </Typography>
        ),
      },
      {
        field: "hasPassword",
        headerName: "Bảo mật",
        width: 130,
        renderCell: (params) =>
          params.row.hasPassword ? (
            <Chip size="small" icon={<LockRoundedIcon />} label="Mật khẩu" color="primary" variant="outlined" />
          ) : (
            <Chip size="small" label="Công khai" variant="outlined" />
          ),
      },
      {
        field: "expiresAt",
        headerName: "Hết hạn",
        width: 155,
        valueFormatter: (value) => (value ? formatDate(value as string) : "Không giới hạn"),
      },
      {
        field: "downloadCount",
        headerName: "Lượt tải",
        width: 95,
        align: "right",
        headerAlign: "right",
      },
      {
        field: "actions",
        headerName: "Thao tác",
        width: 130,
        sortable: false,
        align: "right",
        headerAlign: "right",
        renderCell: (params) => (
          <Stack direction="row" spacing={0.25} sx={{ alignItems: "center", justifyContent: "flex-end", height: "100%" }}>
            <Tooltip title="Sao chép liên kết">
              <IconButton
                size="small"
                tabIndex={params.tabIndex}
                onClick={() => void handleCopy(params.row.token)}
                aria-label={`Sao chép liên kết ${params.row.nodeName}`}
              >
                <ContentCopyRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
            <Tooltip title="Mở liên kết">
              <IconButton
                size="small"
                tabIndex={params.tabIndex}
                component="a"
                href={`/s/${params.row.token}`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Mở liên kết ${params.row.nodeName}`}
              >
                <OpenInNewRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
            <Tooltip title="Thu hồi">
              <IconButton
                size="small"
                tabIndex={params.tabIndex}
                color="error"
                onClick={() => void handleRevokePublic(params.row.id)}
                aria-label={`Thu hồi liên kết ${params.row.nodeName}`}
              >
                <DeleteOutlineRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Stack>
        ),
      },
    ],
    [handleCopy, handleRevokePublic]
  );

  const internalColumns: GridColDef<InternalShareDto>[] = useMemo(
    () => [
      {
        field: "nodeName",
        headerName: "Tên mục",
        flex: 1.8,
        minWidth: 200,
        renderCell: (params) => (
          <Stack direction="row" spacing={1} sx={{ alignItems: "center", height: "100%", minWidth: 0 }}>
            <FileIcon
              type={params.row.nodeType}
              mimeType={params.row.nodeMimeType}
              name={params.row.nodeName}
            />
            <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>
              {params.row.nodeName}
            </Typography>
          </Stack>
        ),
      },
      {
        field: "targetUsername",
        headerName: "Người nhận",
        width: 160,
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
        field: "createdAt",
        headerName: "Ngày tạo",
        width: 165,
        valueFormatter: (value) => formatDate(value as string),
      },
      {
        field: "actions",
        headerName: "Thao tác",
        width: 90,
        sortable: false,
        align: "right",
        headerAlign: "right",
        renderCell: (params) => (
          <Tooltip title="Thu hồi quyền">
            <IconButton
              size="small"
              tabIndex={params.tabIndex}
              color="error"
              onClick={() => void handleRevokeInternal(params.row.id)}
              aria-label={`Thu hồi quyền chia sẻ ${params.row.nodeName} của ${params.row.targetUsername}`}
            >
              <DeleteOutlineRoundedIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        ),
      },
    ],
    [handleRevokeInternal]
  );

  return (
    <Box sx={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
      <Box sx={{ px: { xs: 2, md: 3 }, pt: 2.5, pb: 0 }}>
        <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", mb: 1.5 }}>
          <Box>
            <Typography component="h1" variant="h6">
              Chia sẻ của tôi
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Quản lý toàn bộ liên kết công khai và quyền chia sẻ nội bộ bạn đã cấp
            </Typography>
          </Box>
          <Tooltip title="Làm mới">
            <IconButton onClick={() => void loadData()} aria-label="Làm mới">
              <RefreshRoundedIcon />
            </IconButton>
          </Tooltip>
        </Stack>

        <Tabs value={tab} onChange={(_, v) => setTab(v)}>
          <Tab
            icon={<LinkRoundedIcon fontSize="small" />}
            iconPosition="start"
            label={`Link công khai (${publicLinks.length})`}
          />
          <Tab
            icon={<PeopleRoundedIcon fontSize="small" />}
            iconPosition="start"
            label={`Chia sẻ nội bộ (${internalShares.length})`}
          />
        </Tabs>
      </Box>

      <Divider />

      <Box sx={{ flex: 1, p: { xs: 1.5, md: 2.5 }, overflow: "auto" }}>
        {error && (
          <Alert
            severity="error"
            sx={{ mb: 2, borderRadius: 3 }}
            action={
              <Button color="inherit" size="small" onClick={() => void loadData()}>
                Thử lại
              </Button>
            }
          >
            {error}
          </Alert>
        )}

        {loading ? (
          <Stack spacing={1.25} aria-busy="true" aria-label="Đang tải danh sách chia sẻ">
            <Skeleton variant="rounded" height={48} sx={{ borderRadius: 3 }} />
            {[0, 1, 2, 3].map((k) => (
              <Skeleton key={k} variant="rounded" height={52} sx={{ borderRadius: 2 }} />
            ))}
          </Stack>
        ) : error && publicLinks.length === 0 && internalShares.length === 0 ? null : tab === 0 ? (
          publicLinks.length === 0 ? (
            <Stack
              spacing={1.5}
              sx={{ alignItems: "center", py: 10, px: 3, borderRadius: 2, bgcolor: "surfaceContainer", textAlign: "center" }}
            >
              <LinkRoundedIcon sx={{ fontSize: 52, color: "text.disabled" }} />
              <Typography variant="h6" color="text.secondary">
                Chưa có liên kết công khai nào
              </Typography>
              <Typography variant="body2" color="text.secondary">
                Chọn biểu tượng Chia sẻ trên tệp hoặc thư mục trong Ổ đĩa của tôi để tạo liên kết.
              </Typography>
            </Stack>
          ) : (
            <DataGrid
              rows={publicLinks}
              columns={publicColumns}
              getRowId={(r) => r.id}
              autoHeight
              disableRowSelectionOnClick
              pageSizeOptions={[25, 50]}
              initialState={{ pagination: { paginationModel: { pageSize: 25, page: 0 } } }}
              sx={{
                border: "none",
                "& .MuiDataGrid-columnHeaders": {
                  bgcolor: "surfaceContainer",
                  borderRadius: 1,
                },
              }}
            />
          )
        ) : internalShares.length === 0 ? (
          <Stack
            spacing={1.5}
            sx={{ alignItems: "center", py: 10, px: 3, borderRadius: 2, bgcolor: "surfaceContainer", textAlign: "center" }}
          >
            <PeopleRoundedIcon sx={{ fontSize: 52, color: "text.disabled" }} />
            <Typography variant="h6" color="text.secondary">
              Chưa có chia sẻ nội bộ nào
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Chia sẻ tệp hoặc thư mục trực tiếp với thành viên khác để cùng cộng tác.
            </Typography>
          </Stack>
        ) : (
          <DataGrid
            rows={internalShares}
            columns={internalColumns}
            getRowId={(r) => r.id}
            autoHeight
            disableRowSelectionOnClick
            pageSizeOptions={[25, 50]}
            initialState={{ pagination: { paginationModel: { pageSize: 25, page: 0 } } }}
            sx={{
              border: "none",
              "& .MuiDataGrid-columnHeaders": {
                bgcolor: "surfaceContainer",
                borderRadius: 1,
              },
            }}
          />
        )}
      </Box>
    </Box>
  );
}
