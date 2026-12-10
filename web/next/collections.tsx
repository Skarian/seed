import React, { useEffect, useState } from 'react';
import type { AssetCollection } from '../../shared/contracts/library.js';
import { plural } from './format.js';
import {
  useAsset,
  useChangeCollection,
  useCollections,
  useOrganizing,
  usePendingCollections,
  useSetCollection,
  type LibraryFilter,
} from './library-api.js';
import { marks, useHistoryEntry } from './organize.js';
import { Confirm, Dialog } from './overlays.js';
import { Button, Checkbox, Field, Notice, Select, Spinner, TextInput } from './ui.js';

// Collections: the Library filter, a file's collections and the collection manager.

/** Favorites and Collection. Resets the collection when it no longer exists. */
export function Filters(props: {
  favorites: boolean;
  collection: string;
  onChange: (patch: Partial<LibraryFilter>) => void;
  disabled?: boolean;
  children?: React.ReactNode;
}) {
  const collections = useCollections();
  const { collection, onChange } = props;
  const gone =
    !!collection && !!collections.data && !collections.data.some((item) => item.id === collection);
  useEffect(() => {
    if (gone) onChange({ collection: '' });
  }, [gone, onChange]);
  return (
    <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
      <Button
        aria-label="Favorites"
        aria-pressed={props.favorites}
        disabled={props.disabled}
        onClick={() => onChange({ favorites: !props.favorites })}
        className="aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
      >
        {props.favorites ? marks.starred : marks.star} Favorites
      </Button>
      <Select
        aria-label="Collection"
        value={collection}
        disabled={props.disabled || !collections.data}
        onChange={(event) => onChange({ collection: event.target.value })}
        className="min-w-32 flex-1 sm:w-48 sm:flex-none"
      >
        <option value="">All collections</option>
        {collections.data?.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name} ({item.count})
          </option>
        ))}
      </Select>
      {props.children}
      {collections.isError && (
        <Notice
          tone="danger"
          action={
            <Button size="sm" onClick={() => void collections.refetch()}>
              Retry
            </Button>
          }
        >
          {collections.error.message}
        </Notice>
      )}
    </div>
  );
}

/** "Add to collection": tick the collections this file belongs to, or create one. */
export function AssetCollections({ id, onClose }: { id: string; onClose: () => void }) {
  const close = useHistoryEntry(onClose);
  const asset = useAsset(id);
  const collections = useCollections();
  const set = useSetCollection(id);
  const create = useChangeCollection();
  const pending = usePendingCollections(id);
  const busy = useOrganizing(id) || create.isPending;
  const [name, setName] = useState('');
  const included = (collection: string) =>
    [...pending].reverse().find((change) => change.collection === collection)?.included ??
    !!asset.data?.collection_ids?.includes(collection);
  const failure = asset.error ?? collections.error;
  const error = set.error ?? create.error;
  async function add(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    const collection = await create.mutateAsync({ action: 'create', name: name.trim() });
    setName('');
    if ('id' in collection && typeof collection.id === 'string')
      set.mutate({ collection: collection.id, included: true });
  }
  return (
    <Dialog title="Add to collection" size="sm" onClose={() => close()}>
      {failure ? (
        <Notice
          tone="danger"
          action={
            <Button
              size="sm"
              onClick={() => void Promise.all([asset.refetch(), collections.refetch()])}
            >
              Retry
            </Button>
          }
        >
          {failure.message}
        </Notice>
      ) : !asset.data || !collections.data ? (
        <p role="status" className="flex items-center gap-2 text-muted">
          <Spinner /> Loading collections…
        </p>
      ) : collections.data.length ? (
        <fieldset disabled={busy} className="grid gap-2.5">
          <legend className="mb-2.5 text-sm font-medium text-muted">Save this file in</legend>
          {collections.data.map((collection) => (
            <Checkbox
              key={collection.id}
              checked={included(collection.id)}
              disabled={busy}
              onCheckedChange={(checked) =>
                set.mutate({ collection: collection.id, included: checked })
              }
              label={
                <>
                  {collection.name} <span className="text-sm text-subtle">{collection.count}</span>
                </>
              }
            />
          ))}
        </fieldset>
      ) : (
        <p className="text-muted">No collections yet. Create one below.</p>
      )}
      <form
        onSubmit={(event) => void add(event).catch(() => {})}
        className="mt-5 flex items-end gap-2 border-t border-line pt-4"
      >
        <div className="flex-1">
          <Field label="Collection name">
            <TextInput
              value={name}
              maxLength={80}
              placeholder="New collection"
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
        </div>
        <Button type="submit" disabled={busy || !name.trim()}>
          {create.isPending ? 'Adding…' : 'Create collection'}
        </Button>
      </form>
      <div className="mt-3 grid gap-2">
        {set.isPending && (
          <p role="status" className="text-sm text-muted">
            Saving…
          </p>
        )}
        {error && <Notice tone="danger">{error.message}</Notice>}
      </div>
    </Dialog>
  );
}

