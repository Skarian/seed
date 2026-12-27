import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Mode } from '../shared/contracts/common.js';
import type { LoraGroup, LoraGuidance } from '../shared/contracts/loras.js';
import { loraFamilyLabels, loraWorkflowLabels } from '../shared/loras.js';
import { api, keys, read } from './api.js';
import {
  FileMappings,
  GuidanceFields,
  ImportPanel,
  SectionHeading,
  card,
  guidance,
  link,
  mapped,
  submitted,
  type Mapping,
} from './lora-import.js';
import { Confirm } from './overlays.js';
import { useMode } from './store.js';
import { Badge, Button, Checkbox, Empty, Notice, cx, icons, toast } from './ui.js';

// Admin → LoRAs: the catalogue of the current mode, and each LoRA's card and editor.

const catalogKey = (mode: Mode) => [...keys.loras, 'admin', mode];
// A file mapped to both video workflows has an entry for each, and one row in the editor. Rows go
// by revision, which those entries share.
const entriesOf = (group: LoraGroup, revision: string) =>
  group.files.filter((file) => file.revision === revision);
const fileRows = (group: LoraGroup) =>
  [...new Map(group.files.map((file) => [file.revision, file.name]))].map(([id, name]) => ({
    id,
    name,
  }));
const savedMapping = (group: LoraGroup): Mapping =>
  Object.fromEntries(
    group.files.map(({ revision }) => [
      revision,
      entriesOf(group, revision).map((file) => file.route),
    ]),
  );
const mappedEntries = (group: LoraGroup, mapping: Mapping) =>
  mapped(mapping).flatMap(({ id: revision, route }) => {
    const entries = entriesOf(group, revision);
    const entry = entries.find((file) => file.route === route) ?? entries[0];
    return entry ? [{ id: entry.id, route }] : [];
  });
/** A LoRA's summary, or its editor: guidance, file mapping and whether it is offered. */
function LoraCard(props: { group: LoraGroup; onSourceFiles: () => void }) {
  const { group } = props;
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [details, setDetails] = useState<LoraGuidance>(group);
  const [mapping, setMapping] = useState<Mapping>({});
  const [enabled, setEnabled] = useState(group.enabled);
  const [deleting, setDeleting] = useState(false);
  const save = useMutation({
    mutationFn: () =>
      api<object>(`/admin/loras/${encodeURIComponent(group.id)}`, [], {
        method: 'PATCH',
        body: {
          ...guidance(details),
          enabled,
          files: mappedEntries(group, mapping),
        },
      }),
    onSuccess: () => {
      setEditing(false);
      submitted(client, 'LoRA update started');
    },
  });
  const toggle = () => {
    save.reset();
    setDetails(group);
    setEnabled(group.enabled);
    setMapping(savedMapping(group));
    setEditing(!editing);
  };
  const verified = group.files.filter((file) => file.compatibility === 'verified').length;
  const needsSource = group.files.some((file) => file.source_status === 'needs_source');
  return (
    <article className={cx(card, 'grid gap-4 p-4 sm:p-5')}>
      <header className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold">
            {group.name}
            {group.version && (
              <span className="ml-2 text-sm font-normal text-subtle">{group.version}</span>
            )}
          </h3>
          <p className="text-sm text-muted">{loraFamilyLabels[group.family]}</p>
        </div>
        <Button size="sm" aria-expanded={editing} disabled={save.isPending} onClick={toggle}>
          {editing ? 'Close' : 'Edit'}
        </Button>
        <Button
          size="sm"
          variant="danger-outline"
          disabled={save.isPending}
          onClick={() => setDeleting(true)}
        >
          Delete
        </Button>
      </header>
      {editing ? (
        <form
          className="grid gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <fieldset disabled={save.isPending} className="grid gap-5">
            <GuidanceFields value={details} onChange={setDetails} />
            <FileMappings
              family={group.family}
              files={fileRows(group)}
              value={mapping}
              onChange={setMapping}
            />
            <Checkbox
              label="Enabled for Generate and Chat"
              checked={enabled}
              onCheckedChange={setEnabled}
            />
          </fieldset>
          {save.error && <Notice tone="danger">{save.error.message}</Notice>}
          <div className="flex flex-wrap justify-end gap-2">
            {group.source_url && (
              <Button disabled={save.isPending} onClick={props.onSourceFiles}>
                Choose source files
              </Button>
            )}
            <Button
              type="submit"
              variant="primary"
              disabled={save.isPending || !details.name.trim() || !mapped(mapping).length}
            >
              {save.isPending ? 'Submitting…' : 'Apply'}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <ul aria-label="Supported workflows" className="flex flex-wrap gap-1.5">
            {group.files.map((file) => (
              <li key={file.id}>
                <Badge>{loraWorkflowLabels[file.route]}</Badge>
              </li>
            ))}
          </ul>
          <p className={cx('whitespace-pre-wrap', group.description ? 'text-fg' : 'text-subtle')}>
            {group.description || 'Add a description to help Chat choose this LoRA.'}
          </p>
          {needsSource && (
            <Notice role="status">
              This older import needs a pinned Civitai source. Choose source files to reimport it
              before starting a new worker.
            </Notice>
          )}
          <footer className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line pt-3 text-sm text-muted">
            <Badge tone={group.enabled ? 'success' : 'neutral'}>
              {group.enabled ? 'Enabled' : 'Disabled'}
            </Badge>
            <span className="tabular-nums">Strength {group.default_scale}</span>
            <span>
              {verified === group.files.length
                ? 'Runtime verified'
                : `${verified} of ${group.files.length} mappings tested`}
            </span>
            {group.source_url && (
              <a href={group.source_url} target="_blank" rel="noopener noreferrer" className={link}>
                Civitai ↗
              </a>
            )}
            <span className="basis-full text-xs text-subtle">
              Applies to newly started workers.
            </span>
          </footer>
        </>
      )}
      {deleting && (
        <Confirm
          title={`Delete ${group.name}?`}
          description="Saved media stays. Queued requests that use it may fail."
          action="Delete LoRA"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            await api<object>(`/admin/loras/${encodeURIComponent(group.id)}`, [], {
              method: 'DELETE',
            });
            toast.success('LoRA deleted');
            await client.invalidateQueries({ queryKey: keys.loras });
          }}
        />
      )}
    </article>
  );
}

