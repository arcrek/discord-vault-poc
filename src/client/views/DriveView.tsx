import CheckCircleRoundedIcon from "@mui/icons-material/CheckCircleRounded";
import CloseRoundedIcon from "@mui/icons-material/CloseRounded";
import CloudUploadRoundedIcon from "@mui/icons-material/CloudUploadRounded";
import ContentCopyRoundedIcon from "@mui/icons-material/ContentCopyRounded";
import CreateNewFolderRoundedIcon from "@mui/icons-material/CreateNewFolderRounded";
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import DownloadRoundedIcon from "@mui/icons-material/DownloadRounded";
import DriveFileMoveRoundedIcon from "@mui/icons-material/DriveFileMoveRounded";
import DriveFileRenameOutlineRoundedIcon from "@mui/icons-material/DriveFileRenameOutlineRounded";
import ErrorOutlineRoundedIcon from "@mui/icons-material/ErrorOutlineRounded";
import FolderOutlinedIcon from "@mui/icons-material/FolderOutlined";
import GridViewRoundedIcon from "@mui/icons-material/GridViewRounded";
import HomeRoundedIcon from "@mui/icons-material/HomeRounded";
import MoreVertRoundedIcon from "@mui/icons-material/MoreVertRounded";
import NavigateNextRoundedIcon from "@mui/icons-material/NavigateNextRounded";
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded";
import ShareRoundedIcon from "@mui/icons-material/ShareRounded";
import UploadFileRoundedIcon from "@mui/icons-material/UploadFileRounded";
import ViewListRoundedIcon from "@mui/icons-material/ViewListRounded";
import VisibilityRoundedIcon from "@mui/icons-material/VisibilityRounded";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Breadcrumbs from "@mui/material/Breadcrumbs";
import Button from "@mui/material/Button";
import ButtonBase from "@mui/material/ButtonBase";
import Card from "@mui/material/Card";
import CardActionArea from "@mui/material/CardActionArea";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import LinearProgress from "@mui/material/LinearProgress";
import Link from "@mui/material/Link";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Menu from "@mui/material/Menu";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { DataGrid, type GridColDef } from "@mui/x-data-grid";
import { SimpleTreeView } from "@mui/x-tree-view/SimpleTreeView";
import { TreeItem } from "@mui/x-tree-view/TreeItem";
import {
  type ChangeEvent,
  type DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  BreadcrumbItem,
  FolderTreeItem,
  NodeDto,
} from "../../shared/types.js";
import type { ToastAction } from "../App.js";
import {
  ApiError,
  type ChunkedUploadRetryInfo,
  ClientConcurrencyPool,
  copyNode,
  createFolder,
  listNodes,
  moveNode,
  nodeContentUrl,
  renameNode,
  restoreNode,
  searchNodes,
  trashNode,
  uploadFileChunked,
} from "../api.js";
import { FileIcon } from "../components/FileIcon.js";
import { PreviewDialog, type PreviewTarget } from "../components/PreviewDialog.js";
import { ShareDialog } from "../components/ShareDialog.js";
import {
  type FolderTreeNode,
  type MimeFilter,
  buildFolderTree,
  collectDescendantIds,
  formatBytes,
  formatDate,
  formatEta,
  formatSpeed,
  matchesMimeFilter,
} from "../utils/format.js";

interface UploadItem {
  id: string;
  name: string;
  size: number;
  progress: number;
  confirmedBytes: number;
  completedChunks: number;
  totalChunks: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  retryingChunk: ChunkedUploadRetryInfo | null;
  status: "uploading" | "done" | "error" | "cancelled";
  error?: string;
}

interface QueuedUploadBatch {
  total: number;
  remaining: number;
  succeeded: number;
  firstFileName: string;
  resolveDone: () => void;
}

interface QueuedUploadTask {
  itemId: string;
  file: File;
  targetParent: string | null;
  controller: AbortController;
  batch: QueuedUploadBatch;
}

export interface DriveViewProps {
  folderId: string | null;
  searchQuery: string;
  folderTree: FolderTreeItem[];
  uploadSignal: number;
  newFolderSignal: number;
  onSelectFolder: (folderId: string | null) => void;
  onClearSearch: () => void;
  onDataMutated: () => void;
  onNotify: (
    message: string,
    severity?: "success" | "error" | "info",
    action?: ToastAction
  ) => void;
}

const MIME_CHIPS: Array<{ value: MimeFilter; label: string }> = [
  { value: "all", label: "Tất cả" },
  { value: "video", label: "Video" },
  { value: "image", label: "Ảnh" },
  { value: "audio", label: "Âm thanh" },
  { value: "document", label: "Tài liệu" },
];

function renderSelectableTree(nodes: FolderTreeNode[], disabledIds: Set<string>) {
  return nodes.map((node) => {
    const isDisabled = disabledIds.has(node.id);
    return (
      <TreeItem
        key={node.id}
        itemId={node.id}
        disabled={isDisabled}
        label={
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", py: 0.25 }}>
            <FolderOutlinedIcon fontSize="small" color={isDisabled ? "disabled" : "primary"} />
            <Typography variant="body2" noWrap>
              {node.name}
            </Typography>
          </Stack>
        }
      >
        {node.children.length > 0 ? renderSelectableTree(node.children, disabledIds) : null}
      </TreeItem>
    );
  });
}

