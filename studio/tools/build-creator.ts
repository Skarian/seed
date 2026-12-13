import fs from 'node:fs';
import { bundle } from './bundle.ts';
const { script, licenses } = await bundle('lab');
import { lineup } from './lineup.ts';
const wave = process.argv.includes('--wave2');
const files = wave
  ? lineup.map((x) => x.id)
  : Array.from(
      { length: 20 },
      (_, i) => (i < 10 ? 'F' : 'M') + String((i % 10) + 1).padStart(2, '0'),
    );
const data = files.map((id) => {
  const path = (wave ? '.local/wave2/' : '.local/creator/') + id;
  const photo = 'data:image/png;base64,' + fs.readFileSync(path + '.png').toString('base64');
  const text = fs.readFileSync(path + '.json', 'utf8').trim();
  return text.slice(0, -1) + ',"photo":' + JSON.stringify(photo) + '}';
});
const html = fs.readFileSync('studio/tools/creator.html', 'utf8');
const injected =
  licenses +
  '<script type="application/json" id="data">[' +
  data.join(',').replaceAll('<', '\\u003c') +
  ']</script><script type="module">' +
  script +
  '</script>';
fs.writeFileSync(
  wave ? '.local/Forma-Atelier.html' : '.local/Forma-Creator.html',
  html.replace('</body>', () => injected + '</body>'),
);
