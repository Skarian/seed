import { SeedError } from '../../shared/client-failure.js';
import type { GenerationRequest } from '../../shared/contracts/generation.js';
import type { PreparedReference } from '../library/prepare.js';
import { loraRoute } from '../../shared/workflows.js';
import { resolveDimensions } from '../../shared/resolution.js';
import { videoDetail, videoSteps } from '../../shared/video-settings.js';
import type { HardwareProfile } from '../../shared/hardware.js';
export type GraphLora = { filename: string; sha256: string; strength_model: number };
/** A link to output `index` of node `id`. */
type Link = [id: string, index: number];
/** A ComfyUI API-format node input: a literal value or a link to another node's output. */
type Input = string | number | boolean | Link;
type Inputs = Record<string, Input>;
/** A ComfyUI API-format prompt: nodes keyed by id. Every graph is built whole, never patched. */
type Graph = Record<string, { class_type: string; inputs: Inputs }>;
const node = (class_type: string, inputs: Inputs) => ({ class_type, inputs });
const loadNodes = {
  image: ['LoadImage', 'image'],
  video: ['SeedLoadVideo', 'filename'],
  audio: ['LoadAudio', 'audio'],
} as const;
/** Nodes 1–3: the diffusion model, its text encoder and its VAE. */
const loaders = (unet_name: string, clip_name: string, type: string, vae_name: string): Graph => ({
  '1': node('UNETLoader', { unet_name, weight_dtype: 'default' }),
  '2': node('CLIPLoader', { clip_name, type, device: 'default' }),
  '3': node('VAELoader', { vae_name }),
});
/** Nodes 7–9: sample the conditioning from node 4, decode and save one image. */
function sampleImage(
  id: string,
  seed: string,
  steps: number,
  model: Link,
  negative: Link,
  latent_image: Link,
): Graph {
  return {
    '7': node('KSampler', {
      model,
      positive: ['4', 0],
      negative,
      latent_image,
      seed: Number(seed),
      steps,
      cfg: 1,
      sampler_name: 'euler',
      scheduler: 'simple',
      denoise: 1,
    }),
    '8': node('VAEDecode', { samples: ['7', 0], vae: ['3', 0] }),
    '9': node('SaveImage', { images: ['8', 0], filename_prefix: 'seed/' + id + '/image' }),
  };
}
/** Nodes 30 onward: one LoRA loader per adapter, chained from the model at node `base`. */
function loraChain(loras: GraphLora[], base: string) {
  const nodes: Graph = {};
  let model: Link = [base, 0];
  loras.forEach(({ filename: lora_name, strength_model }, i) => {
    const key = String(30 + i);
    nodes[key] = node('LoraLoaderModelOnly', { model, lora_name, strength_model });
    model = [key, 0];
  });
  return { nodes, model };
}
export function graphFor(
  request: GenerationRequest,
  id: string,
  seed: string,
  loras: GraphLora[],
  references: PreparedReference[] = [],
  hardware?: HardwareProfile,
): Graph {
  if (request.workflow === 'image-to-image')
    return editGraph(request, id, seed, loras, references, hardware);
  if (request.workflow !== 'text-to-image')
    return videoGraph(request, id, seed, loras, references, hardware);
  const { size, aspect } = request.output;
  const { width, height } = resolveDimensions(request.workflow, size, aspect);
  const chain = loraChain(loras, '1');
  return {
    ...loaders(
      'krea2_turbo_int8_convrot.safetensors',
      'qwen3vl_4b_fp8_scaled.safetensors',
      'krea2',
      'qwen_image_vae.safetensors',
    ),
    '4': node('CLIPTextEncode', { clip: ['2', 0], text: request.prompt }),
    '5': node('ConditioningZeroOut', { conditioning: ['4', 0] }),
    '6': node('EmptyLatentImage', { width, height, batch_size: 1 }),
    ...sampleImage(id, seed, 8, chain.model, ['5', 0], ['6', 0]),
    ...chain.nodes,
  };
}

function editGraph(
  request: GenerationRequest,
  id: string,
  seed: string,
  loras: GraphLora[],
  refs: PreparedReference[],
  hardware?: HardwareProfile,
): Graph {
  if (!hardware) throw new SeedError('Editing needs a hardware profile.');
  const { models } = hardware;
  const source = refs[0],
    chain = loraChain(loras, '1');
  if (source?.role !== 'source' || !source.width || !source.height)
    throw new SeedError('A prepared source image is required.');
  // Nodes 100 onward load the source and then each reference image.
  const images: Graph = {},
    imageInputs: Inputs = {};
  refs.forEach((r, index) => {
    const key = String(100 + index);
    images[key] = node('LoadImage', {
      image: 'seed/' + id + '/' + r.filename,
    });
    imageInputs['images.image_' + (index + 1)] = [key, 0];
  });
  return {
    ...loaders(models.image_edit, models.text_encoder, 'minimax', models.image_vae),
    '4': node('MiniMaxH3ImageConditioning', {
      clip: ['2', 0],
      vae: ['3', 0],
      prompt: request.prompt,
      width: source.width,
      height: source.height,
      ...imageInputs,
    }),
    '5': node('ConditioningZeroOut', { conditioning: ['4', 0] }),
    ...chain.nodes,
    ...sampleImage(id, seed, 6, chain.model, ['5', 0], ['4', 1]),
    ...images,
  };
}

