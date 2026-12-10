import React, { useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { cx } from './ui.js';

// The chat composer: a contenteditable where slash commands and input mentions are atomic
// chips. Its value is plain text with the raw tokens, which is also what copy yields.

const maxLength = 16000;
/** A picker entry. `token` replaces the typed query; without one, only `onChoose` runs. */
export type Choice = {
  id: string;
  token?: string;
  label: string;
  detail?: string;
  onChoose?: () => void;
};
/** How a token in the text shows as a chip. */
export type Chip = { label: string; title?: string; missing?: boolean; onOpen?: () => void };
export type ComposerHandle = { focus: () => void };
type Props = {
  value: string;
  onChange: (value: string) => void;
  /** Every whole token, as one regex with a single capture group. */
  tokens: RegExp;
  chip: (token: string) => Chip | undefined;
  commands: Choice[];
  mentions: Choice[];
  onSubmit: () => void;
  onFiles: (files: File[]) => void;
  placeholder: string;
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
    'mx-0.5 inline-flex items-center gap-1 rounded px-1.5 text-sm font-medium',
    command ? 'bg-accent-soft text-accent-ink' : 'cursor-pointer bg-selected',
    chip.missing && 'bg-danger-soft text-danger',
  );
  node.append(chip.label);
  if (!command) {
    node.setAttribute('role', 'button');
    node.tabIndex = 0;
    return node;
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '×';
  remove.dataset.remove = '';
  remove.setAttribute('aria-label', `Remove ${chip.label}`);
  remove.onpointerdown = (event) => event.preventDefault();
  node.append(remove);
  return node;
}

function Picker(props: {
  label: string;
  choices: Choice[];
  active: number;
  onChoose: (item: Choice) => void;
}) {
  return (
    <ul
      id="composer-picker"
      role="listbox"
      aria-label={props.label}
      onPointerDown={(event) => event.preventDefault()}
      className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-72 overflow-y-auto rounded-md border border-line bg-surface p-1 shadow-float"
    >
      {props.choices.map((item, index) => (
        <li
          key={item.id}
          id={`composer-option-${index}`}
          role="option"
          aria-selected={index === props.active}
          onClick={() => props.onChoose(item)}
          className="flex cursor-default items-center gap-2.5 rounded-sm px-2.5 py-1.5 aria-selected:bg-hover"
        >
          <span className="min-w-0 flex-1 truncate">{item.label}</span>
          <span className="truncate text-sm text-subtle">{item.detail}</span>
        </li>
      ))}
      {!props.choices.length && (
        <li className="px-2.5 py-1.5 text-sm text-muted">
          {props.label === 'Commands' ? 'No matching command' : 'No matching inputs'}
        </li>
      )}
    </ul>
  );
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

export function Composer({ value, onChange, chip, ...props }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const { at, caret, track, selection, place } = useCaret(root);
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const before = value.slice(0, at);
  const command = /(?:^|\s)(\/[^\s/]*)$/.exec(before)?.[1];
  const mention = command === undefined ? /(?:^|\s)(@[^@\n]*)$/.exec(before)?.[1] : undefined;
  const typed = command ?? mention;
  const picker = typed === undefined || dismissed ? '' : command ? 'Commands' : 'Input references';
  const query = typed?.slice(command ? 0 : 1).toLowerCase() ?? '';
  const choices = (command ? props.commands : props.mentions).filter((item) =>
    `${item.token ?? ''} ${item.label} ${item.detail ?? ''}`.toLowerCase().includes(query),
  );
  const active = choices.length ? index % choices.length : -1;
  /** Replaces a span of the text and puts the caret after the replacement. */
  const replace = (start: number, end: number, text: string) => {
    const next = (value.slice(0, start) + text + value.slice(end)).slice(0, maxLength);
    track(Math.min(next.length, start + text.length));
    setDismissed(false);
    onChange(next);
  };
  useImperativeHandle(props.ref, () => ({ focus: () => place(caret.current) }));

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
  }
  function keyDown(event: React.KeyboardEvent) {
    if (event.nativeEvent.isComposing || composing.current) return;
    if (picker && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key))
      return pick(event);
    const target = tokenOf(event.target instanceof Node ? event.target : null);
    if (target && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      return chip(target)?.onOpen?.();
    }
    const { start, end } = selection();
    if (event.key === 'Enter') {
      event.preventDefault();
      return event.shiftKey ? replace(start, end, '\n') : props.onSubmit();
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
      const from = value.indexOf(token);
      replace(from, from + token.length + (value[from + token.length] === ' ' ? 1 : 0), '');
    } else chip(token)?.onOpen?.();
  }

  return (
    <div className="relative">
      {picker && <Picker label={picker} choices={choices} active={active} onChoose={choose} />}
      <div
        ref={root}
        contentEditable
        suppressContentEditableWarning
        role="combobox"
        aria-label="Chat message"
        aria-multiline="true"
        aria-autocomplete="list"
        aria-expanded={!!picker}
        aria-controls={picker ? 'composer-picker' : undefined}
        aria-activedescendant={picker && active >= 0 ? `composer-option-${active}` : undefined}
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
          if (files.length) props.onFiles(files);
          else replace(start, end, event.clipboardData.getData('text/plain'));
        }}
        className="max-h-[40vh] min-h-12 overflow-y-auto whitespace-pre-wrap break-words px-3 py-2.5 text-[15px] leading-relaxed outline-none empty:before:pointer-events-none empty:before:text-subtle empty:before:content-[attr(data-placeholder)] max-sm:text-base"
      />
    </div>
  );
}
