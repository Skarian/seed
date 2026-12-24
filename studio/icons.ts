const paths: Record<string, string> = {
  pose: 'M12 7a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM3 8l9 3 9-3M12 11v4m-5 7 5-7 5 7',
  body: 'M8 3 4 5l2 5 2-1-1 11q5 2 10 0L16 9l2 1 2-5-4-2q-4 6-8 0Z',
  stage: 'M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5m-9 5v10',
  undo: 'M9 5 4 10l5 5M4 10h10a6 6 0 0 1 0 12h-2',
  redo: 'M15 5l5 5-5 5m5-5H10a6 6 0 0 0 0 12h2',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  reset: 'M3 11a9 9 0 1 1 2 7m-2-7V4m0 7h7',
  mirror: 'M12 3v18M3 18h5V6Zm18 0h-5V6Z',
  grid: 'M3 3h18v18H3ZM3 9h18M3 15h18M9 3v18m6-18v18',
  focus: 'M8 4H4v4m12-4h4v4M4 16v4h4m8 0h4v-4M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z',
  joints:
    'M12 7a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM6 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm12 0a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM7 16l5-9 5 9',
  camera: 'M3 7h4l2-3h6l2 3h4v13H3ZM12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  expand: 'M8 3H3v5m13-5h5v5M3 16v5h5m8 0h5v-5',
  edit: 'm4 16-1 5 5-1L21 7l-4-4Zm10-10 4 4',
  dropdown: 'm6 9 6 6 6-6',
  controls: 'M4 6h6m4 0h6M4 12h10m4 0h2M4 18h2m4 0h10M10 4v4m6 2v4M8 16v4',
  play: 'M7 4v16l13-8Z',
  pause: 'M8 5v14M16 5v14',
  ball: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM3 12h18M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18',
  limp: 'M5 15a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm4-1h5l3-5 4 6M3 19h18',
  slow: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-14v5l3 2',
  repeat: 'M4 11V9a3 3 0 0 1 3-3h12l-3-3m4 10v2a3 3 0 0 1-3 3H5l3 3',
  check: 'm5 12 5 5 9-10',
  close: 'M6 6l12 12M18 6 6 18',
  folder: 'M3 6V4h7l2 3h9v13H3Zm0 4h18',
};
export function icon(name: string) {
  return (
    '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="' +
    paths[name] +
    '"/></svg>'
  );
}
export function button(id: string, symbol: string, label: string, show = false) {
  return (
    '<button type="button" data-action="' +
    id +
    '" title="' +
    label +
    '" aria-label="' +
    label +
    '">' +
    icon(symbol) +
    (show ? '<span>' + label + '</span>' : '') +
    '</button>'
  );
}
