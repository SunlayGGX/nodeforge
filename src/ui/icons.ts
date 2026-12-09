// Small original SVG glyphs (24x24) for nodes, shelf tools and panes. Unknown names fall back to a letter badge.
const S = (body: string, color = '#9cc3ff') =>
  `<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">${body}</svg>`;

const GEO = '#8fc4ff', MOD = '#ffd27a', ATTR = '#9df0a6', SIM = '#ff9d6b', UTIL = '#c9c9c9', OBJ = '#ffe08a', LIGHT = '#fff1a8', VOL = '#c7a6ff', REND = '#ff8fd0';

const ICONS: Record<string, string> = {
  box: S('<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4M12 12v8"/>', GEO),
  sphere: S('<circle cx="12" cy="12" r="8"/><ellipse cx="12" cy="12" rx="8" ry="3"/><path d="M12 4v16"/>', GEO),
  tube: S('<ellipse cx="12" cy="6" rx="6" ry="2.5"/><path d="M6 6v12M18 6v12"/><path d="M6 18a6 2.5 0 0 0 12 0"/>', GEO),
  torus: S('<ellipse cx="12" cy="12" rx="9" ry="5"/><ellipse cx="12" cy="11.5" rx="3.5" ry="1.6"/>', GEO),
  grid: S('<path d="M3 8l9-4 9 4-9 4zM6 6.7l9 4M9 5.3l9 4M15 5.3l-9 4M18 6.7l-9 4"/>', GEO),
  line: S('<path d="M5 19L19 5"/><circle cx="5" cy="19" r="1.5"/><circle cx="19" cy="5" r="1.5"/>', GEO),
  circle: S('<circle cx="12" cy="12" r="8"/>', GEO),
  curve: S('<path d="M4 18C8 4 14 22 20 6"/>', GEO),
  file: S('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>', UTIL),
  platonic: S('<path d="M12 3l8 6-3 10H7L4 9z"/><path d="M12 3v8l8-2M12 11l-8-2M12 11l-5 8M12 11l5 8"/>', GEO),
  teapot: S('<path d="M6 10h10v5a4 4 0 0 1-4 4h-2a4 4 0 0 1-4-4z"/><path d="M16 11h2a2 2 0 0 1 0 4h-2M6 12L3 9M9 10V8h4v2"/>', GEO),
  font: S('<path d="M5 19L11 5h2l6 14M8 13h8"/>', GEO),
  lsystem: S('<path d="M12 21V11M12 11l-5-5M12 11l5-5M12 15l-3-2M12 15l3-2"/>', ATTR),
  metaball: S('<circle cx="9" cy="12" r="5"/><circle cx="16" cy="11" r="4"/>', GEO),
  xform: S('<path d="M12 3v18M3 12h18M12 3l-2 2M12 3l2 2M21 12l-2-2M21 12l-2 2"/>', MOD),
  merge: S('<path d="M5 4v5l7 6v5M19 4v5l-7 6"/>', UTIL),
  switch: S('<path d="M4 8h5l6 8h5M4 16h5"/><circle cx="9" cy="8" r="1.4"/>', UTIL),
  null: S('<circle cx="12" cy="12" r="7"/><path d="M7 17L17 7"/>', UTIL),
  copy: S('<rect x="4" y="4" width="10" height="10"/><rect x="10" y="10" width="10" height="10"/>', MOD),
  scatter: S('<circle cx="6" cy="7" r="1.2"/><circle cx="13" cy="5" r="1.2"/><circle cx="18" cy="10" r="1.2"/><circle cx="9" cy="13" r="1.2"/><circle cx="15" cy="16" r="1.2"/><circle cx="6" cy="18" r="1.2"/>', MOD),
  mountain: S('<path d="M3 19l6-10 4 6 3-4 5 8z"/>', MOD),
  polyextrude: S('<path d="M6 14l6-3 6 3-6 3z"/><path d="M6 14V8l6-3 6 3v6M12 11V5"/>', MOD),
  subdivide: S('<rect x="5" y="5" width="14" height="14" rx="4"/><path d="M12 5v14M5 12h14"/>', MOD),
  normal: S('<path d="M4 18h16M12 18V5M12 5l-3 3M12 5l3 3"/>', ATTR),
  color: S('<circle cx="8" cy="10" r="4" stroke="#ff7b7b"/><circle cx="16" cy="10" r="4" stroke="#7bff9a"/><circle cx="12" cy="16" r="4" stroke="#7bb4ff"/>'),
  wrangle: S('<path d="M8 6l-4 6 4 6M16 6l4 6-4 6M13 5l-2 14"/>', ATTR),
  attrib: S('<path d="M5 6h14M5 12h14M5 18h9"/>', ATTR),
  group: S('<rect x="4" y="4" width="16" height="16" stroke-dasharray="3 2"/><circle cx="10" cy="11" r="2"/><circle cx="15" cy="14" r="2"/>', ATTR),
  blast: S('<path d="M12 3l2 5 5-2-2 5 5 2-5 2 2 5-5-2-2 5-2-5-5 2 2-5-5-2 5-2-2-5 5 2z"/>', '#ff8a8a'),
  delete: S('<path d="M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13"/>', '#ff8a8a'),
  pop: S('<circle cx="7" cy="16" r="1.4"/><circle cx="12" cy="9" r="1.4"/><circle cx="17" cy="5" r="1.4"/><path d="M4 20c4-2 8-8 14-15" stroke-dasharray="2 2"/>', SIM),
  subnet: S('<rect x="3" y="5" width="18" height="14" rx="2"/><rect x="7" y="9" width="4" height="3"/><rect x="13" y="12" width="4" height="3"/><path d="M9 12v2h4"/>', UTIL),
  subinput: S('<path d="M12 3v10M8 9l4 4 4-4M5 17h14"/>', UTIL),
  output: S('<path d="M12 5v10M8 11l4 4 4-4M5 19h14"/>', '#9cf'),
  solver: S('<path d="M19 12a7 7 0 1 1-2-5"/><path d="M19 4v4h-4"/>', SIM),
  foreach: S('<path d="M4 12a8 8 0 0 1 14-5M20 12a8 8 0 0 1-14 5"/><path d="M18 3v4h-4M6 21v-4h4"/>', UTIL),
  timeshift: S('<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>', UTIL),
  trail: S('<path d="M4 18c3 0 4-2 6-5s4-6 10-7" stroke-dasharray="2 2"/><circle cx="20" cy="6" r="1.8"/>', SIM),
  objmerge: S('<path d="M3 6h7v7H3zM14 11h7v7h-7M10 9h4v5"/>', UTIL),
  split: S('<path d="M12 4v6l-6 6v4M12 10l6 6v4"/>', UTIL),
  cache: S('<ellipse cx="12" cy="6" rx="7" ry="2.5"/><path d="M5 6v12c0 1.4 3 2.5 7 2.5s7-1.1 7-2.5V6M5 12c0 1.4 3 2.5 7 2.5s7-1.1 7-2.5"/>', UTIL),
  geo: S('<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4M12 12v8"/>', OBJ),
  cam: S('<rect x="3" y="7" width="12" height="10" rx="1"/><path d="M15 10l6-3v10l-6-3z"/>', OBJ),
  light: S('<circle cx="12" cy="10" r="5"/><path d="M10 17h4M10 20h4"/>', LIGHT),
  spotlight: S('<path d="M8 4h8l-2 5h-4z"/><path d="M10 9L5 20M14 9l5 11" stroke-dasharray="2 2"/>', LIGHT),
  arealight: S('<rect x="5" y="4" width="14" height="6"/><path d="M7 10l-2 9M12 10v9M17 10l2 9" stroke-dasharray="2 2"/>', LIGHT),
  distantlight: S('<path d="M6 4l12 16M10 3l10 13M3 8l11 14"/>', LIGHT),
  sunlight: S('<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>', LIGHT),
  envlight: S('<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c3 3 3 13 0 16M12 4c-3 3-3 13 0 16"/>', LIGHT),
  volume: S('<path d="M4 8l8-4 8 4v8l-8 4-8-4z" stroke-dasharray="2 2"/><circle cx="12" cy="12" r="3"/>', VOL),
  pyro: S('<path d="M12 21c-4 0-6-3-5-6s3-3 3-7c3 2 7 5 7 9s-2 4-5 4z"/>', SIM),
  vellum: S('<path d="M3 7c3-2 6 2 9 0s6-2 9 0v10c-3-2-6 2-9 0s-6 2-9 0z"/>', SIM),
  rbd: S('<path d="M4 9l5-4 6 2-1 6-6 2z"/><path d="M14 15l4-2 3 4-3 4-4-2z"/>', SIM),
  flip: S('<path d="M3 15c3-3 6 3 9 0s6-3 9 0v5H3z"/><circle cx="8" cy="8" r="1.4"/><circle cx="14" cy="6" r="1.4"/>', SIM),
  mat: S('<circle cx="12" cy="12" r="8"/><path d="M7 9a6 6 0 0 1 4-3" stroke="#fff"/>', REND),
  rop: S('<rect x="4" y="5" width="16" height="12" rx="1"/><path d="M10 9l5 3-5 3z"/>', REND),
  vop: S('<rect x="3" y="6" width="7" height="6"/><rect x="14" y="12" width="7" height="6"/><path d="M10 9h2v6h2"/>', ATTR),
  cop: S('<rect x="4" y="4" width="16" height="16"/><path d="M4 15l5-5 4 4 3-3 4 4"/>', REND),
  chop: S('<path d="M3 12c2-6 4-6 6 0s4 6 6 0 4-6 6 0"/>', ATTR),
  top: S('<circle cx="6" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="18" cy="12" r="2"/><path d="M3 18h18"/>', '#7fd1c7'),
  lop: S('<path d="M4 7l8-3 8 3-8 3z"/><path d="M4 12l8 3 8-3M4 17l8 3 8-3"/>', '#9fd6ff'),
  // network editor node badges (filled)
  'badge-error': '<svg viewBox="0 0 16 16" width="100%" height="100%"><circle cx="8" cy="8" r="7" fill="#d93b3b" stroke="#000" stroke-width=".8"/><path d="M8 3.8v5.2" stroke="#fff" stroke-width="2" stroke-linecap="round"/><circle cx="8" cy="11.8" r="1.1" fill="#fff"/></svg>',
  'badge-warn': '<svg viewBox="0 0 16 16" width="100%" height="100%"><path d="M8 1.5L15 14H1z" fill="#e8c23a" stroke="#000" stroke-width=".8" stroke-linejoin="round"/><path d="M8 5.6v4.2" stroke="#000" stroke-width="1.8" stroke-linecap="round"/><circle cx="8" cy="12" r="1" fill="#000"/></svg>',
  'badge-time': '<svg viewBox="0 0 16 16" width="100%" height="100%"><circle cx="8" cy="8" r="6.8" fill="#2f6fae" stroke="#000" stroke-width=".8"/><path d="M8 4v4.3l2.8 1.8" stroke="#fff" stroke-width="1.5" fill="none" stroke-linecap="round"/></svg>',
};

/** SVG markup for an icon name; unknown names get a lettered badge. */
export function iconSvg(name: string | undefined, fallbackText = '?'): string {
  if (name && ICONS[name]) return ICONS[name];
  const ch = (fallbackText || '?').trim().charAt(0).toUpperCase();
  return `<svg viewBox="0 0 24 24" width="100%" height="100%"><rect x="3" y="3" width="18" height="18" rx="4" fill="#555" stroke="#888"/><text x="12" y="16.5" text-anchor="middle" font-size="12" font-family="sans-serif" fill="#eee">${ch}</text></svg>`;
}

/** Lets node packs add icons. */
export function registerIcon(name: string, svgBody: string, color = '#ccc'): void {
  ICONS[name] = S(svgBody, color);
}