/** The sampling model: LoRAs, then for Fast detail Kitchen attention and Sol (nodes 17 and 19). */
function videoModel(request: GenerationRequest, loras: GraphLora[], hardware: HardwareProfile) {
  const chain = loraChain(loras, '1');
  // Full is Comfy's template with default attention. Fast adds Kitchen and Sol.
  if (videoDetail(request) !== 'standard') return chain;
  const { tau, ...attention } = hardware.attention;
  const nodes: Graph = {
    ...chain.nodes,
    '17': node('ModelAttentionBackend', {
      model: chain.model,
      attention: 'comfy kitchen attention',
    }),
    // DynamicCombo inputs use the flat API form, not its normalized Python dictionary.
    '19': node('BlockSparseAttention', {
      model: ['17', 0],
      selection: 'sol-attn',
      'selection.tau': tau,
      ...attention,
      verbose: false,
    }),
  };
  return { nodes, model: ['19', 0] satisfies Link };
}

/**
 * Nodes 40 onward load each reference. Frame guides either feed the first/last-frame
 * route directly or chain `MiniMaxH3AddGuide` nodes onto the positive conditioning.
 */
function videoReferences(refs: PreparedReference[], id: string, route: string) {
  const nodes: Graph = {},
    conditioning: Inputs = {},
    used = { image: 0, video: 0, audio: 0 };
  let next = 40,
    positive: Link = ['6', 0];
  for (const ref of refs) {
    const key = String(next++),
      [type, input] = loadNodes[ref.kind];
    nodes[key] = node(type, { [input]: 'seed/' + id + '/' + ref.filename });
    if (ref.role === 'first_frame' || ref.role === 'last_frame') {
      if (route === 'fl') {
        conditioning[ref.role] = [key, 0];
        continue;
      }
      const guide = String(next++);
      nodes[guide] = node('MiniMaxH3AddGuide', {
        positive,
        latent: ['6', 1],
        vae: ['3', 0],
        audio_vae: ['4', 0],
        image: [key, 0],
        frame_idx: ref.role === 'first_frame' ? 0 : -1,
      });
      positive = [guide, 0];
    } else if (ref.kind === 'image')
      conditioning['ref_images.ref_image_' + used.image++] = [key, 0];
    else if (ref.kind === 'video') {
      const video = used.video++;
      conditioning['ref_videos.ref_video_' + video] = [key, 0];
      if (ref.audio_filename) {
        const a = String(next++);
        nodes[a] = node('LoadAudio', { audio: 'seed/' + id + '/' + ref.audio_filename });
        conditioning['ref_video_audios.ref_video_audio_' + video] = [a, 0];
      }
    } else conditioning['ref_audios.ref_audio_' + used.audio++] = [key, 0];
  }
  return { nodes, conditioning, positive };
}

function videoGraph(
  request: GenerationRequest,
  id: string,
  seed: string,
  loras: GraphLora[],
  refs: PreparedReference[] = [],
  hardware?: HardwareProfile,
): Graph {
  if (!hardware) throw new SeedError('Video needs a hardware profile.');
  const { size, aspect, duration_seconds: seconds } = request.output;
  if (seconds === undefined) throw new SeedError('Video needs a duration.');
  const route = loraRoute(request),
    { width, height } = resolveDimensions(request.workflow, size, aspect),
    { models } = hardware,
    model = videoModel(request, loras, hardware),
    inputs = videoReferences(refs, id, route);
  return {
    ...loaders(
      models.video.replace('{route}', route),
      models.text_encoder,
      'minimax',
      models.video_vae,
    ),
    '4': node('VAELoader', { vae_name: models.audio_vae }),
    '6': node(route === 'ref' ? 'MiniMaxH3ReferenceToVideo' : 'MiniMaxH3ImageToVideo', {
      clip: ['2', 0],
      vae: ['3', 0],
      prompt: request.prompt,
      width,
      height,
      length: 17 * Math.ceil((seconds * 24 - 5) / 17) + 5,
      ...(route === 'ref' ? { audio_vae: ['4', 0], ref_image_size: 'match' } : {}),
      ...inputs.conditioning,
    }),
    '7': node('BasicGuider', { model: model.model, conditioning: inputs.positive }),
    '8': node('RandomNoise', { noise_seed: Number(seed) }),
    '9': node('KSamplerSelect', { sampler_name: 'res_multistep' }),
    '10': node('BasicScheduler', {
      model: model.model,
      scheduler: 'simple',
      steps: videoSteps(request),
      denoise: 1,
    }),
    '11': node('SamplerCustomAdvanced', {
      noise: ['8', 0],
      guider: ['7', 0],
      sampler: ['9', 0],
      sigmas: ['10', 0],
      latent_image: ['6', 1],
    }),
    '12': node('VAEDecode', { samples: ['11', 0], vae: ['3', 0] }),
    '13': node('VAEDecodeAudio', { samples: ['11', 0], vae: ['4', 0] }),
    '14': node('SeedVideoSave', {
      images: ['12', 0],
      audio: ['13', 0],
      seconds,
      filename_prefix: 'seed/' + id + '/video',
      audio_mode: request.audio?.output ?? 'generated',
      export_version: 'native-v1',
    }),
    ...model.nodes,
    ...inputs.nodes,
  };
}
