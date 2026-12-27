import fs from 'node:fs';
import { build } from 'vite';
export async function bundle(entry: string) {
  const output = await build({
    configFile: false,
    build: {
      write: false,
      lib: { entry: 'studio/tools/' + entry + '.ts', formats: ['es'], fileName: entry },
      minify: true,
      target: 'es2022',
    },
  });
  const result = Array.isArray(output) ? output[0] : output;
  if (!('output' in result)) throw Error('Expected bundled player');
  const code = result.output[0].code;
  const read = (file: string) => fs.readFileSync(file, 'utf8');
  const dir = 'studio/public/licenses/';
  const notes = ['studio/THIRD_PARTY.md', ...fs.readdirSync(dir).map((n) => dir + n)]
    .map(read)
    .join('\n')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;');
  const script = code.replace(
    'BINARY_HERE',
    fs.readFileSync('studio/public/character/anny.bin.gz').toString('base64'),
  );
  return { script, licenses: '<template id="licenses"><pre>' + notes + '</pre></template>' };
}
