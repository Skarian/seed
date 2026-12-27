import { readRoster } from './roster.ts';
import fs from 'node:fs';
import { bundle } from './bundle.ts';
const { script, licenses } = await bundle('lab');
import { lineup } from './lineup.ts';
const wave = process.argv.includes('--wave2');
const angles = process.argv.includes('--angles');
const review = process.argv.includes('--review');
const photos = new Map<string, string>();
const data: string[] = [];
for (const series of review
  ? ['creator', 'wave2', 'angles']
  : [angles ? 'angles' : wave ? 'wave2' : 'creator']) {
  const folder = '.local/' + series + '/';
  const files =
    series === 'angles'
      ? fs
          .readdirSync(folder)
          .filter((f) => /^F[0-9]{2}\.json$/.test(f))
          .sort()
          .map((f) => f.slice(0, 3))
      : series === 'wave2'
        ? lineup.map((x) => x.id)
        : Array.from(
            { length: 20 },
            (_, i) => (i < 10 ? 'F' : 'M') + String((i % 10) + 1).padStart(2, '0'),
          );
  for (const [i, id] of files.entries()) {
    const sheet = Math.floor((Number(id.slice(1)) - 31) / 4);
    const photo = series === 'angles' ? 'sheet' + sheet : id;
    const file = folder + (series === 'angles' ? sheet : id);
    if (!photos.has(photo))
      photos.set(
        photo,
        'data:image/png;base64,' + fs.readFileSync(file + '.png').toString('base64'),
      );
    const source = review ? '.local/review/' : folder;
    const text = fs.readFileSync(source + id + '.json', 'utf8').trim();
    const prefix = series === 'angles' ? 'A' : series === 'wave2' ? 'W' : id[0];
    const group = 1 + Math.floor((series === 'creator' ? i % 10 : i) / 5);
    const motion = 'Forma-Orbit-' + prefix + group + '.html#' + (i % 5);
    data.push(
      text.slice(0, -1) +
        ',"photo":' +
        JSON.stringify(photo) +
        ',"motion":' +
        JSON.stringify(motion) +
        '}',
    );
  }
}
const json = JSON.stringify(readRoster('[' + data.join(',') + ']'));
const html = fs.readFileSync('studio/tools/creator.html', 'utf8');
const injected =
  licenses +
  Array.from(
    photos,
    ([key, src]) => '<script type="text/plain" id="photo-' + key + '">' + src + '</script>',
  ).join('') +
  '<script type="application/json" id="data">' +
  json.replaceAll('<', '\\u003c') +
  '</script><script type="module">' +
  script +
  '</script>';
fs.writeFileSync(
  review
    ? '.local/review/Studio-Review.html'
    : angles
      ? '.local/Forma-Angles.html'
      : wave
        ? '.local/Forma-Atelier.html'
        : '.local/Forma-Creator.html',
  html.replace('</body>', () => injected + '</body>'),
);
