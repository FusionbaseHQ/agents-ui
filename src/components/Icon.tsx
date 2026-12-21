import React from "react";

export type IconName =
  | "plus"
  | "trash"
  | "close"
  | "refresh"
  | "folder"
  | "file"
  | "files"
  | "code"
  | "settings"
  | "bolt"
  | "brain"
  | "wand"
  | "link"
  | "layers"
  | "panel"
  | "play"
  | "record"
  | "stop"
  | "search"
  | "ssh"
  | "grip"
  | "chevron-left"
  | "chevron-right"
  | "chevron-down"
  | "chevron-up"
  | "temporary"
  | "laptop"
  | "server"
  | "home"
  | "download"
  | "upload"
  | "history"
  | "activity"
  | "inbox"
  | "alert-circle"
  | "check"
  | "globe"
  | "terminal"
  | "git-branch"
  | "more"
  | "sidebar"
  | "pin"
  | "monitor"
  | "maximize"
  | "minimize"
  | "restore"
  | "eye"
  | "keyboard";

type IconProps = {
  name: IconName;
  size?: number;
  className?: string;
};

export const Icon = React.memo(function Icon({ name, size = 16, className }: IconProps) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className,
    "aria-hidden": true,
    focusable: false as const,
  };

  switch (name) {
    case "link":
      return <svg {...common}><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></svg>;
    case "chevron-up":
      return <svg {...common}><path d="m6 15 6-6 6 6" /></svg>;
    case "temporary":
      return (
        <svg {...common}>
          <path d="M12 3a9 9 0 1 1-9 9M12 7v5l3 2M4.2 7.5l.15-.25M7.5 4.2l.25-.15" />
        </svg>
      );
    case "server":
      return (
        <svg {...common}>
          <rect x="3" y="3" width="18" height="7" rx="1.5" />
          <rect x="3" y="14" width="18" height="7" rx="1.5" />
          <path d="M7 6.5h.2M7 17.5h.2" />
        </svg>
      );
    case "laptop":
      return (
        <svg {...common}>
          <path d="M3.5 17V5h17v12M1 19h22M8 9l2 2-2 2M13 13h3" />
        </svg>
      );
    case "home":
      return (
        <svg {...common}>
          <path d="m3 10 9-7 9 7v10H3z" />
          <path d="M9 20v-7h6v7" />
        </svg>
      );
    case "globe":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18" />
          <path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18" />
        </svg>
      );
    case "plus":
      return (
        <svg {...common}>
          <path d="M12 5v14" />
          <path d="M5 12h14" />
        </svg>
      );
    case "trash":
      return (
        <svg {...common}>
          <path d="M4 7h16" />
          <path d="M10 11v7" />
          <path d="M14 11v7" />
          <path d="M6 7l1 14h10l1-14" />
          <path d="M9 7V4h6v3" />
        </svg>
      );
    case "close":
      return (
        <svg {...common}>
          <path d="M18 6L6 18" />
          <path d="M6 6l12 12" />
        </svg>
      );
    case "refresh":
      return (
        <svg {...common}>
          <path d="M21 12a9 9 0 1 1-3-6.7" />
          <path d="M21 3v6h-6" />
        </svg>
      );
    case "folder":
      return (
        <svg {...common}>
          <path d="M3 7a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
        </svg>
      );
    case "file":
      return (
        <svg {...common}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
        </svg>
      );
    case "files":
      return (
        <svg {...common}>
          <path d="M8 6h13" />
          <path d="M8 12h13" />
          <path d="M8 18h13" />
          <path d="M3 6h1" />
          <path d="M3 12h1" />
          <path d="M3 18h1" />
        </svg>
      );
    case "code":
      return (
        <svg {...common}>
          <path d="M8 7l-5 5 5 5" />
          <path d="M16 7l5 5-5 5" />
          <path d="M14 4l-4 16" />
        </svg>
      );
    case "settings":
      return (
        <svg {...common}>
          <path d="M4 6h10" />
          <path d="M18 6h2" />
          <circle cx="16" cy="6" r="2" />

          <path d="M4 12h2" />
          <path d="M10 12h10" />
          <circle cx="8" cy="12" r="2" />

          <path d="M4 18h8" />
          <path d="M16 18h4" />
          <circle cx="14" cy="18" r="2" />
        </svg>
      );
    case "bolt":
      return (
        <svg {...common}>
          <path d="M13 2L3 14h8l-1 8 10-12h-8l1-8z" />
        </svg>
      );
    case "brain":
      return (
        <svg {...common}>
          <path d="M12 2a6 6 0 0 0-5.2 3A5 5 0 0 0 4 14.8V16a2 2 0 0 0 2 2h2v4h8v-4h2a2 2 0 0 0 2-2v-1.2A5 5 0 0 0 17.2 5 6 6 0 0 0 12 2z" />
          <path d="M12 2v8" />
          <path d="M8 10h8" />
        </svg>
      );
    case "wand":
      return (
        <svg {...common}>
          <path d="M12 4v16" />
          <path d="M4 12h16" />
          <path d="M6 6l12 12" />
          <path d="M18 6L6 18" />
        </svg>
      );
    case "layers":
      return (
        <svg {...common}>
          <path d="M12 4l8 4-8 4-8-4 8-4z" />
          <path d="M4 12l8 4 8-4" />
          <path d="M4 16l8 4 8-4" />
        </svg>
      );
    case "panel":
      return (
        <svg {...common}>
          <rect x="4" y="5" width="16" height="14" rx="2" />
          <path d="M9 5v14" />
        </svg>
      );
    case "play":
      return (
        <svg {...common}>
          <path d="M10 8l6 4-6 4V8z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "record":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="6" fill="currentColor" stroke="none" />
        </svg>
      );
    case "stop":
      return (
        <svg {...common}>
          <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />
        </svg>
      );
    case "search":
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="6" />
          <path d="M20 20l-3.5-3.5" />
        </svg>
      );
    case "ssh":
      // Globe/network glyph for remote (SSH) sessions — a solid, instantly
      // recognizable "remote" shape that reads clearly at 12px and is obviously
      // distinct from the local terminal ">_" prompt.
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8" />
          <path d="M4 12h16" />
          <path d="M12 4a12 12 0 0 1 0 16 12 12 0 0 1 0-16" />
        </svg>
      );
    case "grip":
      return (
        <svg {...common}>
          <circle cx="9" cy="7" r="1.25" fill="currentColor" stroke="none" />
          <circle cx="15" cy="7" r="1.25" fill="currentColor" stroke="none" />
          <circle cx="9" cy="12" r="1.25" fill="currentColor" stroke="none" />
          <circle cx="15" cy="12" r="1.25" fill="currentColor" stroke="none" />
          <circle cx="9" cy="17" r="1.25" fill="currentColor" stroke="none" />
          <circle cx="15" cy="17" r="1.25" fill="currentColor" stroke="none" />
        </svg>
      );
    case "chevron-left":
      return (
        <svg {...common}>
          <path d="M15 18l-6-6 6-6" />
        </svg>
      );
    case "chevron-right":
      return (
        <svg {...common}>
          <path d="M9 18l6-6-6-6" />
        </svg>
      );
    case "download":
      return (
        <svg {...common}>
          <path d="M12 5v10" />
          <path d="M8 13l4 4 4-4" />
          <path d="M5 19h14" />
        </svg>
      );
    case "upload":
      return (
        <svg {...common}>
          <path d="M12 19V9" />
          <path d="M8 11l4-4 4 4" />
          <path d="M5 19h14" />
        </svg>
      );
    case "chevron-down":
      return (
        <svg {...common}>
          <path d="M6 9l6 6 6-6" />
        </svg>
      );
    case "history":
      return (
        <svg {...common}>
          <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M12 7v5l4 2" />
        </svg>
      );
    case "alert-circle":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7.5v5M12 16.5h.01" />
        </svg>
      );
    case "check":
      return <svg {...common}><path d="m4.5 12.5 5 5 10-11" /></svg>;
    case "inbox":
      return (
        <svg {...common}>
          <path d="M7 4h10M5 8h14" className="inboxStack" />
          <path d="M2.5 12h6l1.5 3h4l1.5-3h6v6a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2z" />
        </svg>
      );
    case "activity":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none" />
          <path d="M12 4.5a7.5 7.5 0 0 1 7.5 7.5" />
          <path d="M12 19.5A7.5 7.5 0 0 1 4.5 12" />
          <path d="M5.4 6.2 7.6 8.4" />
          <path d="M16.4 15.6l2.2 2.2" />
        </svg>
      );
    case "pin":
      return (
        <svg {...common}>
          <path d="M9 4h6" />
          <path d="M10 4v5l-3 3v1h10v-1l-3-3V4" />
          <path d="M12 13v7" />
        </svg>
      );
    case "terminal":
      return (
        <svg {...common}>
          <path d="M5 8l4 4-4 4" />
          <path d="M13 16h6" />
        </svg>
      );
    case "git-branch":
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="2.4" />
          <circle cx="6" cy="18" r="2.4" />
          <circle cx="18" cy="8" r="2.4" />
          <path d="M6 8.4v7.2" />
          <path d="M18 10.4a6 6 0 0 1-6 6H6" />
        </svg>
      );
    case "more":
      return (
        <svg {...common}>
          <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      );
    case "sidebar":
      return (
        <svg {...common}>
          <rect x="3.5" y="5" width="17" height="14" rx="2.2" />
          <path d="M10 5v14" />
          <path d="M6 9h1.5" />
          <path d="M6 12h1.5" />
        </svg>
      );
    case "minimize":
      return <svg {...common}><path d="M5 17h14" /></svg>;
    case "maximize":
      return <svg {...common}><path d="M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6" /></svg>;
    case "restore":
      return (
        <svg {...common}>
          <path d="M8 8V4h12v12h-4" />
          <rect x="4" y="8" width="12" height="12" rx="1" />
        </svg>
      );
    case "monitor":
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="12.5" rx="2" />
          <path d="M8.5 20h7" />
          <path d="M12 16.5V20" />
        </svg>
      );
    case "eye":
      return (
        <svg {...common}>
          <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
          <circle cx="12" cy="12" r="2.6" />
        </svg>
      );
    case "keyboard":
      return (
        <svg {...common}>
          <rect x="2.5" y="6" width="19" height="12" rx="2" />
          <path d="M6 10h.5M9.5 10h.5M13 10h.5M16.5 10h1.5M6 14h2M10 14h4M16 14h2" />
        </svg>
      );
    default:
      return null;
  }
});
