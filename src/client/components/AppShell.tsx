import AddRoundedIcon from "@mui/icons-material/AddRounded";
import AdminPanelSettingsRoundedIcon from "@mui/icons-material/AdminPanelSettingsRounded";
import ClearRoundedIcon from "@mui/icons-material/ClearRounded";
import CloudQueueRoundedIcon from "@mui/icons-material/CloudQueueRounded";
import CreateNewFolderRoundedIcon from "@mui/icons-material/CreateNewFolderRounded";
import DarkModeRoundedIcon from "@mui/icons-material/DarkModeRounded";
import DeleteOutlineRoundedIcon from "@mui/icons-material/DeleteOutlineRounded";
import DnsRoundedIcon from "@mui/icons-material/DnsRounded";
import ExpandLessRoundedIcon from "@mui/icons-material/ExpandLessRounded";
import ExpandMoreRoundedIcon from "@mui/icons-material/ExpandMoreRounded";
import FolderOutlinedIcon from "@mui/icons-material/FolderOutlined";
import GroupOutlinedIcon from "@mui/icons-material/GroupOutlined";
import KeyRoundedIcon from "@mui/icons-material/KeyRounded";
import LightModeRoundedIcon from "@mui/icons-material/LightModeRounded";
import LogoutRoundedIcon from "@mui/icons-material/LogoutRounded";
import MenuRoundedIcon from "@mui/icons-material/MenuRounded";
import SearchRoundedIcon from "@mui/icons-material/SearchRounded";
import SettingsOutlinedIcon from "@mui/icons-material/SettingsOutlined";
import ShareOutlinedIcon from "@mui/icons-material/ShareOutlined";
import StorageRoundedIcon from "@mui/icons-material/StorageRounded";
import UploadFileRoundedIcon from "@mui/icons-material/UploadFileRounded";
import AppBar from "@mui/material/AppBar";
import Avatar from "@mui/material/Avatar";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import Collapse from "@mui/material/Collapse";
import Divider from "@mui/material/Divider";
import Drawer from "@mui/material/Drawer";
import Fab from "@mui/material/Fab";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import InputBase from "@mui/material/InputBase";
import LinearProgress from "@mui/material/LinearProgress";
import List from "@mui/material/List";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Menu from "@mui/material/Menu";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import Toolbar from "@mui/material/Toolbar";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useColorScheme, useTheme } from "@mui/material/styles";
import useMediaQuery from "@mui/material/useMediaQuery";
import { SimpleTreeView } from "@mui/x-tree-view/SimpleTreeView";
import { TreeItem } from "@mui/x-tree-view/TreeItem";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { FolderTreeItem, UserPublic } from "../../shared/types.js";
import { type FolderTreeNode, buildFolderTree, formatBytes } from "../utils/format.js";

export type AppSection =
  | "drive"
  | "shared"
  | "my-shares"
  | "trash"
  | "webdav"
  | "s3"
  | "settings"
  | "admin";

const DRAWER_WIDTH = 272;

export interface AppShellProps {
  user: UserPublic;
  section: AppSection;
  activeFolderId: string | null;
  folderTree: FolderTreeItem[];
  searchQuery: string;
  onSelectSection: (section: AppSection) => void;
  onSelectFolder: (folderId: string | null) => void;
  onSearchChange: (q: string) => void;
  onTriggerUpload: () => void;
  onTriggerNewFolder: () => void;
  onLogout: () => void;
  children: ReactNode;
}

function renderTreeNodes(nodes: FolderTreeNode[]) {
  return nodes.map((node) => (
    <TreeItem
      key={node.id}
      itemId={node.id}
      label={
        <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", py: 0.25, minWidth: 0 }}>
          <FolderOutlinedIcon aria-hidden="true" sx={{ fontSize: 16, color: "primary.main", flexShrink: 0 }} />
          <Typography variant="body2" noWrap sx={{ fontSize: "0.84rem" }}>
            {node.name}
          </Typography>
        </Stack>
      }
    >
      {node.children.length > 0 ? renderTreeNodes(node.children) : null}
    </TreeItem>
  ));
}

