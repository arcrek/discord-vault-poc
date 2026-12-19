import { createTheme } from "@mui/material/styles";

declare module "@mui/material/styles" {
  interface Palette {
    surfaceContainer: string;
    surfaceContainerHigh: string;
    primaryContainer: string;
    onPrimaryContainer: string;
  }
  interface PaletteOptions {
    surfaceContainer?: string;
    surfaceContainerHigh?: string;
    primaryContainer?: string;
    onPrimaryContainer?: string;
  }
}

export const theme = createTheme({
  cssVariables: {
    colorSchemeSelector: "data-mui-color-scheme",
  },
  defaultColorScheme: "light",
  colorSchemes: {
    light: {
      palette: {
        primary: {
          main: "#3b5ba9",
          light: "#6985d8",
          dark: "#233f83",
          contrastText: "#ffffff",
        },
        secondary: {
          main: "#565e71",
          light: "#848ca0",
          dark: "#3b4355",
          contrastText: "#ffffff",
        },
        error: {
          main: "#ba1a1a",
          light: "#de3730",
          dark: "#93000a",
          contrastText: "#ffffff",
        },
        info: {
          main: "#005db6",
          light: "#3b82d6",
          dark: "#004488",
          contrastText: "#ffffff",
        },
        success: {
          main: "#146c2e",
          light: "#2e8b47",
          dark: "#0a4f1f",
          contrastText: "#ffffff",
        },
        background: {
          default: "#f8f9fc",
          paper: "#ffffff",
        },
        text: {
          primary: "#1a1c20",
          secondary: "#44474f",
        },
        divider: "rgba(68, 71, 79, 0.14)",
        surfaceContainer: "#eef2f9",
        surfaceContainerHigh: "#e4ebf7",
        primaryContainer: "#d3e3fd",
        onPrimaryContainer: "#001c3a",
      },
    },
    dark: {
      palette: {
        primary: {
          main: "#adc6ff",
          light: "#d8e2ff",
          dark: "#7597e0",
          contrastText: "#002e69",
        },
        secondary: {
          main: "#bfc6dc",
          light: "#dbe2f9",
          dark: "#8f96ab",
          contrastText: "#293041",
        },
        error: {
          main: "#ffb4ab",
          light: "#ffd9d5",
          dark: "#f28b82",
          contrastText: "#690005",
        },
        info: {
          main: "#9ecaff",
          light: "#d1e4ff",
          dark: "#6ea6eb",
          contrastText: "#003258",
        },
        success: {
          main: "#78dc77",
          light: "#a6f2a2",
          dark: "#52b755",
          contrastText: "#00390a",
        },
        background: {
          default: "#111318",
          paper: "#1b1f27",
        },
        text: {
          primary: "#e2e2e9",
          secondary: "#c4c6d0",
        },
        divider: "rgba(196, 198, 208, 0.16)",
        surfaceContainer: "#1f242e",
        surfaceContainerHigh: "#282e3b",
        primaryContainer: "#284777",
        onPrimaryContainer: "#d8e2ff",
      },
    },
  },
  shape: {
    borderRadius: 4,
  },
  typography: {
    fontFamily: '"Inter", "Roboto", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    h4: {
      fontWeight: 700,
      letterSpacing: "-0.02em",
      textWrap: "balance",
    },
    h5: {
      fontWeight: 700,
      letterSpacing: "-0.015em",
      textWrap: "balance",
    },
    h6: {
      fontWeight: 600,
      letterSpacing: "-0.01em",
      textWrap: "balance",
    },
    subtitle1: {
      fontWeight: 600,
    },
    button: {
      textTransform: "none",
      fontWeight: 600,
    },
  },
  components: {
    MuiCssBaseline: {
      styleOverrides: (themeParam) => {
        const p = (themeParam.vars ?? themeParam).palette;
        return {
          "@media (pointer: fine)": {
            html: {
              overscrollBehavior: "none",
            },
          },
          body: {
            transition: "background-color 180ms ease, color 180ms ease",
            WebkitTapHighlightColor: "transparent",
          },
          "button, a, [role='button'], input, select, textarea": {
            touchAction: "manipulation",
          },
          ":focus-visible": {
            outline: `2px solid ${p.primary.main}`,
            outlineOffset: "2px",
          },
          "input:focus-visible, textarea:focus-visible": {
            outline: "none",
          },
          "@media (prefers-reduced-motion: reduce)": {
            "*, *::before, *::after": {
              animationDuration: "0.01ms !important",
              animationIterationCount: "1 !important",
              transitionDuration: "0.01ms !important",
              scrollBehavior: "auto !important",
            },
          },
        };
      },
    },
    MuiAppBar: {
      styleOverrides: {
        root: ({ theme: t }) => {
          const p = (t.vars ?? t).palette;
          return {
            backgroundImage: "none",
            backgroundColor: p.background.default,
            color: p.text.primary,
            boxShadow: "none",
          };
        },
      },
    },
    MuiDrawer: {
      styleOverrides: {
        paper: ({ theme: t }) => {
          const p = (t.vars ?? t).palette;
          return {
            backgroundImage: "none",
            backgroundColor: p.background.default,
            borderRight: "none",
            overscrollBehavior: "contain",
          };
        },
      },
    },
    MuiPaper: {
      defaultProps: {
        elevation: 0,
      },
      styleOverrides: {
        root: {
          backgroundImage: "none",
        },
      },
    },
    MuiCard: {
      defaultProps: {
        elevation: 0,
      },
      styleOverrides: {
        root: ({ theme: t }) => {
          const p = (t.vars ?? t).palette;
          return {
            borderRadius: 8,
            border: `1px solid ${p.divider}`,
          };
        },
      },
    },
    MuiDialog: {
      styleOverrides: {
        paper: {
          borderRadius: 12,
          padding: 4,
          overscrollBehavior: "contain",
        },
      },
    },
    MuiButton: {
      styleOverrides: {
        root: {
          borderRadius: 999,
          paddingInline: 18,
          boxShadow: "none",
          "&:hover": {
            boxShadow: "none",
          },
        },
      },
    },
    MuiIconButton: {
      styleOverrides: {
        root: {
          transition: "background-color 150ms ease, color 150ms ease",
        },
      },
    },
    MuiFab: {
      styleOverrides: {
        root: ({ theme: t }) => {
          const p = (t.vars ?? t).palette;
          return {
            borderRadius: 16,
            boxShadow: "0 2px 8px rgba(0, 0, 0, 0.14)",
            backgroundColor: p.primaryContainer,
            color: p.onPrimaryContainer,
            transition: "background-color 160ms ease, box-shadow 160ms ease, transform 140ms ease",
            "&:hover": {
              backgroundColor: p.primaryContainer,
              filter: "brightness(0.96)",
              boxShadow: "0 4px 12px rgba(0, 0, 0, 0.2)",
            },
            "&:active": {
              transform: "scale(0.98)",
            },
          };
        },
      },
    },
    MuiListItemButton: {
      styleOverrides: {
        root: ({ theme: t }) => {
          const p = (t.vars ?? t).palette;
          return {
            borderRadius: 999,
            paddingBlock: 8,
            paddingInline: 16,
            marginBlock: 2,
            transition: "background-color 150ms ease, color 150ms ease",
            "&.Mui-selected": {
              backgroundColor: p.primaryContainer,
              color: p.onPrimaryContainer,
              "& .MuiListItemIcon-root": {
                color: p.onPrimaryContainer,
              },
              "&:hover": {
                backgroundColor: p.primaryContainer,
              },
            },
          };
        },
      },
    },
    MuiChip: {
      styleOverrides: {
        root: {
          borderRadius: 10,
          fontWeight: 500,
        },
      },
    },
    MuiOutlinedInput: {
      styleOverrides: {
        root: {
          borderRadius: 10,
        },
      },
    },
    MuiMenu: {
      styleOverrides: {
        paper: ({ theme: t }) => {
          const p = (t.vars ?? t).palette;
          return {
            borderRadius: 10,
            border: `1px solid ${p.divider}`,
            boxShadow: "0 8px 24px rgba(0, 0, 0, 0.16)",
            overscrollBehavior: "contain",
          };
        },
      },
    },
    MuiTooltip: {
      styleOverrides: {
        tooltip: {
          borderRadius: 10,
          fontSize: "0.78rem",
        },
      },
    },
  },
});
