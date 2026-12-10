import { useRef, useState } from 'react';
import { GalleryPicker, InputPreview, NotesDialog, Thumb } from './input-dialogs.js';
import { plural } from './format.js';
import type { Inputs } from './inputs.js';
import { marks } from './organize.js';
import { Popover } from './overlays.js';
import { Button, IconButton, Spinner, icons } from './ui.js';

/** The inputs API for Generate and Chat: the hooks own the state and this panel shows it. */
export {
  toReference,
  useInputs,
  usePromptLabels,
  type InputWorkflow,
  type Inputs,
} from './inputs.js';

/** How many files fit, behind an ⓘ button. */
function Limits({ count, editing }: { count: number; editing: boolean }) {
  const trigger = (
    <IconButton label="Asset limits" size="sm">
      {marks.info}
    </IconButton>
  );
  return (
    <Popover label="Asset limits" align="end" trigger={trigger}>
      <p className="font-medium">
        {plural(count, 'file')} selected · max: {editing ? 10 : 12}
      </p>
      <p className="mt-1 text-muted">
        {editing
          ? 'Choose the image to edit first, then up to 9 optional references.'
          : 'Up to 9 images, 3 videos and 3 audio clips; 12 files combined, including video soundtracks. Use references or first/last frame guides.'}
      </p>
    </Popover>
  );
}

/** The drop box: add files or Library picks, preview and edit them, insert their labels. */
export function InputsPanel({
  inputs,
  onInsert,
}: {
  inputs: Inputs;
  onInsert: (label: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [gallery, setGallery] = useState(false);
  const [preview, setPreview] = useState<string>();
  const { items, editing, busy } = inputs;
  const browse = () => picker.current?.click();
  const chips = items.filter((item) => item.role === 'reference' || item.role === 'source');
  return (
    <section
      aria-label={editing ? 'Images for editing' : 'Video references'}
      className="grid gap-2"
    >
      <div className="flex items-center gap-1">
        <h3 className="flex-1 text-sm font-medium">
          {editing ? 'Source & references' : 'References'}
        </h3>
        <Limits count={items.length} editing={editing} />
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setGallery(true)}>
          {icons.library} Gallery
        </Button>
        <IconButton label="Add references" size="sm" disabled={busy} onClick={browse}>
          {busy ? <Spinner /> : icons.plus}
        </IconButton>
      </div>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        aria-label="Choose reference files"
        accept={editing ? 'image/*' : 'image/*,video/*,audio/*'}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          void inputs.add(files);
        }}
      />
      <div
        data-dragging={dragging || undefined}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void inputs.add(Array.from(event.dataTransfer.files));
        }}
        className="rounded-lg border border-dashed border-line-strong bg-surface p-2 transition-colors data-[dragging]:border-accent data-[dragging]:bg-accent-soft"
      >
        {items.length ? (
          <ul className="flex flex-wrap gap-2">
            {items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  aria-label={`Preview ${item.name}`}
                  onClick={() => setPreview(item.id)}
                  className="block rounded-md"
                >
                  <Thumb
                    item={item}
                    className="size-[72px]"
                    badge={
                      editing
                        ? item.role === 'source'
                          ? 'Source'
                          : inputs.labels.get(item.id)
                        : undefined
                    }
                  />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={browse}
            className="w-full py-6 text-sm text-muted hover:text-fg"
          >
            {busy
              ? 'Reading files…'
              : editing
                ? 'Drop your source image here or browse'
                : 'Drop images, video or audio here or browse'}
          </button>
        )}
      </div>
      {inputs.errors.length > 0 && !preview && (
        <ul role="alert" className="grid gap-1 text-sm text-danger">
          {inputs.errors.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}
      {chips.length > 0 && (
        <div
          role="group"
          aria-label="Insert reference in prompt"
          className="flex flex-wrap gap-1.5"
        >
          {chips.map((item) => {
            const label = inputs.labels.get(item.id) ?? '';
            return (
              <button
                key={item.id}
                type="button"
                title={`Insert ${label} in prompt`}
                onClick={() => onInsert(label)}
                className="h-6 rounded-full border border-line-strong bg-surface px-2 font-mono text-xs text-muted hover:border-accent hover:text-accent-ink"
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
      {gallery && (
        <GalleryPicker
          images={editing}
          existing={items}
          onClose={() => setGallery(false)}
          onSelect={async (assets) => {
            await inputs.add(assets);
            setGallery(false);
          }}
        />
      )}
      {preview && (
        <InputPreview inputs={inputs} id={preview} onClose={() => setPreview(undefined)} />
      )}
      {inputs.notes.length > 0 && <NotesDialog inputs={inputs} />}
    </section>
  );
}
