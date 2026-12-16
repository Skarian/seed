import { Type as S } from 'typebox';
import { Check } from 'typebox/value';
import { dials } from '../creator.ts';
import { $ } from '../panel.ts';
const nums = S.Array(S.Number()),
  score = S.Array(S.Union([S.Number(), S.Null()]));
const schema = S.Array(
  S.Object({
    id: S.String(),
    name: S.String(),
    gender: S.Number(),
    evaluation: S.Optional(S.Boolean()),
    elbow: S.Optional(S.Number()),
    stance: S.Number(),
    reach: S.Number(),
    height: S.Number(),
    values: S.Array(S.Number(), { minItems: 13, maxItems: dials.length }),
    target: score,
    back: score,
    boxes: S.Array(nums),
    photo: S.String(),
    motion: S.String({ pattern: '^Forma-Orbit-[AFMW][1-5][.]html#[0-4]$' }),
    previous: S.Optional(S.Array(S.Number(), { minItems: 31, maxItems: dials.length })),
  }),
);
export function readRoster(text: string) {
  const input: unknown = JSON.parse(text);
  if (!Check(schema, input)) throw Error('Invalid lineup');
  for (const row of input) {
    for (const values of [row.values, row.previous])
      if (values) while (values.length < dials.length) values.push(0);
  }
  return input;
}
const photos = new Map<string, string>();
export function source(key: string) {
  const cached = photos.get(key);
  if (cached) return cached;
  const node = $('#photo-' + key);
  const data = node.textContent ?? '';
  const bytes = Uint8Array.from(atob(data.slice(data.indexOf(',') + 1)), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
  photos.set(key, url);
  node.remove();
  return url;
}
export function group(
  roster: ReturnType<typeof readRoster>,
  choose: (i: number) => void,
  g: number,
  selected = roster.findIndex((x) => x.gender === g),
) {
  $('#women').classList.toggle('active', !!g);
  $('#men').classList.toggle('active', !g);
  const strip = $('#strip');
  strip.replaceChildren();
  for (const [i, entry] of roster.entries()) {
    if (entry.gender !== g) continue;
    const b = document.createElement('button'),
      img = document.createElement('img'),
      tag = document.createElement('span');
    b.title = entry.name;
    b.dataset.id = entry.id;
    img.loading = 'lazy';
    b.setAttribute('aria-label', entry.name);
    tag.textContent = entry.id;
    img.onload = () => {
      const [l, t, right, bottom] = entry.boxes[0],
        unit = 100 / ((bottom - t) * 0.23);
      img.style.width = unit * img.naturalWidth + '%';
      img.style.left = 50 - (l + right) * 0.5 * unit + '%';
      img.style.top = (-t * unit * b.clientWidth) / 100 + 'px';
    };
    img.src = source(entry.photo);
    b.append(img, tag);
    b.onclick = () => choose(i);
    strip.append(b);
  }
  strip.scrollLeft = 0;
  choose(selected);
}
