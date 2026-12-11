// ffmpeg-static types its CommonJS export as an ES default export.
declare module 'ffmpeg-static' {
  const value: string | null;
  export default value;
}
declare module 'ffprobe-static' {
  const value: { path: string };
  export default value;
}
