import React, { useEffect, useState } from 'react';
import type { AssetCollection } from '../shared/contracts/library.js';
import { plural } from './format.js';
import {
  useAsset,
  useDeleteAsset,
  useChangeCollection,
  useCollections,
  useOrganizing,
  usePendingCollections,
  useSetCollection,
  type LibraryFilter,
} from './library-api.js';
import { useHistoryEntry } from './organize.js';
import { Confirm, Dialog } from './overlays.js';
import {
  Button,
  Checkbox,
  ErrorText,
  Field,
  Loading,
  Notice,
  Select,
  TextInput,
  cx,
  icons,
} from './ui.js';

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
        {props.favorites ? icons.starred : icons.star} Favorites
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
        <Notice tone="danger" onRetry={() => void collections.refetch()}>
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
  const included = (collection: string) =>
    [...pending].reverse().find((change) => change.collection === collection)?.included ??
    !!asset.data?.collection_ids?.includes(collection);
  const failure = asset.error ?? collections.error;
  const error = set.error ?? create.error;
  const add = async (name: string) => {
    const collection = await create.mutateAsync({ action: 'create', name });
    if ('id' in collection && typeof collection.id === 'string')
      set.mutate({ collection: collection.id, included: true });
  };
  return (
    <Dialog title="Add to collection" size="sm" onClose={() => close()}>
      {failure ? (
        <Notice
          tone="danger"
          onRetry={() => void Promise.all([asset.refetch(), collections.refetch()])}
        >
          {failure.message}
        </Notice>
      ) : !asset.data || !collections.data ? (
        <Loading>Loading collections…</Loading>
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
      <NewCollection
        placeholder="New collection"
        busy={busy}
        onCreate={add}
        className="mt-5 border-t border-line pt-4"
      >
        {create.isPending ? 'Adding…' : 'Create collection'}
      </NewCollection>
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

/** A field and button that create a collection, emptied once it exists. */
function NewCollection(props: {
  placeholder: string;
  busy: boolean;
  primary?: boolean;
  className?: string;
  children: React.ReactNode;
  onCreate: (name: string) => Promise<unknown>;
}) {
  const [name, setName] = useState('');
  return (
    <form
      className={cx('flex items-end gap-2', props.className)}
      onSubmit={(event) => {
        event.preventDefault();
        if (props.busy || !name.trim()) return;
        void props.onCreate(name.trim()).then(
          () => setName(''),
          () => {},
        );
      }}
    >
      <div className="flex-1">
        <Field label="Collection name">
          <TextInput
            value={name}
            maxLength={80}
            placeholder={props.placeholder}
            disabled={props.busy}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      </div>
      <Button
        type="submit"
        variant={props.primary ? 'primary' : 'secondary'}
        disabled={props.busy || !name.trim()}
      >
        {props.children}
      </Button>
    </form>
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
      <ErrorText className="mt-1.5">{change.error?.message}</ErrorText>
    </li>
  );
}

export function CollectionManager({ onClose }: { onClose: () => void }) {
  const close = useHistoryEntry(onClose);
  const collections = useCollections();
  const change = useChangeCollection();
  const [deleting, setDeleting] = useState<AssetCollection>();
  const busy = change.isPending;
  return (
    <Dialog
      title="Collections"
      description="Keep related files together."
      onClose={() => !busy && close()}
    >
      <NewCollection
        placeholder="e.g. Summer portraits"
        busy={busy}
        primary
        onCreate={(name) => change.mutateAsync({ action: 'create', name })}
      >
        Create collection
      </NewCollection>
      {change.error && (
        <Notice tone="danger" className="mt-3">
          {change.error.message}
        </Notice>
      )}
      {collections.isError ? (
        <Notice tone="danger" className="mt-5" onRetry={() => void collections.refetch()}>
          {collections.error.message}
        </Notice>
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

export function DeleteAsset({
  asset,
  onClose,
  onDeleted,
}: {
  asset: { id: string; kind: string };
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const remove = useDeleteAsset();
  return (
    <Confirm
      title={`Delete this ${asset.kind}?`}
      description="This permanently removes the saved file from your PC. This cannot be undone."
      action="Delete"
      onConfirm={() => remove.mutateAsync(asset.id).then(() => onDeleted?.())}
      onClose={onClose}
    />
  );
}
