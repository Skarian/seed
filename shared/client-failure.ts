// Only Seed-authored guidance may cross a response or persistence boundary.
export class SeedError extends Error {}
export const failureClasses = [
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'Unknown',
] as const;
export const failureRoutes = ['generate', 'chat', 'library', 'admin', 'unknown'] as const;
/** A first-party script name. The `ClientFailure` contract checks reports with it. */
export const assetName = /^[A-Za-z0-9_-]{1,100}\.js$/;
export const failureAsset = (v: unknown): v is string => typeof v === 'string' && assetName.test(v);
