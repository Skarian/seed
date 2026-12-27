import { MeshBasicMaterial } from 'three';
import type { View } from './types.ts';
import { trial } from './correctives.ts';
let inspection = 0;
export const review = { step: '' };
let silhouette: MeshBasicMaterial | undefined;
export function comparison(view: HTMLElement, stage: View, redraw: () => void) {
  const tools = document.createElement('div');
  tools.id = 'pilot';
  tools.innerHTML =
    '<select aria-label="Anatomy comparison"><option>Combined</option><option>Baseline</option><option>Joints</option><option>Contact</option></select><select aria-label="Inspection lighting"><option>Studio</option><option>Reverse</option><option>Silhouette</option></select><select aria-label="Surface stage"><option value="">Final</option><option value="skin">Skinning</option><option value="gravity">Gravity</option><option value="support">Support</option><option value="joints">Joints</option><option value="pressure">Pressure</option><option value="folds">Folds</option><option value="cleanup">Cleanup</option></select>';
  view.append(tools);
  const [variant, light, step] = tools.querySelectorAll('select');
  tools.onchange = () => {
    trial.joints = [0, 2].includes(variant.selectedIndex);
    trial.contact = [0, 3].includes(variant.selectedIndex);
    review.step = step.value;
    inspection = light.selectedIndex;
    stage.cached = undefined;
    redraw();
  };
}
export function inspectRender(stage: View) {
  if (!inspection) return false;
  silhouette ??= new MeshBasicMaterial({ color: 0x252526, toneMapped: false });
  const first = stage.figure.material,
    second = stage.other.figure.material;
  const direction = stage.key.position.clone();
  if (inspection === 1) {
    stage.key.position.x *= -1;
    stage.key.position.z *= -1;
  }
  if (inspection === 2) stage.figure.material = stage.other.figure.material = silhouette;
  try {
    stage.renderer.render(stage.scene, stage.camera);
  } finally {
    stage.key.position.copy(direction);
    stage.figure.material = first;
    stage.other.figure.material = second;
  }

  return true;
}
