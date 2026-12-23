import React from 'react';

// The app's line icons: a 20px grid with a 1.5px stroke, and three 16px marks for controls.

const svg = (paths: React.ReactNode, extra: React.SVGProps<SVGSVGElement> = {}) => (
  <svg
    viewBox="0 0 20 20"
    className="size-[18px] shrink-0"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    {...extra}
  >
    {paths}
  </svg>
);
const star = 'm10 2.8 2.2 4.6 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5L2.8 8.1l5-.7z';
export const icons = {
  layers: svg(<path d="m2 7 8-4 8 4-8 4zM2 11l8 4 8-4m-16 4 8 4 8-4" />, {
    className: 'size-3 shrink-0',
  }),
  chat: svg(
    <path d="M4 4.5h12a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1H9l-3.5 3v-3H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1Z" />,
  ),
  generate: svg(
    <path d="M10 2.5v3m0 9v3M2.5 10h3m9 0h3M4.7 4.7l2.1 2.1m6.4 6.4 2.1 2.1m0-10.6-2.1 2.1m-6.4 6.4-2.1 2.1" />,
  ),
  library: svg(
    <path d="M3 3.5h5.5V9H3zM11.5 3.5H17V9h-5.5zM3 11h5.5v5.5H3zM11.5 11H17v5.5h-5.5z" />,
  ),
  gpu: svg(
    <path d="M5 5h10v10H5zM8 8h4v4H8zM8 2.5V5m4-2.5V5M8 15v2.5m4-2.5v2.5M2.5 8H5m-2.5 4H5m10-4h2.5M15 12h2.5" />,
  ),
  activity: svg(<path d="M2.5 10h3l2-5 4 10 2-5h4" />),
  admin: svg(<path d="M4 5.5h7m3 0h2M4 14.5h2m3 0h7M11 3.5v4m-2 5v4" />),
  more: svg(<path d="M4 10h.01M10 10h.01M16 10h.01" strokeWidth="3" />),
  menu: svg(<path d="M3.5 6h13M3.5 10h13M3.5 14h13" />),
  close: svg(<path d="m5.5 5.5 9 9m0-9-9 9" />),
  plus: svg(<path d="M10 4.5v11M4.5 10h11" />),
  send: svg(<path d="M10 16V4m-5.5 5.5L10 4l5.5 5.5" strokeWidth="1.8" />),
  steer: svg(<path d="M3.5 16v-4a5 5 0 0 1 5-5H17m-5-5 5 5-5 5" strokeWidth="1.8" />),
  check: svg(<path d="m3.5 10 4.5 4.5L16.5 6" strokeWidth="1.8" />),
  stop: svg(<rect x="6" y="6" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" />),
  star: svg(<path d={star} />),
  starred: svg(<path d={star} />, { fill: 'currentColor' }),
  folder: svg(
    <path d="M2.5 5.5v-1a1 1 0 0 1 1-1h4l1.5 2h7.5a1 1 0 0 1 1 1V15a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1z" />,
  ),
  collect: svg(
    <path d="M2.5 5.5v-1a1 1 0 0 1 1-1h4l1.5 2h7.5a1 1 0 0 1 1 1V15a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1zM10 8.5v5m-2.5-2.5h5" />,
  ),
  trash: svg(
    <path d="M3.5 5.5h13m-9-2h5m-7 2 .7 10.5a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9l.7-10.5M8.5 8.5v5.5m3-5.5v5.5" />,
  ),
  clock: svg(<path d="M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13ZM8 4v4h4" />, {
    viewBox: '0 0 16 16',
    className: 'size-4',
  }),
  info: svg(<path d="M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15ZM10 9v5m0-7.5v.01" />),
  note: svg(
    <path d="m12.5 4 3.5 3.5M3.5 16.5l1-4L13.8 3.2a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2L7.5 15.5z" />,
  ),
  download: svg(<path d="M10 3v10m-4-4 4 4 4-4M3.5 14.5v2h13v-2" />),
  previous: svg(<path d="m12.5 4.5-5.5 5.5 5.5 5.5" />),
  next: svg(<path d="m7.5 4.5 5.5 5.5-5.5 5.5" />),
  play: svg(<path d="M6.5 4.5v11l9-5.5z" />, { fill: 'currentColor' }),
  audio: svg(
    <path d="M7.5 15V4.5l9-2V13M7.5 15a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm9-2a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z" />,
  ),
  reset: svg(<path d="M3.5 8.5a6.5 6.5 0 1 1 1 5M3.5 3.5v5h5" />, {
    className: 'size-4',
    strokeLinejoin: undefined,
  }),
  edit: svg(<path d="m12.5 4.5 3 3-8 8h-3v-3l8-8Z" />, {
    className: 'size-4',
    strokeLinecap: undefined,
  }),
  resize: svg(<path d="m8 19 11-11m-5 11 5-5" />, {
    viewBox: '0 0 24 24',
    className: 'size-4',
    strokeWidth: '1.8',
    strokeLinejoin: undefined,
  }),
  seed: svg(
    <>
      <rect x="8.5" y="6.5" width="15" height="19" rx="2.5" transform="rotate(14 16 16)" />
      <rect x="8.5" y="6.5" width="15" height="19" rx="2.5" transform="rotate(-14 16 16)" />
    </>,
    {
      viewBox: '4 4 24 24',
      className: 'size-5',
      strokeWidth: '1.6',
      strokeLinecap: undefined,
      strokeLinejoin: undefined,
    },
  ),
};

const mark = 'size-4 shrink-0';
export const CheckIcon = () => (
  <svg viewBox="0 0 16 16" className={mark} fill="none" stroke="currentColor" aria-hidden="true">
    <path d="m3.5 8.5 3 3 6-7" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
export const CloseIcon = () => (
  <svg viewBox="0 0 16 16" className={mark} fill="none" stroke="currentColor" aria-hidden="true">
    <path d="m4 4 8 8m0-8-8 8" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);
export const ChevronIcon = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 16 16"
    className={className ? `${mark} ${className}` : mark}
    fill="none"
    aria-hidden="true"
  >
    <path d="m4.5 6.5 3.5 3.5 3.5-3.5" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

export const Spinner = ({ label }: { label?: string }) => (
  <svg
    viewBox="0 0 16 16"
    className="size-4 animate-spin"
    role={label ? 'status' : undefined}
    aria-label={label}
    aria-hidden={label ? undefined : true}
  >
    <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeOpacity="0.2" />
    <path d="M14.5 8A6.5 6.5 0 0 0 8 1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);
