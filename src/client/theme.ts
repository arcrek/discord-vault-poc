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
        background: {
          default: "#111318",
          paper: "#1b1f27",
        },
        text: {
          primary: "#e2e2e9",
          secondary: "#c4c6d0",
        },
        divider: "rgba(196, 198, 208, 0.14)",
        surfaceContainer: "#1b1f27",
        surfaceContainerHigh: "#252a35",
        primaryContainer: "#284777",
        onPrimaryContainer: "#d8e2ff",
      },
    },
  },
  shape: {
    borderRadius: 16,
  },
  typography: {
    fontFamily: '"Inter", "Roboto", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    h4: {
      fontWeight: 700,
      letterSpacing: "-0.02em",
    },
    h5: {
      fontWeight: 700,
      letterSpacing: "-0.015em",
    },
    h6: {
      fontWeight: 600,
      letterSpacing: "-0.01em",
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
      styleOverrides: {
        body: {
          transition: "background-color 180ms ease, color 180ms ease",
        },
      },
    },
    MuiAppBar: {
      styleOverrides: {
        root: ({ theme }) => {
          const p = (theme.vars ?? theme).palette;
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
        paper: ({ theme }) => {
          const p = (theme.vars ?? theme).palette;
          return {
            backgroundImage: "none",
            backgroundColor: p.background.default,
            borderRight: "none",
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
        root: ({ theme }) => {
          const p = (theme.vars ?? theme).palette;
          return {
            borderRadius: 20,
            border: `1px solid ${p.divider}`,
          };
        },
      },
    },
    MuiDialog: {
      styleOverrides: {
        paper: {
          borderRadius: 28,
          padding: 4,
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
        contained: ({ theme }) => {
          const p = (theme.vars ?? theme).palette;
          return {
            backgroundColor: p.primary.main,
            color: p.primary.contrastText,
          };
        },
      },
    },
    MuiFab: {
      styleOverrides: {
        root: ({ theme }) => {
          const p = (theme.vars ?? theme).palette;
          return {
            borderRadius: 16,
            boxShadow: "0 2px 8px rgba(0, 0, 0, 0.12)",
            backgroundColor: p.primaryContainer,
            color: p.onPrimaryContainer,
            "&:hover": {
              backgroundColor: p.primaryContainer,
              filter: "brightness(0.96)",
              boxShadow: "0 4px 12px rgba(0, 0, 0, 0.16)",
            },
          };
        },
      },
    },
    MuiListItemButton: {
      styleOverrides: {
        root: ({ theme }) => {
          const p = (theme.vars ?? theme).palette;
          return {
            borderRadius: 999,
            paddingBlock: 8,
            paddingInline: 16,
            marginBlock: 2,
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
          borderRadius: 14,
        },
      },
    },
    MuiMenu: {
      styleOverrides: {
        paper: ({ theme }) => {
          const p = (theme.vars ?? theme).palette;
          return {
            borderRadius: 16,
            border: `1px solid ${p.divider}`,
            boxShadow: "0 8px 24px rgba(0, 0, 0, 0.12)",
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
