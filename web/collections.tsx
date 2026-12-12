import { useQuery } from '@tanstack/react-query';
import type { SelectionProps } from './library-selection.js';
import { plural } from './format.js';
import { thumbnail, content, MediaThumb } from './media-files.js';
import { toast } from 'react-hot-toast/headless';
import React, { useEffect, useState } from 'react';
import { useStore } from './store.js';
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
  CheckIcon,
  Checkbox,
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
    <Dialog sheet="bottom" title="Add to collection" size="sm" onClose={() => close()}>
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

export function SelectionDialogs({ state }: SelectionProps) {
  const {
    change,
    deleteItems,
    setLibrary,
    mode,
    collection,
    dialog,
    setDialog,
    name,
    setName,

    count,
    changeItems,
  } = state;
  const { token, previewDelete } = state;
  const { data: preview, isError } = useQuery({
    queryKey: ['delete-preview', token, count, dialog],
    enabled: dialog === 'delete' && !!token,
    queryFn: previewDelete,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return (
    <>
      {dialog === 'delete' && (
        <Confirm
          title={`Delete ${plural(count, 'item')}?`}
          description="They'll be removed from this PC and from every collection. This can't be undone."
          action={`Delete ${plural(count, 'item')}`}
          onClose={() => setDialog('')}
          disabled={!preview || preview.count !== count}
          onConfirm={() => (preview ? deleteItems(preview.ids) : Promise.resolve())}
        >
          {isError && <p role="alert">Couldn't load these items. Close and try again.</p>}
          <div className="flex gap-1 overflow-hidden">
            {preview?.sample?.map((i) => (
              <span
                key={i.id}
                className="grid h-12 w-14 shrink-0 place-items-center overflow-hidden rounded-sm"
              >
                <MediaThumb kind={i.kind} image={thumbnail(i.id)} video={content(i.id)} />
              </span>
            ))}
          </div>
        </Confirm>
      )}
      {dialog === 'add' && (
        <Dialog sheet="bottom" title="Add to collection" onClose={() => setDialog('')}>
          <CollectionChoices state={state} />
        </Dialog>
      )}
      {['rename', 'new', 'drop'].includes(dialog) && (
        <Confirm
          title={
            dialog === 'drop'
              ? 'Delete collection?'
              : dialog === 'new'
                ? 'New collection'
                : 'Rename collection'
          }
          action={dialog === 'drop' ? 'Delete collection' : 'Save'}
          disabled={dialog !== 'drop' && !name.trim()}
          onClose={() => setDialog('')}
          onConfirm={async () => {
            if (dialog === 'new') {
              const c = await change.mutateAsync({ action: 'create', name });
              if ('id' in c && typeof c.id === 'string') await changeItems('add', c.id, name);
            } else if (collection) {
              if (dialog === 'rename')
                await change.mutateAsync({ action: 'rename', id: collection.id, name });
              else {
                await change.mutateAsync({ action: 'delete', id: collection.id });
                setLibrary({
                  collection: { ...useStore.getState().library.collection, [mode]: '' },
                });
              }
            }
          }}
        >
          {dialog !== 'drop' && (
            <TextInput
              aria-label="Collection name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Confirm>
      )}
    </>
  );
}

export function CollectionChoices({ state }: { state: SelectionProps['state'] }) {
  const { search, setSearch, collections, setName, setDialog, token, send, changeItems } = state;
  const [included, setIncluded] = useState<string[]>();
  useEffect(() => {
    let active = true;
    if (token)
      void send('inspect')
        .then((r) => {
          if (active) setIncluded(r.collections);
        })
        .catch(() => toast.error('Could not read collection membership'));
    return () => {
      active = false;
    };
  }, [token, send]);

  return (
    <>
      <TextInput
        aria-label="Find a collection"
        placeholder="Find a collection"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {collections.data
        ?.filter((c) => c.name.toLowerCase().includes(search.toLowerCase()))
        .map((c) => (
          <Button
            key={c.id}
            className="flex w-full min-h-11 justify-between"
            variant="ghost"
            disabled={!included || state.busy}
            aria-pressed={included?.includes(c.id) ?? false}
            onClick={() =>
              void changeItems(included?.includes(c.id) ? 'remove' : 'add', c.id, c.name)
            }
          >
            {icons.folder}
            {c.name}
            <span className="ml-auto">{included?.includes(c.id) ? <CheckIcon /> : c.count}</span>
          </Button>
        ))}
      <Button
        variant="ghost"
        onClick={() => {
          setName('');
          setDialog('new');
        }}
      >
        {icons.plus}New collection...
      </Button>
    </>
  );
}
