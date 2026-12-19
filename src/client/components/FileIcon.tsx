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
import type { SxProps, Theme } from "@mui/material/styles";
import type { NodeType } from "../../shared/types.js";

export interface FileIconProps extends SvgIconProps {
  type: NodeType;
  mimeType?: string;
  name?: string;
  shared?: boolean;
}

function adaptiveColor(light: string, dark: string): SxProps<Theme> {
  return (theme) => ({
    color: light,
    ...theme.applyStyles("dark", { color: dark }),
  });
}

export function FileIcon({
  type,
  mimeType = "",
  name = "",
  shared = false,
  sx,
  ...rest
}: FileIconProps) {
  const mergeSx = (colorSx: SxProps<Theme>): SxProps<Theme> =>
    sx ? [colorSx, ...(Array.isArray(sx) ? sx : [sx])] : colorSx;

  if (type === "folder") {
    const FolderComp = shared ? FolderSharedRoundedIcon : FolderRoundedIcon;
    return <FolderComp aria-hidden="true" sx={mergeSx(adaptiveColor("#3b5ba9", "#adc6ff"))} {...rest} />;
  }

  const lower = mimeType.toLowerCase();
  const ext = name.toLowerCase();

  if (lower.startsWith("video/")) {
    return <VideoFileRoundedIcon aria-hidden="true" sx={mergeSx(adaptiveColor("#c5221f", "#f28b82"))} {...rest} />;
  }
  if (lower.startsWith("image/")) {
    return <ImageRoundedIcon aria-hidden="true" sx={mergeSx(adaptiveColor("#188038", "#81c995"))} {...rest} />;
  }
  if (lower.startsWith("audio/")) {
    return <AudioFileRoundedIcon aria-hidden="true" sx={mergeSx(adaptiveColor("#8430ce", "#c58af9"))} {...rest} />;
  }
  if (lower === "application/pdf" || ext.endsWith(".pdf")) {
    return <PictureAsPdfRoundedIcon aria-hidden="true" sx={mergeSx(adaptiveColor("#d93025", "#f28b82"))} {...rest} />;
  }
  if (
    lower.includes("zip") ||
    lower.includes("tar") ||
    lower.includes("gzip") ||
    /\.(zip|rar|7z|tar|gz)$/.test(ext)
  ) {
    return <FolderZipRoundedIcon aria-hidden="true" sx={mergeSx(adaptiveColor("#b06000", "#fdd663"))} {...rest} />;
  }
  if (
    lower.includes("wordprocessingml") ||
    lower.includes("msword") ||
    /\.(doc|docx|odt|rtf)$/.test(ext)
  ) {
    return <DescriptionRoundedIcon aria-hidden="true" sx={mergeSx(adaptiveColor("#1967d2", "#8ab4f8"))} {...rest} />;
  }
  if (
    lower.includes("json") ||
    lower.includes("javascript") ||
    lower.includes("typescript") ||
    lower.includes("xml") ||
    /\.(ts|tsx|js|jsx|json|py|go|rs|html|css|sql|sh)$/.test(ext)
  ) {
    return <CodeRoundedIcon aria-hidden="true" sx={mergeSx(adaptiveColor("#00796b", "#80cbc4"))} {...rest} />;
  }
  if (lower.startsWith("text/") || /\.(txt|md|csv|log)$/.test(ext)) {
    return <DescriptionRoundedIcon aria-hidden="true" sx={mergeSx(adaptiveColor("#1967d2", "#8ab4f8"))} {...rest} />;
  }

  return <InsertDriveFileRoundedIcon aria-hidden="true" sx={mergeSx({ color: "text.secondary" })} {...rest} />;
}
