import { compilePrompt, displayPrompt } from '../shared/reference-labels.js';
import React, { useState } from 'react';
import { Composer, missingChip, type Choice, type Chip, type ComposerHandle } from './composer.js';
import { InputPreview } from './input-dialogs.js';
import { Resizable } from './ui.js';
import type { Inputs } from './inputs.js';

// The prompt of a request with inputs, in Generate and in Review: type @ to mention an input,
// and each mention is a chip that previews it.

const label = '<(?:Image|Video|Audio) [1-9][0-9]*>';
const tokens = new RegExp(`(${label}|\\[removed reference\\])`);
const whole = new RegExp(`^(?:${label}|\\[removed reference\\])$`);

export function PromptComposer(props: {
  inputs: Inputs;
  value: string;
  onChange: (prompt: string) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  ref?: React.Ref<ComposerHandle>;
}) {
  const { inputs } = props;
  const [preview, setPreview] = useState<string>();
  // An input's labels follow its order, with a video’s soundtrack after its clip.
  const order = (id: string) => inputs.items.findIndex((item) => item.id === id);
  const audio = (id: string) => Number(id.endsWith(':audio'));
  const mentions = [...inputs.labels]
    .flatMap(([id, token]): Array<Choice & { item: string }> => {
      const soundtrack = id.endsWith(':audio');
      const item = inputs.items.find((entry) => entry.id === (soundtrack ? id.slice(0, -6) : id));
      if (!item) return [];
      return [
        {
          id,
          item: item.id,
          token,
          label: token.slice(1, -1),
          detail: soundtrack ? `${item.name} · soundtrack` : item.name,
          media: { kind: soundtrack ? 'audio' : item.kind, url: item.url },
        },
      ];
    })
    .sort((a, b) => order(a.item) - order(b.item) || audio(a.id) - audio(b.id));
  const chip = (token: string): Chip | undefined => {
    if (!whole.test(token)) return undefined;
    const mention = mentions.find((item) => item.token === token);
    if (!mention) return missingChip;
    return {
      label: mention.label,
      title: `Preview ${mention.detail}`,
      onOpen: () => setPreview(mention.item),
    };
  };
  return (
    <div className="grid gap-1">
      <Resizable>
        <Composer
          ref={props.ref}
          label="Prompt"
          value={displayPrompt(props.value)}
          onChange={(text) => props.onChange(compilePrompt(text, inputs.editing))}
          tokens={tokens}
          chip={chip}
          mentions={mentions}
          disabled={props.disabled}
          pickerBelow
          placeholder={props.placeholder ?? 'Describe what you want to create…'}
          className={props.className}
        />
      </Resizable>
      <p className="text-xs text-subtle">Type @ to reference an input</p>
      {preview && (
        <InputPreview inputs={inputs} id={preview} onClose={() => setPreview(undefined)} />
      )}
    </div>
  );
}
