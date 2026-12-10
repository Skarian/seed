import React, { useState } from 'react';
import type { ChatDetails } from '../shared/contracts/chat.js';
import type { Inputs } from './inputs.js';
import { content } from './media-files.js';
import { marks } from './organize.js';
import { Dialog } from './overlays.js';
import { Button, TextInput, icons } from './ui.js';

/** Adds a file already in the chat as an input of the request under review. */
export function ChatFiles({ chat, inputs }: { chat: ChatDetails; inputs: Inputs }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const files = chat.asset_manifest.filter(
    (file) => !inputs.editing || (file.kind ?? 'image') === 'image',
  );
  const shown = files.filter((file) =>
    file.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const add = (file: { id: string; name: string }) => {
    setOpen(false);
    void inputs.add([{ id: file.id, name: file.name }]);
  };
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        className="justify-self-start"
        disabled={inputs.busy}
        onClick={() => setOpen(true)}
      >
        {icons.plus} Add from this chat
      </Button>
      {open && (
        <Dialog title="Add input" onClose={() => setOpen(false)}>
          <TextInput
            aria-label="Search files in this chat"
            placeholder="Search files in this chat"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {shown.length ? (
            <ul className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-4">
              {shown.map((file) => (
                <li key={file.id}>
                  <button
                    type="button"
                    aria-label={`Add ${file.name}`}
                    onClick={() => add(file)}
                    className="grid w-full gap-1 text-left text-xs text-muted hover:text-fg"
                  >
                    <span className="grid aspect-square place-items-center overflow-hidden rounded-md bg-sunken">
                      {(file.kind ?? 'image') === 'image' ? (
                        <img
                          src={content(file.id)}
                          alt=""
                          loading="lazy"
                          className="size-full object-cover"
                        />
                      ) : (
                        marks[file.kind === 'video' ? 'play' : 'audio']
                      )}
                    </span>
                    <span className="truncate">{file.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-muted">
              {files.length
                ? 'No matching files.'
                : 'No other files in this chat. Attach a file in the composer first.'}
            </p>
          )}
        </Dialog>
      )}
    </>
  );
}
