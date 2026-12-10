import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import type { InputReference } from '../shared/contracts/generation.js';
import type { JobRecord } from '../shared/contracts/jobs.js';
import type { AssetDetails } from '../shared/contracts/library.js';
import { inputLabels } from '../shared/reference-labels.js';
import { ApiError, api } from './api.js';
import { content, thumbnail } from './media-files.js';
import { marks } from './organize.js';
import { MediaPreview } from './preview.js';

// A saved request's inputs: a thumbnail, name, role and note each, opening the preview.

const range = (input: InputReference) =>
  input.range &&
  `${input.range.start_seconds}–${Number((input.range.start_seconds + input.range.duration_seconds).toFixed(2))}`;
const roleLabel = (role: InputReference['role']) =>
  role === 'first_frame' ? 'First frame' : role === 'last_frame' ? 'Last frame' : 'Input';

function Square({ input, gone }: { input: InputReference; gone: boolean }) {
  if (gone || input.kind === 'audio')
    return <span className="text-subtle">{gone ? '–' : marks.audio}</span>;
  return input.kind === 'image' ? (
    <img
      src={thumbnail(input.asset_id)}
      alt=""
      loading="lazy"
      decoding="async"
      className="size-full object-cover"
    />
  ) : (
    <video
      src={`${content(input.asset_id)}#t=0.1`}
      muted
      playsInline
      preload="metadata"
      className="size-full object-cover"
    />
  );
}

export function SummaryInputs({ job }: { job: JobRecord }) {
  const references = job.request.references ?? [];
  const assets = useQueries({
    queries: references.map((input) => ({
      queryKey: ['asset', input.asset_id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api<AssetDetails>(`/assets/${encodeURIComponent(input.asset_id)}`, ['kind', 'name'], {
          signal,
        }),
    })),
  });
  const [open, setOpen] = useState<number>();
  const labels = inputLabels(references);
  const gone = (index: number) => {
    const error = assets[index]?.error;
    return error instanceof ApiError && error.status === 404;
  };
  const shown = open === undefined ? undefined : references[open];
  const details = open === undefined ? undefined : assets[open]?.data;
  return (
    <>
      <ul className="grid gap-2 text-sm">
        {references.map((input, index) => {
          const saved = job.input_snapshot?.find((item) => item.id === input.asset_id);
          const missing = gone(index);
          const name = missing
            ? 'No longer available'
            : (saved?.name ?? assets[index]?.data?.name ?? input.kind);
          return (
            <li key={input.id} className="flex items-start gap-3">
              <button
                type="button"
                aria-label={`Open ${name}`}
                disabled={missing}
                onClick={() => setOpen(index)}
                className="relative grid size-12 shrink-0 place-items-center overflow-hidden rounded-md bg-sunken disabled:cursor-default"
              >
                <Square input={input} gone={missing} />
              </button>
              <span className="min-w-0">
                <span className="block truncate font-medium">{name}</span>
                <span className="text-muted">
                  {input.role.replaceAll('_', ' ')}
                  {input.framing && ` · ${input.framing}`}
                  {input.range && ` · ${range(input)} s`}
                  {input.include_audio && ' · Audio on'}
                </span>
                {saved?.note && <span className="block text-muted">{saved.note}</span>}
              </span>
            </li>
          );
        })}
      </ul>
      {shown && open !== undefined && (
        <MediaPreview
          label="Input preview"
          badge={labels.get(shown.id)?.slice(1, -1) ?? roleLabel(shown.role)}
          media={
            details && {
              ...details,
              id: shown.asset_id,
              url: content(shown.asset_id),
            }
          }
          error={gone(open) ? 'This input is no longer available.' : undefined}
          nav={{
            noun: 'input',
            index: open,
            total: references.length,
            go: setOpen,
          }}
          controls={
            shown.range && (
              <p className="text-sm text-muted">
                Selected clip: {range(shown)} seconds · Preview plays the full source
              </p>
            )
          }
          onClose={() => setOpen(undefined)}
        />
      )}
    </>
  );
}
