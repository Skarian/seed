import fs from 'node:fs';
import { bundle } from './bundle.ts';
const { script, licenses } = await bundle('lab');
import { lineup } from './lineup.ts';
const wave = process.argv.includes('--wave2');
const angles = process.argv.includes('--angles');
const folder = angles ? '.local/angles/' : wave ? '.local/wave2/' : '.local/creator/';
const photos = new Map<string, string>();
const files = angles
  ? fs
      .readdirSync(folder)
      .filter((f) => /^F[0-9]{2}\.json$/.test(f))
      .sort()
      .map((f) => f.slice(0, 3))
  : wave
    ? lineup.map((x) => x.id)
    : Array.from(
        { length: 20 },
        (_, i) => (i < 10 ? 'F' : 'M') + String((i % 10) + 1).padStart(2, '0'),
      );
const data = files.map((id) => {
  const sheet = Math.floor((Number(id.slice(1)) - 31) / 4);
  const path = folder + id;
  const photo = angles ? 'sheet' + sheet : id;
  const file = angles ? folder + sheet : path;
  if (!photos.has(photo))
    photos.set(photo, 'data:image/png;base64,' + fs.readFileSync(file + '.png').toString('base64'));
  const text = fs.readFileSync(path + '.json', 'utf8').trim();
  return text.slice(0, -1) + ',"photo":' + JSON.stringify(photo) + '}';
});
const html = fs.readFileSync('studio/tools/creator.html', 'utf8');
const injected =
  licenses +
  Array.from(
    photos,
    ([key, src]) => '<script type="text/plain" id="photo-' + key + '">' + src + '</script>',
  ).join('') +
  '<script type="application/json" id="data">[' +
  data.join(',').replaceAll('<', '\\u003c') +
  ']</script><script type="module">' +
  script +
  '</script>';
fs.writeFileSync(
  angles
    ? '.local/Forma-Angles.html'
    : wave
      ? '.local/Forma-Atelier.html'
      : '.local/Forma-Creator.html',
  html.replace('</body>', () => injected + '</body>'),
);