/** The current mode's LoRAs. Keyed by mode, so switching modes starts clean. */
export function AdminLoras() {
  const mode = useMode();
  const catalog = useQuery({
    queryKey: catalogKey(mode),
    queryFn: read<{ items: LoraGroup[] }>(`/admin/loras?mode=${mode}`, ['items']),
    select: (data) => data.items,
  });
  /** Open with a source to reimport, in the mode the LoRA was imported in. */
  const [importing, setImporting] = useState<{ url?: string; mode?: Mode }>();
  const items = catalog.data;
  return (
    <>
      <SectionHeading
        title="Your LoRAs"
        action={
          <Button
            variant={importing ? 'secondary' : 'primary'}
            onClick={() => setImporting(importing ? undefined : {})}
          >
            {importing ? 'Close import' : <>{icons.plus} Add LoRA</>}
          </Button>
        }
      />
      {importing && (
        <ImportPanel
          key={importing.url ?? ''}
          mode={importing.mode ?? mode}
          url={importing.url}
          onDone={() => setImporting(undefined)}
        />
      )}
      {catalog.error && <Notice tone="danger">{catalog.error.message}</Notice>}
      {!items ? (
        !catalog.error && (
          <p role="status" className="text-sm text-muted">
            Loading LoRAs…
          </p>
        )
      ) : items.length ? (
        <div className="grid gap-3">
          {items.map((group) => (
            <LoraCard
              key={group.id}
              group={group}
              onSourceFiles={() => {
                setImporting({
                  url: group.source_url,
                  mode: group.availability === 'all' ? 'sfw' : 'nsfw',
                });
                scrollTo({ top: 0, behavior: 'smooth' });
              }}
            />
          ))}
        </div>
      ) : (
        !importing && (
          <div className={card}>
            <Empty icon={icons.generate} title="No LoRAs yet" />
          </div>
        )
      )}
    </>
  );
}
