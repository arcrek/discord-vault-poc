import DeleteForeverRoundedIcon from "@mui/icons-material/DeleteForeverRounded";
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded";
import RestoreFromTrashRoundedIcon from "@mui/icons-material/RestoreFromTrashRounded";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogTitle from "@mui/material/DialogTitle";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { DataGrid, type GridColDef } from "@mui/x-data-grid";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { NodeDto } from "../../shared/types.js";
import {
  emptyTrash,
  listTrash,
  permanentlyDeleteNode,
  restoreNode,
} from "../api.js";
import { FileIcon } from "../components/FileIcon.js";
import { formatBytes, formatDate } from "../utils/format.js";

export interface TrashViewProps {
  onDataMutated: () => void;
  onNotify: (message: string, severity?: "success" | "error" | "info") => void;
}

export function TrashView({ onDataMutated, onNotify }: TrashViewProps) {
  const [nodes, setNodes] = useState<NodeDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmEmptyOpen, setConfirmEmptyOpen] = useState(false);
  const [confirmDeleteNode, setConfirmDeleteNode] = useState<NodeDto | null>(null);
  const [busy, setBusy] = useState(false);

  const loadTrash = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listTrash();
      setNodes(res.nodes);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tải thùng rác");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTrash();
  }, [loadTrash]);

  const handleRestore = useCallback(
    async (node: NodeDto) => {
      try {
        await restoreNode(node.id);
        setNodes((prev) => prev.filter((n) => n.id !== node.id));
        onNotify(`Đã khôi phục "${node.name}"`, "success");
        onDataMutated();
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Không thể khôi phục mục này", "error");
      }
    },
    [onDataMutated, onNotify]
  );

  const handlePermanentDelete = async () => {
    if (!confirmDeleteNode) return;
    setBusy(true);
    try {
      await permanentlyDeleteNode(confirmDeleteNode.id);
      setNodes((prev) => prev.filter((n) => n.id !== confirmDeleteNode.id));
      onNotify(`Đã xóa vĩnh viễn "${confirmDeleteNode.name}"`, "info");
      setConfirmDeleteNode(null);
      onDataMutated();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể xóa vĩnh viễn", "error");
    } finally {
      setBusy(false);
    }
  };

  const handleEmptyTrash = async () => {
    setBusy(true);
    try {
      const res = await emptyTrash();
      setNodes([]);
      setConfirmEmptyOpen(false);
      onNotify(
        `Đã dọn sạch thùng rác (${res.deletedNodes} mục, ${res.deletedMessages} tin nhắn Discord)`,
        "success"
      );
      onDataMutated();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể dọn sạch thùng rác", "error");
    } finally {
      setBusy(false);
    }
  };

  const columns: GridColDef<NodeDto>[] = useMemo(
    () => [
      {
        field: "name",
        headerName: "Tên",
        flex: 2,
        minWidth: 220,
        renderCell: (params) => (
          <Stack direction="row" spacing={1.25} sx={{ alignItems: "center", height: "100%", minWidth: 0 }}>
            <FileIcon type={params.row.type} mimeType={params.row.mimeType} name={params.row.name} />
            <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>
              {params.row.name}
            </Typography>
          </Stack>
        ),
      },
      {
        field: "size",
        headerName: "Kích thước",
        width: 120,
        align: "right",
        headerAlign: "right",
        valueFormatter: (_value, row) => (row.type === "folder" ? "—" : formatBytes(row.size)),
      },
      {
        field: "trashedAt",
        headerName: "Đã xóa lúc",
        width: 170,
        valueFormatter: (value) => formatDate(value as string),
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
            <Tooltip title="Khôi phục">
              <IconButton
                size="small"
                tabIndex={params.tabIndex}
                color="primary"
                onClick={() => void handleRestore(params.row)}
                aria-label={`Khôi phục ${params.row.name}`}
              >
                <RestoreFromTrashRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
            <Tooltip title="Xóa vĩnh viễn">
              <IconButton
                size="small"
                tabIndex={params.tabIndex}
                color="error"
                onClick={() => setConfirmDeleteNode(params.row)}
                aria-label={`Xóa vĩnh viễn ${params.row.name}`}
              >
                <DeleteForeverRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Stack>
        ),
      },
    ],
    [handleRestore]
  );

  return (
    <Box sx={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
      <Box sx={{ px: { xs: 2, md: 3 }, pt: 2.5, pb: 1.5 }}>
        <Stack
          direction={{ xs: "column", sm: "row" }}
          spacing={1.5}
          sx={{
            alignItems: { xs: "flex-start", sm: "center" },
            justifyContent: "space-between",
          }}
        >
          <Box>
            <Typography component="h1" variant="h6">
              Thùng rác
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Các mục trong thùng rác vẫn tính vào hạn mức cho đến khi bị xóa vĩnh viễn
            </Typography>
          </Box>
          <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <Button
              variant="outlined"
              color="error"
              size="small"
              startIcon={<DeleteForeverRoundedIcon />}
              disabled={nodes.length === 0}
              onClick={() => setConfirmEmptyOpen(true)}
              data-testid="empty-trash-btn"
            >
              Dọn sạch thùng rác
            </Button>
            <Tooltip title="Làm mới">
              <IconButton onClick={() => void loadTrash()} aria-label="Làm mới">
                <RefreshRoundedIcon />
              </IconButton>
            </Tooltip>
          </Stack>
        </Stack>
      </Box>

      <Divider />

      <Box sx={{ flex: 1, p: { xs: 1.5, md: 2.5 }, overflow: "auto" }}>
        {error && (
          <Alert
            severity="error"
            sx={{ mb: 2, borderRadius: 3 }}
            action={
              <Button color="inherit" size="small" onClick={() => void loadTrash()}>
                Thử lại
              </Button>
            }
          >
            {error}
          </Alert>
        )}

        {loading ? (
          <Stack spacing={1.25} aria-busy="true" aria-label="Đang tải thùng rác">
            <Skeleton variant="rounded" height={48} sx={{ borderRadius: 3 }} />
            {[0, 1, 2, 3].map((k) => (
              <Skeleton key={k} variant="rounded" height={52} sx={{ borderRadius: 2 }} />
            ))}
          </Stack>
        ) : error && nodes.length === 0 ? null : nodes.length === 0 ? (
          <Stack
            spacing={1.5}
            sx={{ alignItems: "center", py: 10, px: 3, borderRadius: 2, bgcolor: "surfaceContainer", textAlign: "center" }}
          >
            <DeleteOutlineRoundedIcon sx={{ fontSize: 52, color: "text.disabled" }} />
            <Typography variant="h6" color="text.secondary">
              Thùng rác đang trống
            </Typography>
            <Typography variant="body2" color="text.secondary">
              Các tệp và thư mục bạn xóa sẽ nằm tại đây trước khi được dọn dẹp hoàn toàn.
            </Typography>
          </Stack>
        ) : (
          <DataGrid
            rows={nodes}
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

      {/* Confirm Empty Trash */}
      <Dialog
        open={confirmEmptyOpen}
        onClose={() => !busy && setConfirmEmptyOpen(false)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Dọn sạch thùng rác?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Tất cả {nodes.length} mục trong thùng rác cùng toàn bộ dữ liệu mã hóa trên Discord sẽ bị
            xóa vĩnh viễn và không thể khôi phục.
          </DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setConfirmEmptyOpen(false)} disabled={busy}>
            Hủy
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => void handleEmptyTrash()}
            disabled={busy}
            startIcon={busy ? <CircularProgress size={16} color="inherit" /> : undefined}
            data-testid="confirm-empty-trash-btn"
          >
            {busy ? "Đang xóa…" : "Xóa vĩnh viễn tất cả"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Confirm Single Permanent Delete */}
      <Dialog
        open={Boolean(confirmDeleteNode)}
        onClose={() => !busy && setConfirmDeleteNode(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>Xóa vĩnh viễn?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Bạn có chắc muốn xóa vĩnh viễn "{confirmDeleteNode?.name}"? Hành động này không thể hoàn
            tác.
          </DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setConfirmDeleteNode(null)} disabled={busy}>
            Hủy
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => void handlePermanentDelete()}
            disabled={busy}
            startIcon={busy ? <CircularProgress size={16} color="inherit" /> : undefined}
          >
            {busy ? "Đang xóa…" : "Xóa vĩnh viễn"}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
