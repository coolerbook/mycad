// Small line icons (24 px grid, drawn with the current text colour).
const P: Record<string, string> = {
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  cube: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5",
  tree: "M5 4v13a2 2 0 0 0 2 2h3M5 9h5M14 7h6v4h-6zM14 15h6v4h-6z",
  ruler: "M3 16L16 3l5 5L8 21zM7 12l2 2M10 9l2 2M13 6l2 2",
  section: "M4 5h10l6 7-6 7H4zM4 12h16",
  fx: "M10 4a3 3 0 0 0-3 3v10a3 3 0 0 1-3 3M4 11h7M13 11l6 8M19 11l-6 8",
  history: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2",
  plus: "M12 5v14M5 12h14",
  download: "M12 3v12M7 10l5 5 5-5M4 20h16",
  save: "M5 3h11l3 3v15H5zM8 3v6h7V3M8 21v-7h8v7",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5",
  moon: "M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z",
  fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5M9 9h6v6H9z",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  eyeOff: "M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3.2 3.9M6.5 6.6A17 17 0 0 0 2 12s4 7 10 7a9.6 9.6 0 0 0 4.2-1M9.9 9.9a3 3 0 0 0 4.2 4.2",
  undo: "M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3",
  redo: "M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3",
  monitor: "M3 4h18v12H3zM8 20h8M12 16v4",
  close: "M6 6l12 12M18 6L6 18",
  face: "M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4",
  edge: "M5 19L19 5M5 19h.01M19 5h.01",
  point: "M12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM12 3v4M12 17v4M3 12h4M17 12h4",
  layers: "M12 3l9 5-9 5-9-5zM3 13l9 5 9-5",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4",
  upload: "M12 21V9M7 14l5-5 5 5M4 4h16",
  chevron: "M9 6l6 6-6 6",
  region: "M4 4h16v16H4zM9 9h6v6H9z",
  sheet: "M4 5h16v14H4zM4 15h16M13 15v4M7 8h6M7 11h4",
  pin: "M12 21s-6-5.3-6-10.5a6 6 0 0 1 12 0C18 15.7 12 21 12 21zM12 8.2a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6z",
  camera: "M4 8h3l2-3h6l2 3h3v11H4zM12 10a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z",
  home: "M4 11l8-7 8 7M6 10v10h4v-6h4v6h4V10",
  caret: "M6 9l6 6 6-6",
  check: "M5 12l5 5 9-10",
  shade: "M12 3l8 4.5v9L12 21l-8-4.5v-9z",
  explode: "M12 2v3.5M10 4l2-2 2 2M12 22v-3.5M10 20l2 2 2-2M5 9.5l7-3 7 3-7 3zM5 14.5l7 3 7-3",
  palette: "M12 3a9 9 0 1 0 0 18c1.5 0 2-1 2-2s-.5-1.5-.5-2.5S14.5 15 16 15h2a3 3 0 0 0 3-3c0-5-4-9-9-9zM7.5 12h.01M9.5 8h.01M14.5 8h.01",
  ghost: "M4 4h11v11H4zM9 9h11v11H9z",
  reset: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5",
  isolate: "M9 9h6v6H9zM3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3",
};
export function Icon({ n, size = 18, fill }: { n: string; size?: number; fill?: boolean }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill={fill ? "currentColor" : "none"} stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={P[n] || ""} />
    </svg>
  );
}