function CollectionRow(props: {
  collection: AssetCollection;
  busy: boolean;
  onDelete: () => void;
}) {
  const { collection } = props;
  const change = useChangeCollection();
  const [name, setName] = useState<string>();
  if (name === undefined)
    return (
      <li className="flex items-center gap-3 py-2.5">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{collection.name}</p>
          <p className="text-sm text-muted">{plural(collection.count, 'file')}</p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Rename ${collection.name}`}
          disabled={props.busy}
          onClick={() => setName(collection.name)}
        >
          Rename
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Delete ${collection.name}`}
          disabled={props.busy}
          onClick={props.onDelete}
          className="text-danger"
        >
          Delete
        </Button>
      </li>
    );
  return (
    <li className="py-2.5">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          change.mutate(
            { action: 'rename', id: collection.id, name: name.trim() },
            { onSuccess: () => setName(undefined) },
          );
        }}
      >
        {/* oxlint-disable-next-line jsx-a11y/no-autofocus -- the row turned into this field */}
        <TextInput
          aria-label="New collection name"
          autoFocus
          value={name}
          maxLength={80}
          disabled={change.isPending}
          onChange={(event) => setName(event.target.value)}
          className="min-w-0 flex-1"
        />
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={change.isPending || !name.trim()}
        >
          Save name
        </Button>
        <Button
          size="sm"
          aria-label="Cancel rename"
          disabled={change.isPending}
          onClick={() => setName(undefined)}
        >
          Cancel
        </Button>
      </form>
      {change.error && (
        <p role="alert" className="mt-1.5 text-sm text-danger">
          {change.error.message}
        </p>
      )}
    </li>
  );
}

export function CollectionManager({ onClose }: { onClose: () => void }) {
  const close = useHistoryEntry(onClose);
  const collections = useCollections();
  const change = useChangeCollection();
  const [name, setName] = useState('');
  const [deleting, setDeleting] = useState<AssetCollection>();
  const busy = change.isPending;
  return (
    <Dialog
      title="Collections"
      description="Keep related files together."
      onClose={() => !busy && close()}
    >
      <form
        className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          change.mutate({ action: 'create', name: name.trim() }, { onSuccess: () => setName('') });
        }}
      >
        <div className="flex-1">
          <Field label="Collection name">
            <TextInput
              value={name}
              maxLength={80}
              placeholder="e.g. Summer portraits"
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
        </div>
        <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
          Create collection
        </Button>
      </form>
      {change.error && (
        <div className="mt-3">
          <Notice tone="danger">{change.error.message}</Notice>
        </div>
      )}
      {collections.isError ? (
        <div className="mt-5">
          <Notice
            tone="danger"
            action={
              <Button size="sm" onClick={() => void collections.refetch()}>
                Retry
              </Button>
            }
          >
            {collections.error.message}
          </Notice>
        </div>
      ) : !collections.data ? (
        <p role="status" className="mt-5 text-muted">
          Loading collections…
        </p>
      ) : collections.data.length ? (
        <ul className="mt-4 divide-y divide-line border-t border-line">
          {collections.data.map((collection) => (
            <CollectionRow
              key={collection.id}
              collection={collection}
              busy={busy}
              onDelete={() => setDeleting(collection)}
            />
          ))}
        </ul>
      ) : (
        <p className="mt-5 text-muted">No collections yet. Create one to get started.</p>
      )}
      {deleting && (
        <Confirm
          title="Delete collection?"
          description={`Delete “${deleting.name}”? The files in it will stay in your Library.`}
          action="Delete collection"
          onConfirm={() =>
            change.mutateAsync({ action: 'delete', id: deleting.id }).then(() => undefined)
          }
          onClose={() => setDeleting(undefined)}
        />
      )}
    </Dialog>
  );
}