export function AppShell({
  user,
  section,
  activeFolderId,
  folderTree,
  searchQuery,
  onSelectSection,
  onSelectFolder,
  onSearchChange,
  onTriggerUpload,
  onTriggerNewFolder,
  onLogout,
  children,
}: AppShellProps) {
  const muiTheme = useTheme();
  const isDesktop = useMediaQuery(muiTheme.breakpoints.up("md"));
  const { mode, systemMode, setMode } = useColorScheme();
  const effectiveMode = mode === "system" ? systemMode ?? "light" : mode ?? "light";

  const [mobileOpen, setMobileOpen] = useState(false);
  const [fabAnchor, setFabAnchor] = useState<HTMLElement | null>(null);
  const [userAnchor, setUserAnchor] = useState<HTMLElement | null>(null);
  const [treeOpen, setTreeOpen] = useState(true);
  const [localSearch, setLocalSearch] = useState(searchQuery);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setLocalSearch(searchQuery);
  }, [searchQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (localSearch !== searchQuery) {
        onSearchChange(localSearch);
      }
    }, 280);
    return () => window.clearTimeout(timer);
  }, [localSearch, searchQuery, onSearchChange]);

  // Press Ctrl+K / Cmd+K (outside open dialogs) to focus global search
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== "k") return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const nestedTree = useMemo(() => buildFolderTree(folderTree), [folderTree]);

  const quotaPercent = useMemo(() => {
    if (user.quotaBytes <= 0) return 0;
    return Math.min(100, Math.round((user.usedBytes / user.quotaBytes) * 100));
  }, [user.usedBytes, user.quotaBytes]);

  const handleToggleColorScheme = () => {
    setMode(effectiveMode === "dark" ? "light" : "dark");
  };

  const handleNavClick = (next: AppSection) => {
    onSelectSection(next);
    setMobileOpen(false);
  };

  const navItems: Array<{
    id: AppSection;
    label: string;
    icon: ReactNode;
    testId: string;
  }> = [
    {
      id: "drive",
      label: "Ổ đĩa của tôi",
      icon: <CloudQueueRoundedIcon fontSize="small" aria-hidden="true" />,
      testId: "nav-drive",
    },
    {
      id: "shared",
      label: "Được chia sẻ",
      icon: <GroupOutlinedIcon fontSize="small" aria-hidden="true" />,
      testId: "nav-shared",
    },
    {
      id: "my-shares",
      label: "Chia sẻ của tôi",
      icon: <ShareOutlinedIcon fontSize="small" aria-hidden="true" />,
      testId: "nav-my-shares",
    },
    {
      id: "trash",
      label: "Thùng rác",
      icon: <DeleteOutlineRoundedIcon fontSize="small" aria-hidden="true" />,
      testId: "nav-trash",
    },
    {
      id: "webdav",
      label: "WebDAV & Token",
      icon: <KeyRoundedIcon fontSize="small" aria-hidden="true" />,
      testId: "nav-webdav",
    },
    {
      id: "s3",
      label: "S3 API / Keys",
      icon: <DnsRoundedIcon fontSize="small" aria-hidden="true" />,
      testId: "nav-s3",
    },
    {
      id: "settings",
      label: "Cài đặt",
      icon: <SettingsOutlinedIcon fontSize="small" aria-hidden="true" />,
      testId: "nav-settings",
    },
  ];

  if (user.role === "admin") {
    navItems.push({
      id: "admin",
      label: "Quản trị",
      icon: <AdminPanelSettingsRoundedIcon fontSize="small" aria-hidden="true" />,
      testId: "nav-admin",
    });
  }

  const drawerContent = (
    <Box
      sx={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        px: 1.5,
        pb: 2,
        pt: 1.5,
      }}
    >
      {/* Brand header inside drawer */}
      <Stack direction="row" spacing={1.25} sx={{ alignItems: "center", px: 1.5, mb: 2 }}>
        <Box
          aria-hidden="true"
          sx={{
            width: 36,
            height: 36,
            borderRadius: 2.5,
            bgcolor: "primary.main",
            color: "primary.contrastText",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <CloudQueueRoundedIcon fontSize="small" />
        </Box>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="subtitle1" translate="no" noWrap sx={{ lineHeight: 1.15 }}>
            DiscordVault
          </Typography>
          <Typography variant="caption" color="text.secondary" noWrap sx={{ display: "block" }}>
            Encrypted Drive
          </Typography>
        </Box>
      </Stack>

      {/* M3 Extended FAB */}
      <Box sx={{ px: 0.5, mb: 2 }}>
        <Fab
          variant="extended"
          size="medium"
          data-testid="fab-new"
          aria-haspopup="menu"
          aria-expanded={Boolean(fabAnchor)}
          onClick={(e) => setFabAnchor(e.currentTarget)}
          sx={{ px: 2.5, height: 48, gap: 1, fontWeight: 600 }}
        >
          <AddRoundedIcon aria-hidden="true" />
          Mới
        </Fab>
        <Menu
          anchorEl={fabAnchor}
          open={Boolean(fabAnchor)}
          onClose={() => setFabAnchor(null)}
          anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
        >
          <MenuItem
            data-testid="fab-upload-file"
            onClick={() => {
              setFabAnchor(null);
              setMobileOpen(false);
              onTriggerUpload();
            }}
          >
            <ListItemIcon>
              <UploadFileRoundedIcon fontSize="small" aria-hidden="true" />
            </ListItemIcon>
            <ListItemText>Tải tệp lên</ListItemText>
          </MenuItem>
          <MenuItem
            data-testid="fab-new-folder"
            onClick={() => {
              setFabAnchor(null);
              setMobileOpen(false);
              onTriggerNewFolder();
            }}
          >
            <ListItemIcon>
              <CreateNewFolderRoundedIcon fontSize="small" aria-hidden="true" />
            </ListItemIcon>
            <ListItemText>Tạo thư mục mới</ListItemText>
          </MenuItem>
        </Menu>
      </Box>

      {/* Navigation items */}
      <Box component="nav" aria-label="Điều hướng chính">
        <List dense disablePadding>
          {navItems.map((item) => (
            <ListItemButton
              key={item.id}
              selected={section === item.id}
              aria-current={section === item.id ? "page" : undefined}
              data-testid={item.testId}
              onClick={() => handleNavClick(item.id)}
            >
              <ListItemIcon sx={{ minWidth: 36 }}>{item.icon}</ListItemIcon>
              <ListItemText
                primary={item.label}
                slotProps={{
                  primary: {
                    variant: "body2",
                    sx: { fontWeight: section === item.id ? 600 : 500 },
                  },
                }}
              />
            </ListItemButton>
          ))}
        </List>
      </Box>

      {/* Collapsible Folder Tree */}
      <Box sx={{ mt: 2, flex: 1, minHeight: 0, overflowY: "auto" }}>
        <ListItemButton
          dense
          aria-expanded={treeOpen}
          onClick={() => setTreeOpen((v) => !v)}
          sx={{ py: 0.5, px: 1.5, borderRadius: 3 }}
        >
          <ListItemText
            primary="Cây thư mục"
            slotProps={{
              primary: {
                variant: "caption",
                color: "text.secondary",
                sx: { fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em" },
              },
            }}
          />
          {treeOpen ? (
            <ExpandLessRoundedIcon fontSize="small" color="action" aria-hidden="true" />
          ) : (
            <ExpandMoreRoundedIcon fontSize="small" color="action" aria-hidden="true" />
          )}
        </ListItemButton>
        <Collapse in={treeOpen}>
          <Box sx={{ px: 0.5, pt: 0.5 }}>
            <SimpleTreeView
              aria-label="Cây thư mục"
              selectedItems={section === "drive" ? activeFolderId ?? "__root__" : null}
              onSelectedItemsChange={(_, itemId) => {
                if (typeof itemId === "string") {
                  onSelectFolder(itemId === "__root__" ? null : itemId);
                  setMobileOpen(false);
                }
              }}
              sx={{
                "& .MuiTreeItem-content": {
                  borderRadius: 999,
                  py: 0.4,
                  px: 1,
                },
              }}
            >
              <TreeItem
                itemId="__root__"
                label={
                  <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", py: 0.25 }}>
                    <CloudQueueRoundedIcon aria-hidden="true" sx={{ fontSize: 16, color: "primary.main" }} />
                    <Typography variant="body2" sx={{ fontWeight: 500, fontSize: "0.84rem" }}>
                      Thư mục gốc
                    </Typography>
                  </Stack>
                }
              >
                {renderTreeNodes(nestedTree)}
              </TreeItem>
            </SimpleTreeView>
          </Box>
        </Collapse>
      </Box>

      {/* Quota progress bar */}
      <Box
        sx={{
          mt: 2,
          p: 1.75,
          borderRadius: 2,
          bgcolor: "surfaceContainer",
          fontVariantNumeric: "tabular-nums",
        }}
        data-testid="sidebar-quota"
      >
        <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between", mb: 0.75 }}>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
            <StorageRoundedIcon aria-hidden="true" sx={{ fontSize: 16, color: "primary.main" }} />
            <Typography variant="caption" sx={{ fontWeight: 600 }}>
              Dung lượng lưu trữ
            </Typography>
          </Stack>
          <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600 }}>
            {quotaPercent}%
          </Typography>
        </Stack>
        <LinearProgress
          variant="determinate"
          value={quotaPercent}
          aria-label={`Đã dùng ${quotaPercent}% dung lượng lưu trữ`}
          color={quotaPercent >= 90 ? "error" : quotaPercent >= 75 ? "warning" : "primary"}
          sx={{ height: 7, borderRadius: 999, mb: 0.75 }}
        />
        <Typography variant="caption" color="text.secondary">
          Đã dùng {formatBytes(user.usedBytes)} / {formatBytes(user.quotaBytes)}
        </Typography>
      </Box>
    </Box>
  );

  return (
    <Box sx={{ display: "flex", minHeight: "100dvh", bgcolor: "background.default" }}>
      {/* Skip to main content link for keyboard users */}
      <Box
        component="a"
        href="#main-content"
        sx={{
          position: "fixed",
          top: -64,
          left: 16,
          zIndex: (t) => t.zIndex.tooltip + 10,
          px: 2,
          py: 1,
          borderRadius: 999,
          bgcolor: "primary.main",
          color: "primary.contrastText",
          fontWeight: 600,
          fontSize: "0.875rem",
          textDecoration: "none",
          transition: "top 150ms ease",
          "&:focus": {
            top: 12,
          },
        }}
      >
        Chuyển đến nội dung chính
      </Box>

      {/* Single responsive Drawer to avoid duplicate nav landmarks in DOM */}
      {isDesktop ? (
        <Drawer
          variant="permanent"
          open
          sx={{
            width: DRAWER_WIDTH,
            flexShrink: 0,
            "& .MuiDrawer-paper": { width: DRAWER_WIDTH, boxSizing: "border-box" },
          }}
        >
          {drawerContent}
        </Drawer>
      ) : (
        <Drawer
          variant="temporary"
          open={mobileOpen}
          onClose={() => setMobileOpen(false)}
          sx={{
            "& .MuiDrawer-paper": { width: DRAWER_WIDTH, boxSizing: "border-box" },
          }}
        >
          {drawerContent}
        </Drawer>
      )}

      {/* Main Content Area */}
      <Box sx={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
        <AppBar position="sticky" sx={{ zIndex: (t) => t.zIndex.appBar }}>
          <Toolbar sx={{ gap: 1.5, px: { xs: 1.5, md: 2.5 }, minHeight: 68 }}>
            <IconButton
              edge="start"
              onClick={() => setMobileOpen(true)}
              sx={{ display: { md: "none" } }}
              aria-label="Mở menu điều hướng"
            >
              <MenuRoundedIcon />
            </IconButton>

            {/* Pill Search Bar */}
            <Box
              role="search"
              sx={{
                flex: 1,
                maxWidth: 680,
                display: "flex",
                alignItems: "center",
                bgcolor: "surfaceContainer",
                borderRadius: 999,
                px: 2,
                py: 0.75,
                transition: "box-shadow 160ms ease, background-color 160ms ease",
                "&:focus-within": {
                  bgcolor: "background.paper",
                  boxShadow: (t) => `0 0 0 2px ${(t.vars ?? t).palette.primary.main}`,
                },
              }}
            >
              <SearchRoundedIcon aria-hidden="true" sx={{ color: "text.secondary", mr: 1.25 }} fontSize="small" />
              <InputBase
                fullWidth
                inputRef={searchInputRef}
                placeholder="Tìm kiếm tệp và thư mục trong DiscordVault…"
                value={localSearch}
                onChange={(e) => setLocalSearch(e.target.value)}
                sx={{
                  "& input::placeholder": {
                    color: "text.secondary",
                    opacity: 0.9,
                  },
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    if (localSearch) {
                      setLocalSearch("");
                      onSearchChange("");
                    } else {
                      searchInputRef.current?.blur();
                    }
                  }
                }}
                inputProps={{
                  "aria-label": "Tìm kiếm tệp",
                  "data-testid": "global-search-input",
                  autoComplete: "off",
                }}
                endAdornment={
                  localSearch ? (
                    <InputAdornment position="end">
                      <IconButton
                        size="small"
                        aria-label="Xóa từ khóa tìm kiếm"
                        onClick={() => {
                          setLocalSearch("");
                          onSearchChange("");
                          searchInputRef.current?.focus();
                        }}
                      >
                        <ClearRoundedIcon fontSize="small" />
                      </IconButton>
                    </InputAdornment>
                  ) : (
                    <Box
                      component="kbd"
                      aria-hidden="true"
                      sx={{
                        display: { xs: "none", sm: "inline-flex" },
                        alignItems: "center",
                        justifyContent: "center",
                        height: 22,
                        px: 0.75,
                        borderRadius: 1,
                        fontSize: "0.72rem",
                        fontWeight: 600,
                        fontFamily: "inherit",
                        whiteSpace: "nowrap",
                        color: "text.secondary",
                        bgcolor: "background.paper",
                        border: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
                      }}
                    >
                      Ctrl K
                    </Box>
                  )
                }
              />
            </Box>

            <Box sx={{ flexGrow: 1, display: { xs: "none", sm: "block" } }} />

            {/* Light/Dark Mode Toggle */}
            <Tooltip title={effectiveMode === "dark" ? "Chế độ sáng" : "Chế độ tối"}>
              <IconButton
                onClick={handleToggleColorScheme}
                aria-label="Đổi giao diện sáng tối"
                data-testid="theme-toggle-btn"
              >
                {effectiveMode === "dark" ? <LightModeRoundedIcon /> : <DarkModeRoundedIcon />}
              </IconButton>
            </Tooltip>

            {/* User Avatar & Menu */}
            <Tooltip title={`Tài khoản: ${user.username}`}>
              <IconButton
                onClick={(e) => setUserAnchor(e.currentTarget)}
                aria-label={`Menu tài khoản ${user.username}`}
                aria-haspopup="menu"
                aria-expanded={Boolean(userAnchor)}
                sx={{ p: 0.5 }}
                data-testid="user-menu-btn"
              >
                <Avatar
                  sx={{
                    width: 36,
                    height: 36,
                    bgcolor: "primaryContainer",
                    color: "onPrimaryContainer",
                    fontSize: "0.95rem",
                    fontWeight: 700,
                  }}
                >
                  {user.username.slice(0, 1).toUpperCase()}
                </Avatar>
              </IconButton>
            </Tooltip>

            <Menu
              anchorEl={userAnchor}
              open={Boolean(userAnchor)}
              onClose={() => setUserAnchor(null)}
              anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
              transformOrigin={{ vertical: "top", horizontal: "right" }}
            >
              <Box sx={{ px: 2, py: 1.25 }}>
                <Typography variant="subtitle2">{user.username}</Typography>
                <Chip
                  size="small"
                  label={user.role === "admin" ? "Quản trị viên" : "Thành viên"}
                  color={user.role === "admin" ? "primary" : "default"}
                  sx={{ mt: 0.5 }}
                />
              </Box>
              <Divider />
              <MenuItem
                onClick={() => {
                  setUserAnchor(null);
                  onSelectSection("settings");
                }}
              >
                <ListItemIcon>
                  <SettingsOutlinedIcon fontSize="small" aria-hidden="true" />
                </ListItemIcon>
                <ListItemText>Cài đặt tài khoản</ListItemText>
              </MenuItem>
              <Divider />
              <MenuItem
                data-testid="menu-logout"
                sx={{ color: "error.main" }}
                onClick={() => {
                  setUserAnchor(null);
                  onLogout();
                }}
              >
                <ListItemIcon sx={{ color: "error.main" }}>
                  <LogoutRoundedIcon fontSize="small" aria-hidden="true" />
                </ListItemIcon>
                <ListItemText>Đăng xuất</ListItemText>
              </MenuItem>
            </Menu>
          </Toolbar>
        </AppBar>

        {/* Main Surface Workspace Container */}
        <Box
          id="main-content"
          component="main"
          tabIndex={-1}
          sx={{
            flex: 1,
            borderRadius: 0,
            bgcolor: "background.paper",
            borderTop: (t) => `1px solid ${(t.vars ?? t).palette.divider}`,
            borderLeft: (t) => ({ md: `1px solid ${(t.vars ?? t).palette.divider}` }),
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
            minHeight: "calc(100dvh - 68px)",
            "&:focus": {
              outline: "none",
            },
          }}
        >
          {children}
        </Box>
      </Box>
    </Box>
  );
}
