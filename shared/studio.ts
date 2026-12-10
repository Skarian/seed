export const workflowIds = [
  'text-to-image',
  'image-to-image',
  'text-to-video',
  'reference-to-video',
] as const;
export type WorkflowId = (typeof workflowIds)[number];
