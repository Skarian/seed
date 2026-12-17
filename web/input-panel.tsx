import { MAX_EDIT_IMAGES } from '../shared/workflows.js';
import { useState } from 'react';
import { useInputDialogs } from './input-dialogs.js';
import { plural } from './format.js';
import { InputErrors, Thumb, type Inputs } from './inputs.js';
import { Popover } from './overlays.js';
import { Button, IconButton, Spinner, icons } from './ui.js';

/** The inputs API for Generate and Chat: the hooks own the state and this panel shows it. */
export { toReference, useInputs, usePromptLabels, type Inputs } from './inputs.js';

/** How many files fit, behind an ⓘ button. */
function Limits({ count, editing }: { count: number; editing: boolean }) {
  const trigger = (
    <IconButton label="Asset limits" size="sm">
      {icons.info}
    </IconButton>
  );
  return (
    <Popover label="Asset limits" align="end" trigger={trigger}>
      <p className="font-medium">
        {plural(count, 'file')} selected · max: {editing ? MAX_EDIT_IMAGES : 12}
      </p>
      <p className="mt-1 text-muted">
        {editing
          ? `Choose the image to edit first, then up to ${MAX_EDIT_IMAGES - 1} optional references.`
          : 'Up to 9 images, 3 videos and 3 audio clips; 12 files combined, including video soundtracks. Use references or first/last frame guides.'}
      </p>
    </Popover>
  );
}

/** The drop box: add files or Library picks, preview and edit them, insert their labels. */
export function InputsPanel(props: { inputs: Inputs; onInsert: (label: string) => void }) {
  const { inputs } = props;
  const { items, editing, busy } = inputs;
  const [dragging, setDragging] = useState(false);
  const dialogs = useInputDialogs(inputs, {
    label: 'Choose reference files',
    accept: editing ? 'image/*' : 'image/*,video/*,audio/*',
    images: editing,
  });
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
        <Button size="sm" variant="ghost" disabled={busy} onClick={dialogs.openGallery}>
          {icons.library} Gallery
        </Button>
        <IconButton label="Add references" size="sm" disabled={busy} onClick={dialogs.browse}>
          {busy ? <Spinner /> : icons.plus}
        </IconButton>
      </div>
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
            {items.map((item) => {
              const label = inputs.labels.get(item.id);
              return (
                <li key={item.id} className="grid w-18 content-start">
                  <button
                    type="button"
                    aria-label={`Preview ${item.name}`}
                    onClick={() => dialogs.preview(item.id)}
                    className="block rounded-md"
                  >
                    <Thumb item={item} className="size-18" />
                  </button>
                  {label && (
                    <button
                      type="button"
                      title={`Insert ${label.slice(1, -1)} in prompt`}
                      onClick={() => props.onInsert(label)}
                      className="min-h-8 rounded-md text-xs font-medium text-accent-ink hover:bg-accent-soft pointer-coarse:min-h-11"
                    >
                      {label.slice(1, -1)}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={dialogs.browse}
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
      {!dialogs.previewing && <InputErrors inputs={inputs} />}
      {dialogs.dialogs}
    </section>
  );
}