export function DriveView({
  folderId,
  searchQuery,
  folderTree,
  uploadSignal,
  newFolderSignal,
  onSelectFolder,
  onClearSearch,
  onDataMutated,
  onNotify,
}: DriveViewProps) {
  const [folder, setFolder] = useState<NodeDto | null>(null);
  const [breadcrumbs, setBreadcrumbs] = useState<BreadcrumbItem[]>([]);
  const [nodes, setNodes] = useState<NodeDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [mimeFilter, setMimeFilter] = useState<MimeFilter>("all");
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [dragActive, setDragActive] = useState(false);

  // Upload queue
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadPoolRef = useRef<ClientConcurrencyPool>(new ClientConcurrencyPool(6));
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const pendingUploadQueueRef = useRef<QueuedUploadTask[]>([]);
  const activeUploadFilesRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Dialogs & menus
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [shareNode, setShareNode] = useState<NodeDto | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [menuNode, setMenuNode] = useState<NodeDto | null>(null);

  // Create Folder dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);

  // Rename dialog
  const [renameTarget, setRenameTarget] = useState<NodeDto | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);

  // Move / Copy dialog
  const [transferMode, setTransferMode] = useState<"move" | "copy" | null>(null);
  const [transferTarget, setTransferTarget] = useState<NodeDto | null>(null);
  const [selectedDestId, setSelectedDestId] = useState<string>("__root__");
  const [transferring, setTransferring] = useState(false);

  const isSearching = searchQuery.trim().length > 0;
  const canWrite =
    !isSearching &&
    (folder === null || folder.permission === "owner" || folder.permission === "write");
  const isSharedFolder = folder !== null && folder.permission !== "owner";

  const listingSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, []);

  const loadListing = useCallback(async () => {
    const seq = ++listingSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = isSearching
        ? await searchNodes(searchQuery.trim())
        : await listNodes(folderId);
      if (!mountedRef.current || seq !== listingSeqRef.current) return;
      setFolder(res.folder);
      setBreadcrumbs(res.breadcrumbs);
      setNodes(res.nodes);
    } catch (err) {
      if (!mountedRef.current || seq !== listingSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Không thể tải danh sách tệp");
    } finally {
      if (mountedRef.current && seq === listingSeqRef.current) {
        setLoading(false);
      }
    }
  }, [folderId, isSearching, searchQuery]);

  const loadListingRef = useRef(loadListing);
  loadListingRef.current = loadListing;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const onDataMutatedRef = useRef(onDataMutated);
  onDataMutatedRef.current = onDataMutated;

  useEffect(() => {
    void loadListing();
  }, [loadListing]);

  // React to FAB triggers from AppShell
  const prevUploadSignal = useRef(uploadSignal);
  useEffect(() => {
    if (uploadSignal !== prevUploadSignal.current) {
      prevUploadSignal.current = uploadSignal;
      if (!canWrite) {
        onNotify("Thư mục này chỉ có quyền xem (Read-only)", "info");
      } else {
        fileInputRef.current?.click();
      }
    }
  }, [uploadSignal, canWrite, onNotify]);

  const prevNewFolderSignal = useRef(newFolderSignal);
  useEffect(() => {
    if (newFolderSignal !== prevNewFolderSignal.current) {
      prevNewFolderSignal.current = newFolderSignal;
      if (!canWrite) {
        onNotify("Thư mục này chỉ có quyền xem (Read-only)", "info");
      } else {
        setNewFolderName("");
        setCreateOpen(true);
      }
    }
  }, [newFolderSignal, canWrite, onNotify]);

  const filteredNodes = useMemo(() => {
    if (mimeFilter === "all") return nodes;
    return nodes.filter((n) => n.type === "folder" || matchesMimeFilter(n.mimeType, mimeFilter));
  }, [nodes, mimeFilter]);

  const nestedTree = useMemo(() => buildFolderTree(folderTree), [folderTree]);

  const disabledDestIds = useMemo(() => {
    if (!transferTarget || transferMode !== "move" || transferTarget.type !== "folder") {
      return new Set<string>();
    }
    return collectDescendantIds(folderTree, transferTarget.id);
  }, [folderTree, transferMode, transferTarget]);

  const scheduleListingRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      if (!mountedRef.current) return;
      onDataMutatedRef.current();
      void loadListingRef.current();
    }, 150);
  }, []);

  const finalizeTaskInBatch = useCallback(
    (batch: QueuedUploadBatch) => {
      batch.remaining -= 1;
      if (batch.remaining <= 0) {
        if (batch.succeeded > 0) {
          onNotifyRef.current(
            batch.total === 1
              ? `Đã tải lên "${batch.firstFileName}"`
              : `Đã tải lên ${batch.succeeded}/${batch.total} tệp`,
            "success"
          );
          scheduleListingRefresh();
        }
        batch.resolveDone();
      }
    },
    [scheduleListingRefresh]
  );

  const pumpUploadQueueRef = useRef<() => void>(() => {});
  const pumpUploadQueue = useCallback(() => {
    const getMaxActiveFiles = () => Math.max(4, Math.min(16, uploadPoolRef.current.limit));

    while (
      activeUploadFilesRef.current < getMaxActiveFiles() &&
      pendingUploadQueueRef.current.length > 0
    ) {
      const task = pendingUploadQueueRef.current.shift()!;
      if (task.controller.signal.aborted) {
        uploadControllersRef.current.delete(task.itemId);
        finalizeTaskInBatch(task.batch);
        continue;
      }

      activeUploadFilesRef.current += 1;

      void (async () => {
        try {
          await uploadFileChunked(task.file, {
            parentId: task.targetParent,
            overwrite: true,
            signal: task.controller.signal,
            concurrencyPool: uploadPoolRef.current,
            onSessionInitialized: (session) => {
              const targetLimit = Math.max(
                1,
                Math.min(16, session.recommendedConcurrency || 1)
              );
              uploadPoolRef.current.setLimit(targetLimit);
              pumpUploadQueueRef.current();
            },
            onProgress: (p) => {
              if (!mountedRef.current) return;
              setUploads((prev) =>
                prev.map((u) =>
                  u.id === task.itemId && u.status === "uploading"
                    ? {
                        ...u,
                        progress: p.percent,
                        confirmedBytes: p.confirmedBytes,
                        completedChunks: p.completedChunks,
                        totalChunks: p.totalChunks,
                        speedBytesPerSec: p.speedBytesPerSec,
                        etaSeconds: p.etaSeconds,
                        retryingChunk: p.retryingChunk ?? null,
                      }
                    : u
                )
              );
            },
          });

          if (mountedRef.current) {
            setUploads((prev) =>
              prev.map((u) =>
                u.id === task.itemId
                  ? {
                      ...u,
                      progress: 100,
                      confirmedBytes: task.file.size,
                      etaSeconds: null,
                      retryingChunk: null,
                      status: "done",
                    }
                  : u
              )
            );
          }
          task.batch.succeeded += 1;
          scheduleListingRefresh();
        } catch (err) {
          const isCancelled =
            task.controller.signal.aborted || (err instanceof ApiError && err.aborted);
          if (isCancelled) {
            if (mountedRef.current) {
              setUploads((prev) =>
                prev.map((u) =>
                  u.id === task.itemId
                    ? {
                        ...u,
                        status: "cancelled",
                        speedBytesPerSec: 0,
                        etaSeconds: null,
                        retryingChunk: null,
                      }
                    : u
                )
              );
            }
            onNotifyRef.current(`Đã hủy tải lên "${task.file.name}"`, "info");
          } else {
            const msg = err instanceof Error ? err.message : "Tải lên thất bại";
            if (mountedRef.current) {
              setUploads((prev) =>
                prev.map((u) =>
                  u.id === task.itemId
                    ? {
                        ...u,
                        status: "error",
                        error: msg,
                        speedBytesPerSec: 0,
                        etaSeconds: null,
                        retryingChunk: null,
                      }
                    : u
                )
              );
            }
            onNotifyRef.current(`Lỗi tải lên "${task.file.name}": ${msg}`, "error");
          }
        } finally {
          uploadControllersRef.current.delete(task.itemId);
          activeUploadFilesRef.current = Math.max(0, activeUploadFilesRef.current - 1);
          finalizeTaskInBatch(task.batch);
          pumpUploadQueueRef.current();
        }
      })();
    }
  }, [finalizeTaskInBatch, scheduleListingRefresh]);
  pumpUploadQueueRef.current = pumpUploadQueue;

  const handleCancelUpload = useCallback(
    (itemId: string) => {
      const controller = uploadControllersRef.current.get(itemId);
      if (controller) {
        controller.abort();
      }

      const queuedIdx = pendingUploadQueueRef.current.findIndex(
        (task) => task.itemId === itemId
      );
      if (queuedIdx !== -1) {
        const [removedTask] = pendingUploadQueueRef.current.splice(queuedIdx, 1);
        uploadControllersRef.current.delete(itemId);
        if (removedTask) {
          onNotifyRef.current(`Đã hủy tải lên "${removedTask.file.name}"`, "info");
          finalizeTaskInBatch(removedTask.batch);
        }
      }

      setUploads((prev) =>
        prev.map((u) =>
          u.id === itemId && u.status === "uploading"
            ? {
                ...u,
                status: "cancelled",
                speedBytesPerSec: 0,
                etaSeconds: null,
                retryingChunk: null,
              }
            : u
        )
      );
    },
    [finalizeTaskInBatch]
  );

  const handleFilesUpload = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;
      if (!canWrite) {
        onNotify("Bạn không có quyền tải tệp lên thư mục này", "error");
        return;
      }

      const targetParent = folderId;
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const batch: QueuedUploadBatch = {
        total: files.length,
        remaining: files.length,
        succeeded: 0,
        firstFileName: files[0]!.name,
        resolveDone,
      };

      const newItems: UploadItem[] = [];
      const newTasks: QueuedUploadTask[] = [];

      for (const file of files) {
        const itemId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const controller = new AbortController();
        uploadControllersRef.current.set(itemId, controller);

        newItems.push({
          id: itemId,
          name: file.name,
          size: file.size,
          progress: 0,
          confirmedBytes: 0,
          completedChunks: 0,
          totalChunks: 0,
          speedBytesPerSec: 0,
          etaSeconds: null,
          retryingChunk: null,
          status: "uploading",
        });

        newTasks.push({
          itemId,
          file,
          targetParent,
          controller,
          batch,
        });
      }

      setUploads((prev) => [...newItems, ...prev]);
      pendingUploadQueueRef.current.push(...newTasks);
      pumpUploadQueue();

      await donePromise;
    },
    [canWrite, folderId, onNotify, pumpUploadQueue]
  );

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      void handleFilesUpload(e.target.files);
      e.target.value = "";
    }
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (!canWrite) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void handleFilesUpload(e.dataTransfer.files);
    }
  };

  const handleCreateFolderSubmit = async () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    setCreatingFolder(true);
    try {
      await createFolder(folderId, trimmed);
      setCreateOpen(false);
      setNewFolderName("");
      onNotify(`Đã tạo thư mục "${trimmed}"`, "success");
      onDataMutated();
      await loadListing();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể tạo thư mục", "error");
    } finally {
      setCreatingFolder(false);
    }
  };

  const handleRenameSubmit = async () => {
    if (!renameTarget) return;
    const trimmed = renameValue.trim();
    if (!trimmed) return;
    setRenaming(true);
    try {
      await renameNode(renameTarget.id, trimmed);
      setRenameTarget(null);
      onNotify(`Đã đổi tên thành "${trimmed}"`, "success");
      onDataMutated();
      await loadListing();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể đổi tên", "error");
    } finally {
      setRenaming(false);
    }
  };

  const handleTransferSubmit = async () => {
    if (!transferTarget || !transferMode) return;
    const destId = selectedDestId === "__root__" ? null : selectedDestId;
    setTransferring(true);
    try {
      if (transferMode === "move") {
        await moveNode(transferTarget.id, destId);
        onNotify(`Đã di chuyển "${transferTarget.name}"`, "success");
      } else {
        await copyNode(transferTarget.id, destId);
        onNotify(`Đã sao chép "${transferTarget.name}"`, "success");
      }
      setTransferMode(null);
      setTransferTarget(null);
      onDataMutated();
      await loadListing();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Thao tác thất bại", "error");
    } finally {
      setTransferring(false);
    }
  };

  const handleTrash = async (node: NodeDto) => {
    try {
      await trashNode(node.id);
      const isOwner = !node.permission || node.permission === "owner";
      onNotify(
        `Đã chuyển "${node.name}" vào thùng rác`,
        "info",
        isOwner
          ? {
              label: "Hoàn tác",
              onClick: async () => {
                try {
                  await restoreNode(node.id);
                  onNotify(`Đã khôi phục "${node.name}"`, "success");
                  onDataMutated();
                  if (mountedRef.current) {
                    await loadListingRef.current();
                  }
                } catch (restoreErr) {
                  onNotify(
                    restoreErr instanceof Error ? restoreErr.message : "Không thể hoàn tác",
                    "error"
                  );
                }
              },
            }
          : undefined
      );
      onDataMutated();
      await loadListing();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thể xóa mục này", "error");
    }
  };

  const openNode = (node: NodeDto) => {
    if (node.type === "folder") {
      if (isSearching) onClearSearch();
      onSelectFolder(node.id);
    } else {
      setPreviewTarget({
        name: node.name,
        mimeType: node.mimeType,
        size: node.size,
        updatedAt: node.updatedAt,
        contentUrl: nodeContentUrl(node.id, false),
        downloadUrl: nodeContentUrl(node.id, true),
      });
    }
  };

  const openMoreMenu = (e: React.MouseEvent<HTMLElement>, node: NodeDto) => {
    e.stopPropagation();
    setMenuAnchor(e.currentTarget);
    setMenuNode(node);
  };

  const closeMoreMenu = () => {
    setMenuAnchor(null);
    setMenuNode(null);
  };

  const columns: GridColDef<NodeDto>[] = useMemo(
    () => [
      {
        field: "name",
        headerName: "Tên",
        flex: 2.2,
        minWidth: 220,
        renderCell: (params) => {
          const n = params.row;
          return (
            <ButtonBase
              tabIndex={params.tabIndex}
              onClick={() => openNode(n)}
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
              <FileIcon type={n.type} mimeType={n.mimeType} name={n.name} sx={{ flexShrink: 0 }} />
              <Typography variant="body2" noWrap sx={{ fontWeight: n.type === "folder" ? 600 : 500 }}>
                {n.name}
              </Typography>
              {n.permission && n.permission !== "owner" && (
                <Chip
                  size="small"
                  variant="outlined"
                  label={n.permission === "write" ? "Sửa" : "Xem"}
                  sx={{ height: 20, fontSize: "0.7rem", flexShrink: 0 }}
                />
              )}
            </ButtonBase>
          );
        },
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
        field: "updatedAt",
        headerName: "Cập nhật",
        width: 165,
        valueFormatter: (value) => formatDate(value as string),
      },
      {
        field: "actions",
        headerName: "Thao tác",
        width: 170,
        sortable: false,
        filterable: false,
        align: "right",
        headerAlign: "right",
        renderCell: (params) => {
          const n = params.row;
          const isOwner = !n.permission || n.permission === "owner";
          return (
            <Stack
              direction="row"
              spacing={0.25}
              sx={{ alignItems: "center", justifyContent: "flex-end", height: "100%" }}
              onClick={(e) => e.stopPropagation()}
            >
              {n.type === "file" && (
                <>
                  <Tooltip title="Xem trước">
                    <IconButton
                      size="small"
                      tabIndex={params.tabIndex}
                      onClick={() => openNode(n)}
                      aria-label={`Xem trước ${n.name}`}
                    >
                      <VisibilityRoundedIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                  <Tooltip title="Tải xuống">
                    <IconButton
                      size="small"
                      tabIndex={params.tabIndex}
                      component="a"
                      href={nodeContentUrl(n.id, true)}
                      download={n.name}
                      aria-label={`Tải xuống ${n.name}`}
                    >
                      <DownloadRoundedIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                </>
              )}
              {isOwner && (
                <Tooltip title="Chia sẻ">
                  <IconButton
                    size="small"
                    tabIndex={params.tabIndex}
                    onClick={() => setShareNode(n)}
                    aria-label={`Chia sẻ ${n.name}`}
                    data-testid={`node-share-btn-${n.id}`}
                  >
                    <ShareRoundedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              )}
              <Tooltip title="Thêm thao tác">
                <IconButton
                  size="small"
                  tabIndex={params.tabIndex}
                  onClick={(e) => openMoreMenu(e, n)}
                  aria-label={`Thao tác cho ${n.name}`}
                  data-testid={`node-more-btn-${n.id}`}
                >
                  <MoreVertRoundedIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            </Stack>
          );
        },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isSearching]
  );

  const hasActiveUploads = uploads.some((u) => u.status === "uploading");

  return (
    <Box
      sx={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        position: "relative",
        minHeight: 0,
      }}
      onDragOver={(e) => {
        if (!canWrite) return;
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragActive(false);
      }}
      onDrop={handleDrop}
    >
      {/* Hidden multi-file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        data-testid="file-upload-input"
        onChange={handleFileInputChange}
      />

      {/* Drag & drop overlay */}
      {dragActive && canWrite && (
        <Box
          sx={{
            position: "absolute",
            inset: 12,
            zIndex: 20,
            borderRadius: 2,
            border: (t) => `2px dashed ${(t.vars ?? t).palette.primary.main}`,
            bgcolor: "primaryContainer",
            opacity: 0.92,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 1.5,
            pointerEvents: "none",
          }}
        >
          <CloudUploadRoundedIcon sx={{ fontSize: 56, color: "primary.main" }} />
          <Typography variant="h6" color="primary.main">
            Thả tệp vào đây để tải lên DiscordVault
          </Typography>
        </Box>
      )}

      {/* Top Header: Breadcrumbs & Action Bar */}
      <Box sx={{ px: { xs: 2, md: 3 }, pt: 2.5, pb: 1.5 }}>
        <Stack
          direction={{ xs: "column", sm: "row" }}
          spacing={1.5}
          sx={{
            alignItems: { xs: "flex-start", sm: "center" },
            justifyContent: "space-between",
          }}
        >
          <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
            <Breadcrumbs
              separator={<NavigateNextRoundedIcon fontSize="small" />}
              aria-label="Đường dẫn thư mục"
            >
              {breadcrumbs.map((crumb, idx) => {
                const isLast = idx === breadcrumbs.length - 1;
                if (isLast) {
                  return (
                    <Typography
                      key={crumb.id ?? "root"}
                      component="h1"
                      variant="h6"
                      color="text.primary"
                      sx={{ display: "flex", alignItems: "center", gap: 0.75 }}
                    >
                      {idx === 0 && !isSearching && <HomeRoundedIcon fontSize="small" aria-hidden="true" />}
                      {crumb.name}
                    </Typography>
                  );
                }
                return (
                  <Link
                    key={crumb.id ?? "root"}
                    component="button"
                    underline="hover"
                    color="text.secondary"
                    onClick={() => {
                      if (isSearching) onClearSearch();
                      onSelectFolder(crumb.id);
                    }}
                    sx={{
                      display: "flex",
                      alignItems: "center",
                      gap: 0.5,
                      fontSize: "1rem",
                      fontWeight: 500,
                    }}
                  >
                    {idx === 0 && <HomeRoundedIcon fontSize="small" />}
                    {crumb.name}
                  </Link>
                );
              })}
            </Breadcrumbs>

            {isSharedFolder && folder && (
              <Chip
                size="small"
                color={folder.permission === "write" ? "primary" : "default"}
                label={
                  folder.permission === "write"
                    ? `Thư mục chia sẻ · Có thể chỉnh sửa`
                    : `Thư mục chia sẻ · Chỉ xem`
                }
                data-testid="shared-folder-permission-chip"
              />
            )}
          </Stack>

          <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap" }}>
            {canWrite && (
              <>
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<CreateNewFolderRoundedIcon />}
                  onClick={() => {
                    setNewFolderName("");
                    setCreateOpen(true);
                  }}
                  data-testid="toolbar-new-folder-btn"
                >
                  Thư mục mới
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  startIcon={<UploadFileRoundedIcon />}
                  onClick={() => fileInputRef.current?.click()}
                  data-testid="toolbar-upload-btn"
                >
                  Tải tệp lên
                </Button>
              </>
            )}

            <Tooltip title="Làm mới">
              <IconButton size="small" onClick={() => void loadListing()} aria-label="Làm mới">
                <RefreshRoundedIcon fontSize="small" />
              </IconButton>
            </Tooltip>

            <ToggleButtonGroup
              size="small"
              exclusive
              value={viewMode}
              onChange={(_, val) => {
                if (val) setViewMode(val);
              }}
              aria-label="Chế độ hiển thị"
            >
              <ToggleButton value="list" data-testid="view-mode-list" aria-label="Danh sách">
                <ViewListRoundedIcon fontSize="small" />
              </ToggleButton>
              <ToggleButton value="grid" data-testid="view-mode-grid" aria-label="Lưới">
                <GridViewRoundedIcon fontSize="small" />
              </ToggleButton>
            </ToggleButtonGroup>
          </Stack>
        </Stack>

        {/* MIME Filter Chips */}
        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap", mt: 2 }}>
          {MIME_CHIPS.map((c) => (
            <Chip
              key={c.value}
              label={c.label}
              clickable
              color={mimeFilter === c.value ? "primary" : "default"}
              variant={mimeFilter === c.value ? "filled" : "outlined"}
              onClick={() => setMimeFilter(c.value)}
              data-testid={`mime-filter-${c.value}`}
            />
          ))}
        </Stack>
      </Box>

      <Divider />

      {/* Main Content Body */}
      <Box sx={{ flex: 1, p: { xs: 1.5, md: 2.5 }, overflow: "auto", minHeight: 0 }}>
        {error && (
          <Alert
            severity="error"
            sx={{ mb: 2, borderRadius: 3 }}
            action={
              <Button color="inherit" size="small" onClick={() => void loadListing()}>
                Thử lại
              </Button>
            }
          >
            {error}
          </Alert>
        )}

        {loading ? (
          viewMode === "grid" ? (
            <Box
              aria-busy="true"
              aria-label="Đang tải danh sách tệp"
              sx={{
                display: "grid",
                gridTemplateColumns: {
                  xs: "repeat(auto-fill, minmax(152px, 1fr))",
                  sm: "repeat(auto-fill, minmax(200px, 1fr))",
                },
                gap: 2,
              }}
            >
              {[0, 1, 2, 3, 4, 5].map((k) => (
                <Skeleton key={k} variant="rounded" height={178} sx={{ borderRadius: 2 }} />
              ))}
            </Box>
          ) : (
            <Stack spacing={1.25} aria-busy="true" aria-label="Đang tải danh sách tệp">
              <Skeleton variant="rounded" height={48} sx={{ borderRadius: 3 }} />
              {[0, 1, 2, 3, 4].map((k) => (
                <Skeleton key={k} variant="rounded" height={52} sx={{ borderRadius: 2 }} />
              ))}
            </Stack>
          )
        ) : error && nodes.length === 0 ? null : filteredNodes.length === 0 ? (
          <Stack
            spacing={1.5}
            sx={{
              alignItems: "center",
              justifyContent: "center",
              py: 10,
              px: 3,
              borderRadius: 2,
              bgcolor: "surfaceContainer",
              textAlign: "center",
            }}
          >
            <CloudUploadRoundedIcon sx={{ fontSize: 56, color: "text.disabled" }} />
            <Typography variant="h6" color="text.secondary">
              {isSearching
                ? `Không tìm thấy kết quả cho "${searchQuery}"`
                : "Thư mục này đang trống"}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              {canWrite
                ? "Kéo thả tệp vào đây hoặc nhấn nút Tải tệp lên để bắt đầu."
                : "Chưa có tệp hoặc thư mục con nào được hiển thị."}
            </Typography>
            {canWrite && (
              <Stack direction="row" spacing={1.5} sx={{ pt: 1 }}>
                <Button
                  variant="contained"
                  startIcon={<UploadFileRoundedIcon />}
                  onClick={() => fileInputRef.current?.click()}
                >
                  Tải tệp lên
                </Button>
                <Button
                  variant="outlined"
                  startIcon={<CreateNewFolderRoundedIcon />}
                  onClick={() => {
                    setNewFolderName("");
                    setCreateOpen(true);
                  }}
                >
                  Tạo thư mục
                </Button>
              </Stack>
            )}
          </Stack>
        ) : viewMode === "list" ? (
          <Box sx={{ width: "100%" }}>
            <DataGrid
              rows={filteredNodes}
              columns={columns}
              getRowId={(row) => row.id}
              autoHeight
              disableRowSelectionOnClick
              pageSizeOptions={[25, 50, 100]}
              initialState={{
                pagination: { paginationModel: { pageSize: 25, page: 0 } },
              }}
              sx={{
                border: "none",
                fontVariantNumeric: "tabular-nums",
                "& .MuiDataGrid-columnHeaders": {
                  bgcolor: "surfaceContainer",
                  borderRadius: 1,
                },
                "& .MuiDataGrid-row:hover": {
                  bgcolor: "action.hover",
                },
              }}
            />
          </Box>
        ) : (
          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: {
                xs: "repeat(auto-fill, minmax(160px, 1fr))",
                sm: "repeat(auto-fill, minmax(200px, 1fr))",
              },
              gap: 2,
            }}
          >
            {filteredNodes.map((n) => {
              const isOwner = !n.permission || n.permission === "owner";
              const isImage = n.type === "file" && n.mimeType.toLowerCase().startsWith("image/");
              return (
                <Card
                  key={n.id}
                  sx={{
                    bgcolor: "surfaceContainer",
                    transition: "transform 160ms ease, box-shadow 160ms ease",
                    "&:hover": {
                      transform: "translateY(-2px)",
                      boxShadow: "0 6px 20px rgba(0, 0, 0, 0.08)",
                    },
                  }}
                >
                  <CardActionArea
                    onClick={() => openNode(n)}
                    aria-label={n.type === "folder" ? `Mở thư mục ${n.name}` : `Xem trước ${n.name}`}
                    sx={{ p: 0 }}
                  >
                    <Box
                      sx={{
                        height: 118,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        bgcolor: "surfaceContainerHigh",
                        position: "relative",
                        overflow: "hidden",
                      }}
                    >
                      {isImage ? (
                        <Box
                          component="img"
                          src={nodeContentUrl(n.id, false)}
                          alt={n.name}
                          loading="lazy"
                          sx={{ width: "100%", height: "100%", objectFit: "cover" }}
                        />
                      ) : (
                        <FileIcon
                          type={n.type}
                          mimeType={n.mimeType}
                          name={n.name}
                          sx={{ fontSize: 48 }}
                        />
                      )}
                    </Box>
                  </CardActionArea>
                  <CardContent sx={{ p: 1.5, "&:last-child": { pb: 1.5 } }}>
                    <Stack direction="row" spacing={0.5} sx={{ alignItems: "center", justifyContent: "space-between" }}>
                      <Box sx={{ minWidth: 0, flex: 1 }}>
                        <Typography variant="body2" noWrap title={n.name} sx={{ fontWeight: 600 }}>
                          {n.name}
                        </Typography>
                        <Typography variant="caption" color="text.secondary" noWrap sx={{ display: "block" }}>
                          {n.type === "folder" ? "Thư mục" : formatBytes(n.size)}
                        </Typography>
                      </Box>
                      <Stack direction="row" spacing={0}>
                        {isOwner && (
                          <IconButton
                            size="small"
                            onClick={() => setShareNode(n)}
                            aria-label={`Chia sẻ ${n.name}`}
                          >
                            <ShareRoundedIcon fontSize="small" />
                          </IconButton>
                        )}
                        <IconButton
                          size="small"
                          onClick={(e) => openMoreMenu(e, n)}
                          aria-label={`Thao tác ${n.name}`}
                        >
                          <MoreVertRoundedIcon fontSize="small" />
                        </IconButton>
                      </Stack>
                    </Stack>
                  </CardContent>
                </Card>
              );
            })}
          </Box>
        )}
      </Box>

      {/* Node Context Menu */}
      <Menu
        anchorEl={menuAnchor}
        open={Boolean(menuAnchor && menuNode)}
        onClose={closeMoreMenu}
      >
        {menuNode && menuNode.type === "file" && (
          <MenuItem
            onClick={() => {
              const target = menuNode;
              closeMoreMenu();
              openNode(target);
            }}
          >
            <ListItemIcon>
              <VisibilityRoundedIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText>Xem trước</ListItemText>
          </MenuItem>
        )}
        {menuNode && menuNode.type === "file" && (
          <MenuItem
            component="a"
            href={nodeContentUrl(menuNode.id, true)}
            download={menuNode.name}
            onClick={closeMoreMenu}
          >
            <ListItemIcon>
              <DownloadRoundedIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText>Tải xuống</ListItemText>
          </MenuItem>
        )}
        {menuNode && (!menuNode.permission || menuNode.permission === "owner") && (
          <MenuItem
            onClick={() => {
              const target = menuNode;
              closeMoreMenu();
              setShareNode(target);
            }}
          >
            <ListItemIcon>
              <ShareRoundedIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText>Chia sẻ</ListItemText>
          </MenuItem>
        )}
        {menuNode &&
          (!menuNode.permission ||
            menuNode.permission === "owner" ||
            menuNode.permission === "write") && (
            <MenuItem
              data-testid="menu-rename"
              onClick={() => {
                const target = menuNode;
                closeMoreMenu();
                setRenameTarget(target);
                setRenameValue(target.name);
              }}
            >
              <ListItemIcon>
                <DriveFileRenameOutlineRoundedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>Đổi tên</ListItemText>
            </MenuItem>
          )}
        {menuNode &&
          (!menuNode.permission ||
            menuNode.permission === "owner" ||
            menuNode.permission === "write") && (
            <MenuItem
              data-testid="menu-move"
              onClick={() => {
                const target = menuNode;
                closeMoreMenu();
                setTransferMode("move");
                setTransferTarget(target);
                setSelectedDestId(target.parentId ?? "__root__");
              }}
            >
              <ListItemIcon>
                <DriveFileMoveRoundedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText>Di chuyển</ListItemText>
            </MenuItem>
          )}
        {menuNode && (
          <MenuItem
            data-testid="menu-copy"
            onClick={() => {
              const target = menuNode;
              closeMoreMenu();
              setTransferMode("copy");
              setTransferTarget(target);
              setSelectedDestId("__root__");
            }}
          >
            <ListItemIcon>
              <ContentCopyRoundedIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText>Sao chép vào Ổ đĩa của tôi</ListItemText>
          </MenuItem>
        )}
        {menuNode &&
          (!menuNode.permission ||
            menuNode.permission === "owner" ||
            menuNode.permission === "write") && (
            <>
              <Divider />
              <MenuItem
                data-testid="menu-trash"
                sx={{ color: "error.main" }}
                onClick={() => {
                  const target = menuNode;
                  closeMoreMenu();
                  void handleTrash(target);
                }}
              >
                <ListItemIcon sx={{ color: "error.main" }}>
                  <DeleteOutlineRoundedIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText>Chuyển vào thùng rác</ListItemText>
              </MenuItem>
            </>
          )}
      </Menu>

      {/* Floating Upload Queue Card */}
      {uploads.length > 0 && (
        <Paper
          elevation={4}
          data-testid="upload-queue-card"
          sx={{
            position: "fixed",
            bottom: 24,
            right: 24,
            width: 380,
            maxWidth: "calc(100vw - 32px)",
            borderRadius: 2,
            border: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
            overflow: "hidden",
            zIndex: (t) => t.zIndex.snackbar,
          }}
        >
          <Stack
            direction="row"
            sx={{
              alignItems: "center",
              justifyContent: "space-between",
              px: 2,
              py: 1.25,
              bgcolor: "primaryContainer",
              color: "onPrimaryContainer",
            }}
          >
            <Typography variant="subtitle2">
              {hasActiveUploads
                ? `Đang tải lên (${uploads.filter((u) => u.status === "uploading").length})`
                : `Đã hoàn tất tải lên (${uploads.length})`}
            </Typography>
            <IconButton
              size="small"
              onClick={() => {
                if (hasActiveUploads) {
                  setUploads((prev) => prev.filter((u) => u.status === "uploading"));
                } else {
                  setUploads([]);
                }
              }}
              aria-label="Đóng hàng đợi tải lên"
              sx={{ color: "inherit" }}
            >
              <CloseRoundedIcon fontSize="small" />
            </IconButton>
          </Stack>
          <Box sx={{ maxHeight: 280, overflowY: "auto", p: 1.5 }}>
            <Stack spacing={1.25} divider={<Divider flexItem />}>
              {uploads.map((u) => {
                const etaText = formatEta(u.etaSeconds);
                const speedText = formatSpeed(u.speedBytesPerSec);
                return (
                  <Box key={u.id}>
                    <Stack
                      direction="row"
                      spacing={1}
                      sx={{ alignItems: "center", justifyContent: "space-between", minWidth: 0 }}
                    >
                      <Box sx={{ minWidth: 0, flex: 1 }}>
                        <Typography variant="body2" noWrap title={u.name} sx={{ fontWeight: 500 }}>
                          {u.name}
                        </Typography>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ display: "block", fontVariantNumeric: "tabular-nums" }}
                        >
                          {formatBytes(u.size)}
                        </Typography>
                      </Box>

                      <Stack
                        direction="row"
                        spacing={0.5}
                        sx={{ alignItems: "center", flexShrink: 0 }}
                      >
                        {u.status === "done" ? (
                          <CheckCircleRoundedIcon fontSize="small" color="success" />
                        ) : u.status === "error" ? (
                          <ErrorOutlineRoundedIcon fontSize="small" color="error" />
                        ) : u.status === "cancelled" ? (
                          <Chip
                            size="small"
                            variant="outlined"
                            label="Đã hủy"
                            sx={{
                              height: 22,
                              fontSize: "0.7rem",
                              color: "text.secondary",
                            }}
                          />
                        ) : (
                          <>
                            <Typography
                              variant="caption"
                              sx={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}
                            >
                              {u.progress}%
                            </Typography>
                            <Tooltip title="Hủy tải lên">
                              <IconButton
                                size="small"
                                onClick={() => handleCancelUpload(u.id)}
                                aria-label="Hủy tải lên"
                                data-testid={`cancel-upload-${u.id}`}
                                sx={{ p: 0.25 }}
                              >
                                <CloseRoundedIcon fontSize="small" />
                              </IconButton>
                            </Tooltip>
                          </>
                        )}
                      </Stack>
                    </Stack>

                    {u.status === "uploading" && (
                      <>
                        <LinearProgress
                          variant="determinate"
                          value={u.progress}
                          sx={{ mt: 0.75, borderRadius: 999, height: 6 }}
                        />
                        <Stack
                          direction="row"
                          spacing={1}
                          useFlexGap
                          sx={{
                            mt: 0.5,
                            alignItems: "center",
                            justifyContent: "space-between",
                            flexWrap: "wrap",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          <Typography variant="caption" color="text.secondary" noWrap>
                            {etaText ? `${speedText} · ${etaText}` : speedText}
                          </Typography>
                          {u.totalChunks > 0 && (
                            <Typography variant="caption" color="text.secondary" noWrap>
                              {u.completedChunks}/{u.totalChunks} phần
                            </Typography>
                          )}
                        </Stack>
                        {u.retryingChunk && (
                          <Typography
                            variant="caption"
                            color="warning.main"
                            sx={{ display: "block", mt: 0.25 }}
                          >
                            Đang thử lại phần #{u.retryingChunk.chunkIndex + 1} (
                            {u.retryingChunk.attempt}/{u.retryingChunk.maxAttempts})…
                          </Typography>
                        )}
                      </>
                    )}

                    {u.status === "error" && u.error && (
                      <Typography variant="caption" color="error" sx={{ display: "block", mt: 0.25 }}>
                        {u.error}
                      </Typography>
                    )}
                  </Box>
                );
              })}
            </Stack>
          </Box>
        </Paper>
      )}

      {/* Create Folder Dialog */}
      <Dialog
        open={createOpen}
        onClose={() => !creatingFolder && setCreateOpen(false)}
        maxWidth="xs"
        fullWidth
        data-testid="dialog-create-folder"
      >
        <DialogTitle>Tạo thư mục mới</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            fullWidth
            margin="dense"
            label="Tên thư mục"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleCreateFolderSubmit();
              }
            }}
            slotProps={{
              htmlInput: { "data-testid": "create-folder-input" },
            }}
          />
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setCreateOpen(false)} disabled={creatingFolder}>
            Hủy
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleCreateFolderSubmit()}
            disabled={creatingFolder || !newFolderName.trim()}
            startIcon={creatingFolder ? <CircularProgress size={16} color="inherit" /> : undefined}
            data-testid="create-folder-submit"
          >
            {creatingFolder ? "Đang tạo…" : "Tạo"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Rename Dialog */}
      <Dialog
        open={Boolean(renameTarget)}
        onClose={() => !renaming && setRenameTarget(null)}
        maxWidth="xs"
        fullWidth
        data-testid="dialog-rename"
      >
        <DialogTitle>Đổi tên</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            fullWidth
            margin="dense"
            label="Tên mới"
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleRenameSubmit();
              }
            }}
            slotProps={{
              htmlInput: { "data-testid": "rename-input" },
            }}
          />
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setRenameTarget(null)} disabled={renaming}>
            Hủy
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleRenameSubmit()}
            disabled={renaming || !renameValue.trim()}
            startIcon={renaming ? <CircularProgress size={16} color="inherit" /> : undefined}
            data-testid="rename-submit"
          >
            {renaming ? "Đang lưu…" : "Lưu"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Move / Copy Dialog using SimpleTreeView */}
      <Dialog
        open={Boolean(transferMode && transferTarget)}
        onClose={() => !transferring && setTransferMode(null)}
        maxWidth="xs"
        fullWidth
        data-testid="dialog-move"
      >
        <DialogTitle>
          {transferMode === "move" ? "Di chuyển tới thư mục" : "Sao chép tới thư mục"}
        </DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
            Chọn thư mục đích cho "{transferTarget?.name}":
          </Typography>
          <Box
            sx={{
              p: 1.5,
              borderRadius: 3,
              bgcolor: "surfaceContainer",
              maxHeight: 300,
              overflowY: "auto",
            }}
          >
            <SimpleTreeView
              selectedItems={selectedDestId}
              onSelectedItemsChange={(_, itemId) => {
                if (typeof itemId === "string" && !disabledDestIds.has(itemId)) {
                  setSelectedDestId(itemId);
                }
              }}
            >
              <TreeItem
                itemId="__root__"
                label={
                  <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", py: 0.25 }}>
                    <HomeRoundedIcon fontSize="small" color="primary" />
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                      Ổ đĩa của tôi (Thư mục gốc)
                    </Typography>
                  </Stack>
                }
              >
                {renderSelectableTree(nestedTree, disabledDestIds)}
              </TreeItem>
            </SimpleTreeView>
          </Box>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setTransferMode(null)} disabled={transferring}>
            Hủy
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleTransferSubmit()}
            disabled={transferring}
            startIcon={transferring ? <CircularProgress size={16} color="inherit" /> : undefined}
            data-testid="move-submit"
          >
            {transferring
              ? "Đang xử lý…"
              : transferMode === "move"
                ? "Di chuyển"
                : "Sao chép"}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Preview & Share Dialogs */}
      <PreviewDialog
        open={Boolean(previewTarget)}
        target={previewTarget}
        onClose={() => setPreviewTarget(null)}
      />

      <ShareDialog
        open={Boolean(shareNode)}
        node={shareNode}
        onClose={() => setShareNode(null)}
        onNotify={onNotify}
      />
    </Box>
  );
}
