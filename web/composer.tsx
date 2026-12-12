import React, { useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { MediaThumb } from './media-files.js';
import { badgeClass, cx } from './ui.js';

// A contenteditable where slash commands and input mentions are atomic chips: the chat
// composer, and the prompt of requests with inputs. Its value is plain text with the raw
// tokens, which is also what copy yields.

const maxLength = 16000;
/** A picker entry. `token` replaces the typed query; without one, only `onChoose` runs. */
export type Choice = {
  id: string;
  token?: string;
  label: string;
  detail?: string;
  /** A thumbnail, and a tag such as "Earlier in chat". */
  media?: { kind: 'image' | 'video' | 'audio'; url: string };
  tag?: string;
  onChoose?: () => void;
};
/** How a token in the text shows as a chip. */
export type Chip = {
  label: string;
  title?: string;
  missing?: boolean;
  image?: string;
  removable?: boolean;
  onOpen?: () => void;
};
/** A mention of an input that is gone. */
export const missingChip: Chip = {
  label: 'Missing input',
  missing: true,
  title: 'Remove or replace this missing input',
};
export type ComposerHandle = { focus: () => void; insert: (text: string) => void };
type Props = {
  label: string;
  id?: string;
  disabled?: boolean;
  className?: string;
  value: string;
  onChange: (value: string) => void;
  /** Every whole token, as one regex with a single capture group. */
  tokens: RegExp;
  chip: (token: string) => Chip | undefined;
  /** Without commands, `/` is plain text. */
  commands?: Choice[];
  mentions: Choice[];
  /** Enter sends, and Shift+Enter starts a line. Without it, Enter starts a line. */
  onSubmit?: () => void;
  onFiles?: (files: File[]) => void;
  placeholder: string;
  /** Opens the picker below the text, for an editor at the top of a page or dialog. */
  pickerBelow?: boolean;
  ref?: React.Ref<ComposerHandle>;
};

const tokenOf = (node: Node | null) =>
  node instanceof HTMLElement ? node.dataset.token : undefined;
const serialize = (node: Node): string =>
  node.nodeType === Node.TEXT_NODE
    ? (node.textContent ?? '')
    : (tokenOf(node) ?? (node.nodeName === 'BR' ? (node.nextSibling ? '\n' : '') : read(node)));
const read = (root: Node) => Array.from(root.childNodes).map(serialize).join('');
/** The text offset of a DOM position. Chips count as their whole token. */
function offset(root: Node, node: Node | null, at: number) {
  if (!node || !root.contains(node)) return read(root).length;
  const inside = node.nodeType === Node.TEXT_NODE ? [] : Array.from(node.childNodes).slice(0, at);
  let total = node.nodeType === Node.TEXT_NODE ? at : inside.map(serialize).join('').length;
  for (let current: Node | null = node; current && current !== root; current = current.parentNode)
    for (let sibling = current.previousSibling; sibling; sibling = sibling.previousSibling)
      total += serialize(sibling).length;
  return total;
}
/** The DOM position of a text offset, never inside a chip. */
function locate(root: HTMLElement, position: number): [Node, number] {
  let left = position;
  for (const [index, child] of Array.from(root.childNodes).entries()) {
    const size = serialize(child).length;
    if (child.nodeType === Node.TEXT_NODE && left <= size) return [child, left];
    if (tokenOf(child) !== undefined && left < size) return [root, index + (left ? 1 : 0)];
    left -= size;
  }
  return [root, root.childNodes.length];
}
/** A chip is not editable. Commands get a remove button; mentions open their input. */
function chipNode(token: string, chip: Chip) {
  const node = document.createElement('span');
  const command = token.startsWith('/');
  node.contentEditable = 'false';
  node.dataset.token = token;
  node.title = chip.title ?? '';
  node.className = cx(
    badgeClass(chip.missing ? 'danger' : command ? 'accent' : 'neutral'),
    !command && 'cursor-pointer',
  );
  const label = command ? node : node.appendChild(document.createElement('button'));
  if (label instanceof HTMLButtonElement) {
    label.type = 'button';
    label.className = 'inline-flex min-h-0 min-w-0 items-center gap-1';
  }
  if (chip.image) {
    const image = new Image();
    image.src = chip.image;
    image.alt = '';
    image.className = 'size-4 rounded-full object-cover';
    label.append(image);
  }
  label.append(chip.label);
  if (!command && !chip.removable) return node;
  const remove = document.createElement('button');
  remove.className = 'min-h-0 min-w-0';
  remove.type = 'button';
  remove.textContent = '×';
  remove.dataset.remove = '';
  remove.setAttribute('aria-label', `Remove ${chip.label}${chip.removable ? ' request' : ''}`);
  remove.onpointerdown = (event) => event.preventDefault();
  node.append(remove);
  return node;
}

function Picker(props: {
  id: string;
  below?: boolean;
  menu: ReturnType<typeof usePicker>;
  onChoose: (item: Choice) => void;
}) {
  const { picker: label, choices, active, unmatched } = props.menu;
  return (
    <ul
      id={props.id}
      role="listbox"
      aria-label={label}
      onPointerDown={(event) => event.preventDefault()}
      className={cx(
        'absolute inset-x-0 z-20 max-h-72 overflow-y-auto rounded-md border border-line bg-surface p-1 shadow-float',
        props.below ? 'top-full mt-2' : 'bottom-full mb-2',
      )}
    >
      {choices.map((item, index) => (
        <li
          key={item.id}
          id={`${props.id}-${index}`}
          role="option"
          aria-selected={index === active}
          onClick={() => props.onChoose(item)}
          className="flex cursor-default items-center gap-2.5 rounded-sm px-2.5 py-1.5 aria-selected:bg-hover"
        >
          {item.media && (
            <span className="relative grid size-8 shrink-0 place-items-center overflow-hidden rounded-sm bg-sunken text-subtle">
              <MediaThumb kind={item.media.kind} image={item.media.url} />
            </span>
          )}
          <span className="min-w-0 flex-1 truncate">{item.label}</span>
          <span className="truncate text-sm text-subtle">{item.detail}</span>
          {item.tag && <span className="shrink-0 text-xs text-subtle">{item.tag}</span>}
        </li>
      ))}
      {!choices.length && (
        <li
          role={unmatched ? 'alert' : undefined}
          className={cx('px-2.5 py-1.5 text-sm', unmatched ? 'text-danger' : 'text-muted')}
        >
          {label !== 'Commands'
            ? 'No matching inputs'
            : unmatched
              ? 'No matching command. Edit the command or press Escape to dismiss it.'
              : 'No matching command'}
        </li>
      )}
    </ul>
  );
}

/** The command or mention typed before the caret, and the picker’s choices for it. */
function usePicker(before: string, commands: Choice[], mentions: Choice[]) {
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [unmatched, setUnmatched] = useState(false);
  const command = commands.length ? /(?:^|\s)(\/[^\s/]*)$/.exec(before)?.[1] : undefined;
  const mention = command === undefined ? /(?:^|\s)(@[^@\n]*)$/.exec(before)?.[1] : undefined;
  const typed = command ?? mention;
  const picker = typed === undefined || dismissed ? '' : command ? 'Commands' : 'Input references';
  const query = typed?.slice(command ? 0 : 1).toLowerCase() ?? '';
  const choices = (command ? commands : mentions).filter((item) =>
    `${item.token ?? ''} ${item.label} ${item.detail ?? ''}`.toLowerCase().includes(query),
  );
  const active = choices.length ? index % choices.length : -1;
  return { typed, picker, choices, active, setIndex, setDismissed, unmatched, setUnmatched };
}

/** The caret as a text offset, kept across renders, and the DOM selection as offsets. */
function useCaret(root: React.RefObject<HTMLDivElement | null>) {
  const caret = useRef(0);
  const [at, setAt] = useState(0);
  const track = (position: number) => {
    caret.current = position;
    setAt(position);
  };
  const selection = () => {
    const element = root.current;
    const range = getSelection();
    if (!element || !range?.anchorNode || !element.contains(range.anchorNode))
      return { start: caret.current, end: caret.current };
    const a = offset(element, range.anchorNode, range.anchorOffset);
    const b = offset(element, range.focusNode, range.focusOffset);
    return { start: Math.min(a, b), end: Math.max(a, b) };
  };
  const place = (position: number) => {
    if (root.current) getSelection()?.collapse(...locate(root.current, position));
    track(position);
  };
  return { at, caret, track, selection, place };
}

/**
 * Where Home or End puts the caret. Chips are not editable, so the browser's own Home and End
 * can stop short of them or not move at all. Ctrl goes to the start or end of the whole message.
 * Takes over the key when it returns a position.
 */
function homeOrEnd(event: React.KeyboardEvent, value: string, start: number, end: number) {
  if ((event.key !== 'Home' && event.key !== 'End') || event.shiftKey || event.altKey)
    return undefined;
  event.preventDefault();
  const all = event.ctrlKey || event.metaKey;
  if (event.key === 'Home') return all ? 0 : value.lastIndexOf('\n', start - 1) + 1;
  const line = value.indexOf('\n', end);
  return all || line === -1 ? value.length : line;
}

export function Composer({ value, onChange, chip, commands = [], ...props }: Props) {
  const pickerId = useId();
  const root = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const { at, caret, track, selection, place } = useCaret(root);
  const menu = usePicker(value.slice(0, at), commands, props.mentions);
  const { typed, picker, choices, active, setIndex, setDismissed, setUnmatched } = menu;
  /** Replaces a span of the text and puts the caret after the replacement. */
  const replace = (start: number, end: number, text: string) => {
    const next = (value.slice(0, start) + text + value.slice(end)).slice(0, maxLength);
    track(Math.min(next.length, start + text.length));
    setDismissed(false);
    onChange(next);
  };
  useImperativeHandle(props.ref, () => ({
    focus: () => place(caret.current),
    insert: (text: string) => {
      const { start, end } = selection();
      root.current?.focus();
      replace(start, end, text);
    },
  }));

  const parts = value.split(props.tokens);
  const signature = JSON.stringify(parts.map((part) => chip(part)));
  const rendered = useRef('');
  useLayoutEffect(() => {
    const element = root.current;
    if (!element || composing.current) return;
    if (read(element) === value && rendered.current === signature) return;
    rendered.current = signature;
    const nodes = parts.map((part) => {
      const shown = part ? chip(part) : undefined;
      return shown ? chipNode(part, shown) : document.createTextNode(part);
    });
    element.replaceChildren(...nodes, document.createTextNode(''));
    if (document.activeElement === element) place(Math.min(caret.current, value.length));
  });
  /** The chip ending at (Backspace) or starting at (Delete) the caret, with its trailing space. */
  function chipAt(key: string, position: number) {
    let start = 0;
    for (const part of parts) {
      const end = start + part.length + (value[start + part.length] === ' ' ? 1 : 0);
      const hit =
        key === 'Delete'
          ? start === position
          : position === end || position === start + part.length;
      if (chip(part) && hit) return [start, end] as const;
      start += part.length;
    }
    return undefined;
  }
  function choose(item: Choice) {
    replace(at - (typed?.length ?? 0), at, item.token ? item.token + ' ' : '');
    item.onChoose?.();
    setDismissed(true);
  }
  function input() {
    if (!root.current || composing.current) return;
    setDismissed(false);
    setUnmatched(false);
    setIndex(0);
    track(Math.min(selection().end, maxLength));
    onChange(read(root.current).slice(0, maxLength));
  }
  function pick(event: React.KeyboardEvent) {
    event.preventDefault();
    if (event.key === 'Escape') return setDismissed(true);
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && choices.length) return setIndex((active + step + choices.length) % choices.length);
    const item = choices[active];
    if (!step && item) choose(item);
    else if (event.key === 'Enter' && !item) setUnmatched(true);
  }
  function keyDown(event: React.KeyboardEvent) {
    if (event.nativeEvent.isComposing || composing.current) return;
    if (picker && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key))
      return pick(event);
    if (event.target instanceof HTMLButtonElement) return;
    const { start, end } = selection();
    const jump = homeOrEnd(event, value, start, end);
    if (jump !== undefined) return place(jump);
    if (event.key === 'Enter') {
      event.preventDefault();
      return event.shiftKey || !props.onSubmit ? replace(start, end, '\n') : props.onSubmit();
    }
    const span = start === end ? chipAt(event.key, start) : undefined;
    if (!span || (event.key !== 'Backspace' && event.key !== 'Delete')) return;
    event.preventDefault();
    replace(span[0], span[1], '');
  }
  function click(event: React.MouseEvent) {
    const target = event.target instanceof Element ? event.target : null;
    const token = tokenOf(target?.closest('[data-token]') ?? null);
    if (!token) return track(selection().end);
    if (target?.closest('[data-remove]')) {
      const node = target.closest('[data-token]');
      if (!root.current || !node) return;
      const from = offset(root.current, node, 0);
      replace(from, from + token.length + (value[from + token.length] === ' ' ? 1 : 0), '');
    } else chip(token)?.onOpen?.();
  }

  return (
    <div className="relative">
      {picker && <Picker id={pickerId} below={props.pickerBelow} menu={menu} onChoose={choose} />}
      <div
        ref={root}
        id={props.id}
        contentEditable={!props.disabled}
        aria-disabled={props.disabled || undefined}
        suppressContentEditableWarning
        role="combobox"
        aria-label={props.label}
        aria-multiline="true"
        aria-autocomplete="list"
        aria-expanded={!!picker}
        aria-controls={picker ? pickerId : undefined}
        aria-activedescendant={picker && active >= 0 ? `${pickerId}-${active}` : undefined}
        data-placeholder={props.placeholder}
        onInput={input}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={() => {
          composing.current = false;
          input();
        }}
        onKeyDown={keyDown}
        onKeyUp={() => track(selection().end)}
        onClick={click}
        onCopy={(event) => {
          const { start, end } = selection();
          if (start === end) return;
          event.preventDefault();
          event.clipboardData.setData('text/plain', value.slice(start, end));
        }}
        onPaste={(event) => {
          event.preventDefault();
          const files = Array.from(event.clipboardData.files);
          const { start, end } = selection();
          if (files.length) props.onFiles?.(files);
          else replace(start, end, event.clipboardData.getData('text/plain'));
        }}
        className={cx(
          'max-h-[40vh] min-h-12 overflow-y-auto whitespace-pre-wrap break-words px-3 py-2.5 text-[15px] leading-relaxed outline-none empty:before:pointer-events-none empty:before:text-subtle empty:before:content-[attr(data-placeholder)] max-sm:text-base',
          props.className,
        )}
      />
    </div>
  );
}
