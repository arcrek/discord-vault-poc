import AudioFileRoundedIcon from "@mui/icons-material/AudioFileRounded";
import CodeRoundedIcon from "@mui/icons-material/CodeRounded";
import DescriptionRoundedIcon from "@mui/icons-material/DescriptionRounded";
import FolderRoundedIcon from "@mui/icons-material/FolderRounded";
import FolderSharedRoundedIcon from "@mui/icons-material/FolderSharedRounded";
import FolderZipRoundedIcon from "@mui/icons-material/FolderZipRounded";
import ImageRoundedIcon from "@mui/icons-material/ImageRounded";
import InsertDriveFileRoundedIcon from "@mui/icons-material/InsertDriveFileRounded";
import PictureAsPdfRoundedIcon from "@mui/icons-material/PictureAsPdfRounded";
import VideoFileRoundedIcon from "@mui/icons-material/VideoFileRounded";
import type { SvgIconProps } from "@mui/material/SvgIcon";
import type { NodeType } from "../../shared/types.js";

export interface FileIconProps extends SvgIconProps {
  type: NodeType;
  mimeType?: string;
  name?: string;
  shared?: boolean;
}

export function FileIcon({
  type,
  mimeType = "",
  name = "",
  shared = false,
  sx,
  ...rest
}: FileIconProps) {
  if (type === "folder") {
    const FolderComp = shared ? FolderSharedRoundedIcon : FolderRoundedIcon;
    return <FolderComp sx={{ color: "#4b6cb7", ...sx }} {...rest} />;
  }

  const lower = mimeType.toLowerCase();
  const ext = name.toLowerCase();

  if (lower.startsWith("video/")) {
    return <VideoFileRoundedIcon sx={{ color: "#d93025", ...sx }} {...rest} />;
  }
  if (lower.startsWith("image/")) {
    return <ImageRoundedIcon sx={{ color: "#1e8e3e", ...sx }} {...rest} />;
  }
  if (lower.startsWith("audio/")) {
    return <AudioFileRoundedIcon sx={{ color: "#9334e6", ...sx }} {...rest} />;
  }
  if (lower === "application/pdf" || ext.endsWith(".pdf")) {
    return <PictureAsPdfRoundedIcon sx={{ color: "#ea4335", ...sx }} {...rest} />;
  }
  if (
    lower.includes("zip") ||
    lower.includes("tar") ||
    lower.includes("gzip") ||
    /\.(zip|rar|7z|tar|gz)$/.test(ext)
  ) {
    return <FolderZipRoundedIcon sx={{ color: "#f29900", ...sx }} {...rest} />;
  }
  if (
    lower.includes("json") ||
    lower.includes("javascript") ||
    lower.includes("typescript") ||
    lower.includes("xml") ||
    /\.(ts|tsx|js|jsx|json|py|go|rs|html|css|sql|sh)$/.test(ext)
  ) {
    return <CodeRoundedIcon sx={{ color: "#00897b", ...sx }} {...rest} />;
  }
  if (lower.startsWith("text/") || /\.(txt|md|csv|log|doc|docx)$/.test(ext)) {
    return <DescriptionRoundedIcon sx={{ color: "#1a73e8", ...sx }} {...rest} />;
  }

  return <InsertDriveFileRoundedIcon sx={{ color: "text.secondary", ...sx }} {...rest} />;
}
