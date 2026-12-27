import React, { useState } from 'react';
import {
  useNote,
  useOrganizing,
  usePendingFavorite,
  useSaveNote,
  useSetFavorite,
} from './library-api.js';
import { Button, Field, Notice, TextArea, toast } from './ui.js';

// A saved file's star and note.

export function useFavoriteAction(id: string, saved?: boolean) {
  const favorite = usePendingFavorite(id) ?? saved;
  const set = useSetFavorite(id);
  return {
    favorite,
    label: favorite ? 'Remove from favorites' : 'Add to favorites',
    disabled: useOrganizing(id) || favorite === undefined,
    onSelect: () => set.mutate(!favorite, { onError: (error) => toast.error(error.message) }),
  };
}

/** The note Seed reads when this file is used as an input. Saves against its revision. */
export function AssetNote({ id, onSaved }: { id: string; onSaved: () => void }) {
  const note = useNote(id);
  const save = useSaveNote();
  const [draft, setDraft] = useState<string>();
  const value = draft ?? note.data?.note ?? '';
  const ready = !!note.data && !save.isPending;
  return (
    <form
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!note.data) return;
        save.mutate(
          { id, note: value, revision: note.data.revision },
          {
            onSuccess: () => {
              setDraft(undefined);
              onSaved();
            },
          },
        );
      }}
    >
      <Field label="Note" hint="Seed reads this when the file is used as an input.">
        <TextArea
          aria-label="Asset note"
          rows={5}
          maxLength={4000}
          value={value}
          disabled={!ready}
          onChange={(event) => setDraft(event.target.value)}
        />
      </Field>
      <Button type="submit" variant="primary" disabled={!ready} className="justify-self-start">
        {save.isPending ? 'Saving…' : 'Save note'}
      </Button>
      {(save.error ?? note.error) && (
        <Notice tone="danger">{(save.error ?? note.error)?.message}</Notice>
      )}
    </form>
  );
}
